// Races in job tracking, each forced with explicit barriers rather than timing windows.
//
// An independent review of the job-reliability work reproduced these: two processes
// inside the state lock after a stale lock was broken twice; a cancel that lost to a
// status read reconciling the runner it had just killed; a live, slow-starting worker
// marked failed by age; a 50 ms `status --wait` that took 1.5 s; a full job id in two
// workspaces answered from whichever was scanned first; a job file with no index entry
// found and then "not found"; a `jobs` symlink followed out of the state root. And cancel
// sent its interrupt to the current broker, which after a login change is not the one
// running the turn.
//
// Participants block at chosen operations (state.mjs's file calls, patched in a probe,
// or tests/race-preload.mjs in a companion process) until the test writes a token file,
// and report what they reach in an events file. The test waits only for events; the
// generous limits below only turn a hang into a failure.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = path.join(ROOT, "plugins", "codex", "scripts", "lib");
const STATE = JSON.stringify(path.join(LIB, "state.mjs"));
const PROCESS_LIB = JSON.stringify(path.join(LIB, "process.mjs"));
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const PRELOAD = path.join(ROOT, "tests", "race-preload.mjs");
const LIFECYCLE_LIB = JSON.stringify(path.join(LIB, "broker-lifecycle.mjs"));
const cleanupPids = new Set();
const children = new Set();

test.after(() => {
  for (const child of children) {
    child.kill("SIGKILL");
  }
  // SIGTERM: a broker given it shuts down its app-server too.
  for (const pid of cleanupPids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
});

async function waitFor(predicate, { timeoutMs = 30000, intervalMs = 20, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

function probe(source, args = [], env = process.env) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, ...args], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function startProcess(args, { cwd, env = process.env } = {}) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) =>
    child.on("close", (code) => {
      children.delete(child);
      resolve({ code, stdout, stderr });
    })
  );
  return { child, exited };
}

function startProbe(source, args = [], env = process.env) {
  return startProcess(["--input-type=module", "-e", source, ...args], { env });
}

function companion(args, { cwd, env = process.env, timeout } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: "utf8", ...(timeout ? { timeout } : {}) });
}

function companionJson(args, options) {
  const result = companion([...args, "--json"], options);
  let payload = null;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    payload = null;
  }
  return { ...result, payload };
}

// Events and barrier tokens for one test.
function raceControl() {
  const dir = makeTempDir("codex-race-");
  const events = path.join(dir, "events.log");
  const barriers = path.join(dir, "barriers");
  fs.mkdirSync(barriers);
  fs.writeFileSync(events, "");
  const lines = () => fs.readFileSync(events, "utf8").split("\n").filter(Boolean);
  return {
    dir,
    events,
    barriers,
    lines,
    mark: () => lines().length,
    release: (...tokens) => tokens.forEach((token) => fs.writeFileSync(path.join(barriers, token), "")),
    waitForEvent(predicate, { after = 0, what = "an event" } = {}) {
      return waitFor(() => lines().slice(after).find(predicate) ?? null, { what: `${what} (events so far: ${lines().join(" | ")})` });
    }
  };
}

function spawnSleeper() {
  // Started through a shell that exits at once, so init reaps the sleeper when it dies.
  const result = spawnSync("/bin/sh", ["-c", `"${process.execPath}" -e "setInterval(() => {}, 1000)" >/dev/null 2>&1 & echo $!`], {
    encoding: "utf8"
  });
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `could not start a sleeper: ${result.stderr}`);
  cleanupPids.add(pid);
  return pid;
}

function isGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

async function deadPid() {
  const pid = spawnSleeper();
  process.kill(pid, "SIGKILL");
  await waitFor(() => isGone(pid), { what: "the sleeper to exit" });
  return pid;
}

function startTimeOf(pid) {
  return JSON.parse(
    probe(`import { readProcessStartTime } from ${PROCESS_LIB}; console.log(JSON.stringify(readProcessStartTime(Number(process.argv[1]))));`, [String(pid)])
  );
}

function stateDirOf(workspace, env = process.env) {
  return probe(`import { resolveStateDir } from ${STATE}; console.log(resolveStateDir(process.argv[1]));`, [workspace], env).trim();
}

function lockFileOf(workspace) {
  return path.join(stateDirOf(workspace), "state.lock");
}

function readState(workspace, env = process.env) {
  return JSON.parse(fs.readFileSync(path.join(stateDirOf(workspace, env), "state.json"), "utf8"));
}

function readJobFile(workspace, id, env = process.env) {
  return JSON.parse(fs.readFileSync(path.join(stateDirOf(workspace, env), "jobs", `${id}.json`), "utf8"));
}

