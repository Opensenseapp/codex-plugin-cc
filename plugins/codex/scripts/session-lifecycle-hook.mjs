#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { isSameProcess, probeRecordedProcess, terminateProcessTree } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import { loadBrokerSession, reapBrokerSessions, waitForBrokerEndpoint } from "./lib/broker-lifecycle.mjs";
import { interruptAppServerTurn } from "./lib/codex.mjs";
import { loadState, readJobFile, resolveJobFile, resolveStateFile, updateState } from "./lib/state.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
// The SessionEnd hook runs under a 5-second timeout (hooks/hooks.json). Cap
// the total time spent on turn interrupts well below that, so an app server
// that never answers turn/interrupt cannot get the hook killed before the
// runner termination and state cleanup below it have run.
const INTERRUPT_BUDGET_MS = 2000;

function readHookInput() {
  // Claude Code may invoke hooks with stdin as a non-blocking pipe, which
  // causes read() to throw EAGAIN before EOF. We read stdin in chunks,
  // accumulating across EAGAIN retries so partial reads are not lost.
  // See: https://github.com/openai/codex-plugin-cc/issues/120
  const MAX_RETRIES = 20;
  const RETRY_DELAY_MS = 10;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  const chunks = [];
  const buf = Buffer.alloc(65536);
  let eagainCount = 0;

  for (;;) {
    let n;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      if (err.code !== "EAGAIN") {
        throw err;
      }
      if (eagainCount >= MAX_RETRIES) {
        // Gracefully degrade: session_id won't be set in CLAUDE_ENV_FILE,
        // but the hook succeeds instead of surfacing a startup error.
        return {};
      }
      eagainCount++;
      Atomics.wait(sleepBuf, 0, 0, RETRY_DELAY_MS);
      continue;
    }
    if (n === 0) {
      break; // EOF
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

const MANAGED_ENV_VARS = [SESSION_ID_ENV, TRANSCRIPT_PATH_ENV, PLUGIN_DATA_ENV];

function isManagedExport(line) {
  return MANAGED_ENV_VARS.some((name) => line.startsWith(`export ${name}=`));
}

// Rewrite this plugin's exports instead of appending them. SessionStart fires on
// startup, on resume and on every compaction, so appending grew CLAUDE_ENV_FILE by
// three lines every time and nothing ever pruned it. Only the last assignment of a
// name takes effect, so every earlier copy did nothing but grow the file. Claude Code
// inlines the whole file into the single `bash -c <script>` argument, so a long-running
// session eventually pushed that argument past the operating system's limit on the
// length of one argument, and no shell could be started at all.
function writeManagedEnvVars(entries) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile) {
    return;
  }

  let existing = "";
  try {
    existing = fs.readFileSync(envFile, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }

  // Keep every line another plugin wrote, verbatim; drop only our own.
  const lines = existing.split(/\r?\n/).filter((line) => line !== "" && !isManagedExport(line));
  for (const [name, value] of entries) {
    if (value != null && value !== "") {
      lines.push(`export ${name}=${shellEscape(value)}`);
    }
  }

  const next = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  if (next === existing) {
    return;
  }

  // Write and rename, so that a reader never sees a half-written file.
  const tmpFile = `${envFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, next, "utf8");
  fs.renameSync(tmpFile, envFile);
}

function readJobTurn(workspaceRoot, job) {
  let stored = {};
  try {
    const jobFile = resolveJobFile(workspaceRoot, job.id);
    if (fs.existsSync(jobFile)) {
      stored = readJobFile(jobFile) ?? {};
    }
  } catch {
    // A corrupt or unreadable job file must not fail the whole hook; fall
    // back to the ids on the state entry.
  }
  return {
    threadId: stored.threadId ?? job.threadId ?? null,
    turnId: stored.turnId ?? job.turnId ?? null,
    appServer: stored.appServer ?? job.appServer ?? null
  };
}

// The broker endpoint to interrupt a job's turn on: the broker its turn started on, when
// the job recorded one and it is still that process; null for a job with its own
// app-server, which stops with its runner. undefined: the job predates the record, so
// the session's current broker is used, as before.
function jobBrokerEndpoint(appServer, deadline) {
  if (appServer?.transport === "direct") {
    return null;
  }
  if (appServer?.transport === "broker" && appServer.endpoint) {
    if (appServer.pid && probeRecordedProcess(appServer.pid, appServer.pidStartedAt ?? null, { deadline }) === "gone") {
      return null;
    }
    return appServer.endpoint;
  }
  return undefined;
}

async function cleanupSessionJobs(cwd, sessionId) {
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  const state = loadState(workspaceRoot);
  const removedJobs = state.jobs.filter((job) => job.sessionId === sessionId);
  if (removedJobs.length === 0) {
    return;
  }

  const runningJobs = removedJobs.filter((job) => job.status === "queued" || job.status === "running");

  // A running job's Codex turn executes inside the shared app server, which
  // deliberately outlives this session. Interrupt each owned turn (as
  // handleCancel does), so killing the runner cannot leave a clientless turn
  // running in the broker until it completes or the broker idles out. The
  // interrupt is skipped when no live broker exists: the turn died with its
  // app server. Each runner is terminated immediately after its own
  // interrupt, not in a later pass, so a runner that exits in response to
  // the interrupt cannot have its PID reused (and the reused PID killed)
  // while other jobs' interrupts are still awaited.
  let brokerAlive = false;
  if (runningJobs.length > 0) {
    // Same endpoint precedence as CodexAppServerClient.connect: an env-provided
    // endpoint wins over the recorded one, so the broker probed here is the
    // broker the interrupt below will actually reach.
    const brokerEndpoint = process.env[BROKER_ENDPOINT_ENV] || loadBrokerSession(cwd)?.endpoint || null;
    brokerAlive = brokerEndpoint
      ? await waitForBrokerEndpoint(brokerEndpoint, 150).catch(() => false)
      : false;
  }

  const interruptDeadline = Date.now() + INTERRUPT_BUDGET_MS;
  for (const job of runningJobs) {
    const remainingMs = interruptDeadline - Date.now();
    const { threadId, turnId, appServer } = readJobTurn(workspaceRoot, job);
    const recordedEndpoint = jobBrokerEndpoint(appServer, interruptDeadline);
    const canInterrupt = recordedEndpoint === undefined ? brokerAlive : Boolean(recordedEndpoint);
    if (canInterrupt && remainingMs > 0 && threadId && turnId) {
      try {
        // Race the interrupt against the remaining budget; an abandoned
        // attempt is simply left behind (main exits explicitly).
        await Promise.race([
          // skipAvailabilityCheck: a live broker proves the runtime exists, and
          // the availability check's synchronous spawns would block the event
          // loop, making this budget race ineffective.
          interruptAppServerTurn(cwd, {
            threadId,
            turnId,
            skipAvailabilityCheck: true,
            ...(recordedEndpoint ? { brokerEndpoint: recordedEndpoint } : {})
          }),
          new Promise((resolve) => {
            setTimeout(resolve, remainingMs).unref();
          })
        ]);
      } catch {
        // Ignore interrupt failures during session shutdown.
      }
    }
    try {
      // Signal the runner only while its pid still names the process that was recorded.
      if (isSameProcess(job.pid, job.pidStartedAt)) {
        terminateProcessTree(job.pid);
      }
    } catch {
      // Ignore teardown failures during session shutdown.
    }
  }

  // Re-load before saving, under the state lock: the awaited interrupts above can
  // take a while, and saving the stale snapshot from the top of this function would
  // clobber any state written by a concurrent session in the meantime.
  updateState(workspaceRoot, (state) => {
    state.jobs = state.jobs.filter((job) => job.sessionId !== sessionId);
  });
}

async function handleSessionStart(input) {
  writeManagedEnvVars([
    [SESSION_ID_ENV, input.session_id],
    [TRANSCRIPT_PATH_ENV, input.transcript_path],
    [PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]]
  ]);
  // GC broker session dirs left behind by brokers that have already exited
  // (they self-shut-down when idle). Live brokers are never touched.
  await reapBrokerSessions();
}

async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  await cleanupSessionJobs(cwd, input.session_id || process.env[SESSION_ID_ENV]);
  // Do not shut down or kill this cwd's broker, and do not clear its state
  // record: both are shared with any concurrent session on the same cwd. The
  // broker exits itself once idle and removes its own record then
  // (app-server-broker.mjs), so a session ending leaves it entirely alone.
  // GC the directories of brokers that have already exited. A live broker,
  // including one a concurrent session is still using, is never touched.
  await reapBrokerSessions();
}

async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    await handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

main()
  .then(() => {
    // Exit explicitly: an interrupt attempt abandoned by the budget race can
    // hold sockets or child processes that would otherwise keep the hook
    // process alive until the harness timeout kills it.
    process.exit(0);
  })
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