function writeLock(workspace, holder) {
  const lockFile = lockFileOf(workspace);
  fs.mkdirSync(path.join(path.dirname(lockFile), "jobs"), { recursive: true });
  fs.writeFileSync(lockFile, typeof holder === "string" ? holder : JSON.stringify(holder));
  return lockFile;
}

function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60000).toISOString();
}

// A job as both its state.json entry and its job file record it.
function writeTrackedJobs(workspace, jobs, { stateDir = stateDirOf(workspace) } = {}) {
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const entries = jobs.map((fields) => ({
    kind: "task",
    kindLabel: "rescue",
    title: "Codex Task",
    jobClass: "task",
    summary: "Investigate the failing test",
    logFile: path.join(jobsDir, `${fields.id}.log`),
    createdAt: minutesAgo(10),
    updatedAt: minutesAgo(9),
    ...fields
  }));
  for (const job of entries) {
    fs.writeFileSync(path.join(jobsDir, `${job.id}.json`), JSON.stringify(job, null, 2));
    fs.writeFileSync(job.logFile, "[2026-11-21T10:00:00.000Z] Starting Codex Task.\n");
  }
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: entries }, null, 2));
  return entries;
}

function makeRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function fakeCodexEnv(behavior = "review-ok") {
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  return { env: { ...buildEnv(binDir), CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "3000" }, binDir };
}

// A ps that always fails, as in a sandbox that denies it.
function deniedPsDir() {
  const dir = makeTempDir();
  writeExecutable(path.join(dir, "ps"), "#!/bin/sh\necho 'ps: operation not permitted' >&2\nexit 1\n");
  return dir;
}

// A state-lock participant. It patches the file operations state.mjs uses, so it can be
// held where it removes the lock (unlink, or rename aside) and where it would put a
// moved lock back (link from an aside file), and it reports contention. Inside the
// critical section it claims an exclusive marker: a second claimant reports OVERLAP.
const LOCK_PARTICIPANT = `
import fs from "node:fs";
import path from "node:path";
import { resolveStateLockFile, withStateLock } from ${STATE};
const [workspace, name, events, barriers, pausesJson] = process.argv.slice(1);
const pauses = JSON.parse(pausesJson);
const lockFile = resolveStateLockFile(workspace);
const real = { appendFileSync: fs.appendFileSync, existsSync: fs.existsSync, renameSync: fs.renameSync, unlinkSync: fs.unlinkSync, linkSync: fs.linkSync, openSync: fs.openSync, closeSync: fs.closeSync };
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const once = new Set();
const emit = (event, onlyOnce = false) => {
  if (onlyOnce && once.has(event)) return;
  once.add(event);
  real.appendFileSync(events, name + " " + event + "\\n");
};
const wait = (token) => {
  emit("waiting " + token);
  const deadline = Date.now() + 60000;
  while (!real.existsSync(path.join(barriers, token))) {
    if (Date.now() > deadline) throw new Error(name + " waited too long for " + token);
    Atomics.wait(sleeper, 0, 0, 5);
  }
  emit("released " + token);
};
let phase = "acquiring";
let removalHeld = false;
const holdRemoval = () => {
  if (phase === "acquiring" && pauses.removal && !removalHeld) {
    removalHeld = true;
    emit("removing-lock");
    wait(pauses.removal);
  }
};
fs.renameSync = function (from, to) {
  if (from === lockFile) holdRemoval();
  return real.renameSync.call(this, from, to);
};
fs.unlinkSync = function (file) {
  if (file === lockFile) holdRemoval();
  return real.unlinkSync.call(this, file);
};
fs.linkSync = function (from, to) {
  if (to === lockFile && phase === "acquiring" && !String(from).endsWith(".tmp")) {
    emit("relinking");
    if (pauses.relink) wait(pauses.relink);
  }
  try {
    return real.linkSync.call(this, from, to);
  } catch (error) {
    if (error?.code === "EEXIST" && to === lockFile) emit("busy", true);
    if (error?.code === "EEXIST" && to === lockFile + ".breaking") emit("guard-busy", true);
    throw error;
  }
};
withStateLock(workspace, () => {
  phase = "inside";
  emit("enter");
  const marker = path.join(barriers, "inside.marker");
  let mine = false;
  try {
    real.closeSync(real.openSync(marker, "wx"));
    mine = true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    emit("OVERLAP");
  }
  wait(pauses.inside);
  if (mine) fs.rmSync(marker, { force: true });
  emit("leave");
  phase = "releasing";
}, { timeoutMs: 60000 });
emit("done");
`;

function startParticipant(workspace, control, name, pauses) {
  return startProbe(LOCK_PARTICIPANT, [workspace, name, control.events, control.barriers, JSON.stringify(pauses)]);
}

test("a stale state lock broken by two processes at once, with a third contending, is held by one process at a time", async () => {
  const workspace = makeTempDir();
  const control = raceControl();
  const lockFile = writeLock(workspace, { pid: await deadPid(), pidStartedAt: "Thu Jan  1 00:00:00 1970", token: "stale", acquiredAt: minutesAgo(5) });

  // A finds the lock stale and is held just before it removes it.
  const a = startParticipant(workspace, control, "A", { removal: "A-remove", relink: "A-relink", inside: "A-leave" });
  await control.waitForEvent((line) => line === "A removing-lock", { what: "A to reach the lock's removal" });

  // B finds the same stale lock. With a guard it must wait for A; without one it breaks
  // the lock itself and takes a fresh one.
  const b = startParticipant(workspace, control, "B", { inside: "B-leave" });
  await control.waitForEvent((line) => line === "B enter" || line === "B guard-busy", { what: "B to take the lock or meet A's guard" });

  // A goes on. Without a guard it now moves B's live lock aside and is held before
  // putting it back; with one it removes the stale lock, and A or B takes the lock.
  const mark = control.mark();
  control.release("A-remove");
  await control.waitForEvent((line) => ["A relinking", "A enter", "B enter"].includes(line), { after: mark, what: "A's next step" });

  // C arrives now. The lock path must not look free while anyone holds it.
  const cMark = control.mark();
  const c = startParticipant(workspace, control, "C", { inside: "C-leave" });
  await control.waitForEvent((line) => line === "C enter" || line === "C busy", { after: cMark, what: "C to take the lock or wait" });

  control.release("A-relink", "A-leave", "B-leave", "C-leave");
  const outcomes = await Promise.all([a.exited, b.exited, c.exited]);
  for (const outcome of outcomes) {
    assert.equal(outcome.code, 0, outcome.stderr);
  }
  const lines = control.lines();
  assert.deepEqual(lines.filter((line) => line.endsWith("OVERLAP")), [], `two processes held the lock at once: ${lines.join(" | ")}`);
  for (const name of ["A", "B", "C"]) {
    assert.equal(lines.filter((line) => line === `${name} enter`).length, 1, `${name} should enter exactly once`);
  }
  assert.equal(fs.existsSync(lockFile), false, "the lock must be released");
  assert.equal(fs.existsSync(`${lockFile}.breaking`), false, "the breaking guard must be released");
});

function tryLock(workspace, { timeoutMs = 400, env = process.env } = {}) {
  return JSON.parse(
    probe(
      `import { withStateLock } from ${STATE};
       const started = Date.now();
       let ran = false;
       let message = "";
       try {
         withStateLock(process.argv[1], () => { ran = true; }, { timeoutMs: Number(process.argv[2]) });
       } catch (error) {
         message = error.message;
       }
       console.log(JSON.stringify({ ran, message, waitedMs: Date.now() - started }));`,
      [workspace, String(timeoutMs)],
      env
    )
  );
}

test("a state lock is never taken on age alone, nor from a holder that is alive or cannot be checked", async () => {
  // An unreadable record, however old: no evidence its holder is gone.
  const garbled = makeTempDir();
  const garbledLock = writeLock(garbled, "not a holder record");
  const old = new Date(Date.now() - 3600000);
  fs.utimesSync(garbledLock, old, old);
  const garbledTry = tryLock(garbled);
  assert.equal(garbledTry.ran, false, "an old, unreadable lock must not be taken");
  assert.match(garbledTry.message, new RegExp(`remove ${garbledLock.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  // A live holder whose start time cannot be read (ps denied).
  const denied = makeTempDir();
  const sleeper = spawnSleeper();
  writeLock(denied, { pid: sleeper, pidStartedAt: startTimeOf(sleeper), token: "live" });
  const deniedTry = tryLock(denied, { env: { ...process.env, PATH: `${deniedPsDir()}:${process.env.PATH}` } });
  assert.equal(deniedTry.ran, false, "a live holder must not lose the lock when ps fails");
  assert.match(deniedTry.message, new RegExp(`held by pid ${sleeper}`));

  // A live holder that recorded no start time.
  const unrecorded = makeTempDir();
  writeLock(unrecorded, { pid: sleeper, pidStartedAt: null, token: "live" });
  assert.equal(tryLock(unrecorded).ran, false);
});

test("a stale breaking guard is recovered only when its holder is gone, and the top guard is reported, not broken", async () => {
  const stale = { pid: await deadPid(), pidStartedAt: "Thu Jan  1 00:00:00 1970", token: "stale" };

  // Lock and guard both left by dead processes: both are recovered.
  const recovered = makeTempDir();
  const lockFile = writeLock(recovered, stale);
  fs.writeFileSync(`${lockFile}.breaking`, JSON.stringify({ ...stale, token: "stale-guard" }));
  const ok = tryLock(recovered, { timeoutMs: 5000 });
  assert.equal(ok.ran, true, ok.message);
  assert.equal(fs.existsSync(`${lockFile}.breaking`), false);

  // A guard held by a live process is waited for, then named in the error.
  const busy = makeTempDir();
  const busyLock = writeLock(busy, stale);
  const sleeper = spawnSleeper();
  fs.writeFileSync(`${busyLock}.breaking`, JSON.stringify({ pid: sleeper, pidStartedAt: startTimeOf(sleeper), token: "live-guard" }));
  const blocked = tryLock(busy, { timeoutMs: 600 });
  assert.equal(blocked.ran, false);
  assert.ok(blocked.message.includes(`${busyLock}.breaking`), blocked.message);

  // The top guard is never broken automatically, even when its holder is gone.
  const top = makeTempDir();
  const topLock = writeLock(top, stale);
  fs.writeFileSync(`${topLock}.breaking`, JSON.stringify({ ...stale, token: "g1" }));
  fs.writeFileSync(`${topLock}.breaking.breaking`, JSON.stringify({ ...stale, token: "g2" }));
  const stuck = tryLock(top, { timeoutMs: 600 });
  assert.equal(stuck.ran, false);
  assert.ok(stuck.message.includes(`${topLock}.breaking.breaking`), stuck.message);
});

test("a state lock records when it was acquired, not when the wait for it began", async () => {
  const workspace = makeTempDir();
  const control = raceControl();
  const sleeper = spawnSleeper();
  const lockFile = writeLock(workspace, { pid: sleeper, pidStartedAt: startTimeOf(sleeper), token: "live" });
  const contender = startProbe(
    `import fs from "node:fs";
     import { resolveStateLockFile, withStateLock } from ${STATE};
     const [workspace, events] = process.argv.slice(1);
     const lockFile = resolveStateLockFile(workspace);
     const realLink = fs.linkSync;
     let told = false;
     fs.linkSync = function (from, to) {
       try { return realLink.call(this, from, to); }
       catch (error) { if (!told && to === lockFile) { told = true; fs.appendFileSync(events, "busy\\n"); } throw error; }
     };
     withStateLock(workspace, () => {
       fs.appendFileSync(events, "acquiredAt " + JSON.parse(fs.readFileSync(lockFile, "utf8")).acquiredAt + "\\n");
     }, { timeoutMs: 60000 });`,
    [workspace, control.events]
  );
  await control.waitForEvent((line) => line === "busy", { what: "the contender to wait" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const releasedAt = Date.now();
  fs.unlinkSync(lockFile);
  const outcome = await contender.exited;
  assert.equal(outcome.code, 0, outcome.stderr);
  const acquiredAt = Date.parse(control.lines().find((line) => line.startsWith("acquiredAt ")).slice("acquiredAt ".length));
  assert.ok(acquiredAt >= releasedAt, `acquiredAt ${new Date(acquiredAt).toISOString()} is before the lock was free at ${new Date(releasedAt).toISOString()}`);
});

test("a state write from an out-of-date snapshot never deletes a job added since it was read", () => {
  const workspace = makeTempDir();
  const stateDir = stateDirOf(workspace);
  writeTrackedJobs(workspace, [{ id: "task-mwzfxc11-old001", status: "completed", phase: "done" }]);
  const added = "task-mwzfxc11-new001";
  const output = probe(
    `import fs from "node:fs";
     import path from "node:path";
     import { updateState } from ${STATE};
     const [workspace, stateDir, added] = process.argv.slice(1);
     updateState(workspace, (state) => {
       // Another writer adds a job meanwhile, the way a second lock holder would.
       const job = { id: added, status: "running", logFile: path.join(stateDir, "jobs", added + ".log"), updatedAt: new Date().toISOString() };
       fs.writeFileSync(path.join(stateDir, "jobs", added + ".json"), JSON.stringify(job));
       fs.writeFileSync(job.logFile, "log\\n");
       const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
       onDisk.jobs.unshift(job);
       fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify(onDisk));
       state.jobs[0].summary = "edited";
     });
     console.log(JSON.stringify({
       jobFile: fs.existsSync(path.join(stateDir, "jobs", added + ".json")),
       log: fs.existsSync(path.join(stateDir, "jobs", added + ".log"))
     }));`,
    [workspace, stateDir, added]
  );
  assert.deepEqual(JSON.parse(output), { jobFile: true, log: true }, "the added job's files must survive");
});

test("state ids are checked before a path is built from them, and a log outside the jobs folder is never deleted", () => {
  const workspace = makeTempDir();
  const outside = path.join(makeTempDir(), "keep-me.log");
  fs.writeFileSync(outside, "not the plugin's\n");
  const output = probe(
    `import { resolveJobFile, saveState, updateState } from ${STATE};
     const [workspace, outside] = process.argv.slice(1);
     let refused = "";
     try { resolveJobFile(workspace, "../../escape"); } catch (error) { refused = error.message; }
     saveState(workspace, { version: 1, config: {}, jobs: [{ id: "job-x", logFile: outside }] });
     // Dropping the job deletes its files, which are in the jobs folder.
     updateState(workspace, (state) => { state.jobs = []; });
     console.log(JSON.stringify({ refused }));`,
    [workspace, outside]
  );
  assert.match(JSON.parse(output).refused, /invalid job id/i);
  assert.equal(fs.existsSync(outside), true, "a logFile outside the jobs folder must not be deleted");
});

test("a cancel recorded before its runner is signalled stays cancelled when a status read sees the runner die", async () => {
  const workspace = makeTempDir();
  const control = raceControl();
  const runner = spawnSleeper();
  const id = "task-mwzfxc11-race01";
  writeTrackedJobs(workspace, [{ id, status: "running", phase: "running", pid: runner, pidStartedAt: startTimeOf(runner), startedAt: minutesAgo(9) }]);

  // cancel is held right after it signals the runner.
  const cancel = startProcess([SCRIPT, "cancel", id, "--json"], {
    cwd: workspace,
    env: {
      ...process.env,
      NODE_OPTIONS: `--import=${PRELOAD}`,
      RACE_PRELOAD: JSON.stringify({ events: control.events, barriers: control.barriers, roles: { cancel: { afterSignal: "cancel-go" } } })
    }
  });
  await control.waitForEvent((line) => line.startsWith("cancel signalled"), { what: "cancel to signal the runner" });
  await waitFor(() => isGone(runner), { what: "the runner to exit" });

  // A reader now finds the runner gone.
  const seen = companionJson(["status", id], { cwd: workspace });
  assert.equal(seen.status, 0, seen.stderr);
  assert.equal(seen.payload.job.status, "cancelled", "the job must read as cancelled, not failed");

  control.release("cancel-go");
  const outcome = await cancel.exited;
  assert.equal(outcome.code, 0, `cancel must succeed once its intent was recorded: ${outcome.stderr}`);
  assert.equal(JSON.parse(outcome.stdout).status, "cancelled");
  assert.equal(readState(workspace).jobs.find((job) => job.id === id).status, "cancelled");
  assert.equal(readJobFile(workspace, id).status, "cancelled");
});

test("a queued job is not failed while its launcher lives, however old, and fails once the launcher is gone with no worker", async () => {
  const workspace = makeTempDir();
  const launcher = spawnSleeper();
  const id = "task-mwzfxc11-lease1";
  writeTrackedJobs(workspace, [
    { id, status: "queued", phase: "queued", pid: null, launcherPid: launcher, launcherPidStartedAt: startTimeOf(launcher), createdAt: minutesAgo(30), updatedAt: minutesAgo(30) }
  ]);
  const env = { ...process.env, CODEX_COMPANION_QUEUED_GRACE_MS: "0" };

  assert.equal(companionJson(["status", id], { cwd: workspace, env }).payload.job.status, "queued");
  // ps failing is no evidence either.
  const denied = companionJson(["status", id], { cwd: workspace, env: { ...env, PATH: `${deniedPsDir()}:${process.env.PATH}` } });
  assert.equal(denied.payload.job.status, "queued", denied.stderr);
  assert.equal(readState(workspace).jobs[0].status, "queued");

  process.kill(launcher, "SIGKILL");
  await waitFor(() => isGone(launcher), { what: "the launcher to exit" });
  const failed = companionJson(["status", id], { cwd: workspace, env });
  assert.equal(failed.payload.job.status, "failed");
  assert.match(failed.payload.job.errorMessage, /launched it .* exited without recording a worker/);
});

test("a background worker slow to register is not failed while its launcher is alive, and then runs", async () => {
  const repo = makeRepo();
  const control = raceControl();
  const { env } = fakeCodexEnv("review-ok");
  const raceEnv = {
    ...env,
    NODE_OPTIONS: `--import=${PRELOAD}`,
    RACE_PRELOAD: JSON.stringify({
      events: control.events,
      barriers: control.barriers,
      jobsDir: path.join(stateDirOf(repo), "jobs"),
      roles: { launcher: { afterSpawnWorker: "launcher-go" }, worker: { beforeRegister: "worker-go" } }
    })
  };
  // The launcher is held after spawning the worker, before it records the worker's pid;
  // the worker is held before it registers itself.
  const launch = startProcess([SCRIPT, "task", "--background", "--json", "investigate the failing test"], { cwd: repo, env: raceEnv });
  const spawned = await control.waitForEvent((line) => line.startsWith("launcher spawned-worker"), { what: "the launcher to spawn the worker" });
  const jobId = spawned.split(" ")[2];
  await control.waitForEvent((line) => line === "worker before-register", { what: "the worker to reach registration" });

  const status = companionJson(["status", jobId], { cwd: repo, env: { ...env, CODEX_COMPANION_QUEUED_GRACE_MS: "0" } });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.payload.job.status, "queued", "a live launcher keeps a slow worker's job alive");

  control.release("launcher-go", "worker-go");
  assert.equal((await launch.exited).code, 0);
  const waited = companionJson(["status", jobId, "--wait", "--timeout-ms", "30000"], { cwd: repo, env });
  assert.equal(waited.payload.waitOutcome, "completed", waited.stderr);
});

test("a kill(pid, 0) error other than ESRCH says nothing about a process", () => {
  const output = probe(
    `import { isRecordedProcessGone } from ${PROCESS_LIB};
     const killImpl = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
     console.log(JSON.stringify({
       unknownError: isRecordedProcessGone(4242, "Thu Jan  1 00:00:00 1970", { killImpl }),
       esrch: isRecordedProcessGone(4242, null, { killImpl: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); } })
     }));`
  );
  assert.deepEqual(JSON.parse(output), { unknownError: false, esrch: true });
});

test("status --wait --timeout-ms bounds the wait under state-lock contention and checks only the job asked for", async () => {
  const workspace = makeTempDir();
  const holder = spawnSleeper();
  const target = "task-mwzfxc11-tgt001";
  const other = "task-mwzfxc11-oth001";
  writeTrackedJobs(workspace, [
    // Its worker is gone, so reading it wants a repair, which needs the lock.
    { id: target, status: "running", phase: "running", pid: await deadPid(), pidStartedAt: "Thu Jan  1 00:00:00 1970", startedAt: minutesAgo(9) },
    { id: other, status: "running", phase: "running", pid: await deadPid(), pidStartedAt: "Thu Jan  1 00:00:00 1970", startedAt: minutesAgo(9) }
  ]);
  writeLock(workspace, { pid: holder, pidStartedAt: startTimeOf(holder), token: "busy" });

  const started = Date.now();
  const waited = companionJson(["status", target, "--wait", "--timeout-ms", "300"], { cwd: workspace, timeout: 20000 });
  const elapsed = Date.now() - started;
  assert.equal(waited.payload?.waitOutcome, "failed", waited.stderr);
  assert.ok(waited.payload.waitedMs <= 300 + 250, `the wait took ${waited.payload.waitedMs} ms for a 300 ms budget`);
  assert.ok(elapsed < 3000, `the command took ${elapsed} ms for a 300 ms budget`);

  // Without contention the repair is written, for the job asked for only.
  fs.unlinkSync(lockFileOf(workspace));
  const again = companionJson(["status", target, "--wait", "--timeout-ms", "5000"], { cwd: workspace });
  assert.equal(again.payload.waitOutcome, "failed", again.stderr);
  const statuses = Object.fromEntries(readState(workspace).jobs.map((job) => [job.id, job.status]));
  assert.deepEqual(statuses, { [target]: "failed", [other]: "running" }, "another job must not be checked or repaired");
});

test("status --wait --timeout-ms 0 checks once and returns at once", () => {
  const workspace = makeTempDir();
  const sleeper = spawnSleeper();
  const id = "task-mwzfxc11-zero01";
  writeTrackedJobs(workspace, [{ id, status: "running", phase: "running", pid: sleeper, pidStartedAt: startTimeOf(sleeper), startedAt: minutesAgo(1) }]);
  const started = Date.now();
  const waited = companionJson(["status", id, "--wait", "--timeout-ms", "0"], { cwd: workspace, timeout: 20000 });
  assert.equal(waited.status, 2, waited.stderr);
  assert.equal(waited.payload.waitOutcome, "timeout");
  assert.equal(waited.payload.timeoutMs, 0);
  assert.ok(Date.now() - started < 5000, "--timeout-ms 0 must not wait");
  const negative = companion(["status", id, "--wait", "--timeout-ms", "-5"], { cwd: workspace });
  assert.equal(negative.status, 1);
  assert.match(negative.stderr, /--timeout-ms must be a number of milliseconds/);
});

function stateRootOf() {
  return probe(`import { resolveStateRoot } from ${STATE}; console.log(resolveStateRoot());`).trim();
}

function foreignStateDir(name, jobs, jobFiles = {}) {
  const stateDir = path.join(stateRootOf(), `${name}-${Math.random().toString(16).slice(2, 18).padEnd(16, "0")}`);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs }));
  for (const [id, record] of Object.entries(jobFiles)) {
    fs.writeFileSync(path.join(stateDir, "jobs", `${id}.json`), JSON.stringify(record));
  }
  return stateDir;
}

test("a full job id recorded in two other workspaces is refused, naming both, instead of answered from one", () => {
  const here = makeTempDir();
  const id = "task-mwzfxc11-dup001";
  const first = path.join(makeTempDir(), "checkout-one");
  const second = path.join(makeTempDir(), "checkout-two");
  for (const workspaceRoot of [first, second]) {
    const job = { id, status: "completed", phase: "done", workspaceRoot, updatedAt: minutesAgo(1) };
    foreignStateDir(path.basename(workspaceRoot), [job], { [id]: { ...job, rendered: `Answer from ${workspaceRoot}\n` } });
  }
  for (const command of ["status", "result", "cancel"]) {
    const outcome = companion([command, id], { cwd: here });
    assert.equal(outcome.status, 1, `${command} must refuse: ${outcome.stdout}`);
    assert.ok(outcome.stderr.includes(first) && outcome.stderr.includes(second), `${command}: ${outcome.stderr}`);
    assert.match(outcome.stderr, /--cwd/);
    assert.doesNotMatch(outcome.stdout, /Answer from/);
  }
});

test("a job known only by its job file is found and selected, in this workspace or another", () => {
  const here = makeTempDir();
  const there = path.join(makeTempDir(), "lost-index");
  const remote = "task-mwzfxc11-file01";
  const job = { id: remote, status: "completed", phase: "done", title: "Codex Task", jobClass: "task", workspaceRoot: there, updatedAt: minutesAgo(1) };
  foreignStateDir("lost-index", [], { [remote]: { ...job, rendered: "Only the job file remembers this.\n" } });
  const result = companion(["result", remote], { cwd: here });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Only the job file remembers this\./);

  const local = "task-mwzfxc11-file02";
  const stateDir = stateDirOf(here);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: [] }));
  fs.writeFileSync(path.join(stateDir, "jobs", `${local}.json`), JSON.stringify({ ...job, id: local, workspaceRoot: here, rendered: "Local file only.\n" }));
  const status = companionJson(["status", local], { cwd: here });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.payload.job.status, "completed");
  assert.doesNotMatch(status.stderr, /another workspace/);
});

test("job lookup and writes never follow a symlinked jobs folder out of the state root", () => {
  const here = makeTempDir();
  const id = "task-mwzfxc11-link01";
  const outside = makeTempDir();
  fs.writeFileSync(path.join(outside, `${id}.json`), JSON.stringify({ id, status: "completed", rendered: "From outside the state root.\n" }));
  const stateDir = path.join(stateRootOf(), "linked-0123456789abcdef");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.symlinkSync(outside, path.join(stateDir, "jobs"));

  const lookup = companion(["result", id], { cwd: here });
  assert.equal(lookup.status, 1);
  assert.match(lookup.stderr, new RegExp(`No job ${id} in any Codex workspace`));
  assert.doesNotMatch(lookup.stdout, /From outside/);

  // This workspace's own jobs folder as a symlink: refused, and nothing written there.
  const linkedWorkspace = makeTempDir();
  const ownStateDir = stateDirOf(linkedWorkspace);
  const target = makeTempDir();
  fs.mkdirSync(ownStateDir, { recursive: true });
  fs.symlinkSync(target, path.join(ownStateDir, "jobs"));
  const refused = companion(["task", "--background", "hello"], { cwd: linkedWorkspace, env: fakeCodexEnv().env });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /not a real directory/);
  assert.deepEqual(fs.readdirSync(target), []);
});

test("a job whose state.json entry is finished is not run, even when its job file says it is running", () => {
  const repo = makeRepo();
  const { env, binDir } = fakeCodexEnv();
  const id = "task-mwzfxc11-term01";
  const stateDir = stateDirOf(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const base = { id, kind: "task", title: "Codex Task", jobClass: "task", workspaceRoot: repo, logFile: path.join(jobsDir, `${id}.log`) };
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: [{ ...base, status: "completed", phase: "done", updatedAt: minutesAgo(1) }] }));
  const request = { cwd: repo, prompt: "do it again", write: false, jobId: id };
  fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify({ ...base, status: "running", request, rendered: "The original answer.\n" }));
  fs.writeFileSync(base.logFile, "");

  const worker = companion(["task-worker", "--cwd", repo, "--job-id", id], { cwd: repo, env });
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false, "Codex must not have been started");
  assert.equal(readJobFile(repo, id).rendered, "The original answer.\n");
});

test("with ps failing, no live worker, launcher or lock holder is taken for a dead one", async () => {
  const workspace = makeTempDir();
  const worker = spawnSleeper();
  const launcher = spawnSleeper();
  const jobs = writeTrackedJobs(workspace, [
    { id: "task-mwzfxc11-psden1", status: "running", phase: "running", pid: worker, pidStartedAt: startTimeOf(worker), startedAt: minutesAgo(9) },
    { id: "task-mwzfxc11-psden2", status: "queued", phase: "queued", launcherPid: launcher, launcherPidStartedAt: startTimeOf(launcher), createdAt: minutesAgo(30) },
    { id: "task-mwzfxc11-psden3", status: "running", phase: "running", pid: await deadPid(), pidStartedAt: "Thu Jan  1 00:00:00 1970", startedAt: minutesAgo(9) }
  ]);
  const env = { ...process.env, PATH: `${deniedPsDir()}:${process.env.PATH}`, CODEX_COMPANION_QUEUED_GRACE_MS: "0" };
  const listing = companionJson(["status", "--all"], { cwd: workspace, env });
  assert.equal(listing.status, 0, listing.stderr);
  const statuses = Object.fromEntries(readState(workspace).jobs.map((job) => [job.id, job.status]));
  assert.deepEqual(statuses, {
    [jobs[0].id]: "running",
    [jobs[1].id]: "queued",
    // A pid that does not exist needs no ps to be known gone.
    [jobs[2].id]: "failed"
  });
});

test("cancel interrupts the turn on the broker that runs it, after a login change has recorded a newer broker", async () => {
  const binDir = fs.mkdtempSync(path.join("/tmp", "cxr-bin-"));
  installFakeCodex(binDir, "interruptible-slow-task");
  const codexHome = fs.mkdtempSync(path.join("/tmp", "cxr-home-"));
  const authFile = path.join(codexHome, "auth.json");
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "old" } }));
  const env = {
    ...buildEnv(binDir),
    TMPDIR: fs.mkdtempSync(path.join("/tmp", "cxr-tmp-")),
    CLAUDE_PLUGIN_DATA: fs.mkdtempSync(path.join("/tmp", "cxr-data-")),
    CODEX_HOME: codexHome,
    CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "5000"
  };
  delete env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
  const repo = makeRepo();
  const brokerOf = () =>
    JSON.parse(probe(`import { loadBrokerSession } from ${LIFECYCLE_LIB}; console.log(JSON.stringify(loadBrokerSession(process.argv[1])));`, [repo], env));

  const launched = companionJson(["task", "--background", "long running work"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = launched.payload;
  const running = await waitFor(
    () => {
      try {
        const job = readJobFile(repo, jobId, env);
        return job.status === "running" && job.turnId ? job : null;
      } catch {
        return null;
      }
    },
    { what: "the job's turn to start" }
  );
  const oldBroker = brokerOf();
  cleanupPids.add(oldBroker.pid);
  cleanupPids.add(running.pid);

  // `codex login` again: the next client gets a fresh broker, and broker.json names it.
  await new Promise((resolve) => setTimeout(resolve, 30));
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "new" } }));
  probe(`import { ensureBrokerSession } from ${LIFECYCLE_LIB}; await ensureBrokerSession(process.argv[1]);`, [repo], env);
  const newBroker = brokerOf();
  cleanupPids.add(newBroker.pid);
  assert.notEqual(newBroker.pid, oldBroker.pid, "a newer broker should be recorded");

  const cancel = companionJson(["cancel", jobId], { cwd: repo, env });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(cancel.payload.turnInterrupted, true, "the interrupt must be accepted");
  const interrupts = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8")).interrupts ?? [];
  const forJob = interrupts.filter((entry) => entry.turnId === running.turnId);
  assert.ok(forJob.length > 0, "an interrupt should be sent for the job's turn");
  assert.ok(forJob.every((entry) => entry.known), `the interrupt went to an app-server that does not run the turn: ${JSON.stringify(interrupts)}`);
});
