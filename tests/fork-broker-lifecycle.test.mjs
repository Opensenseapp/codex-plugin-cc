// Broker lifecycle acceptance tests for this fork.
//
// These drive the companion CLI and the session hook as black boxes, so they hold
// whichever upstream fixes supply the behaviour. Every test runs with an isolated
// environment: its own TMPDIR (short, so Unix socket paths fit), its own
// CLAUDE_PLUGIN_DATA, and none of the inherited broker variables, so a test can
// never reach a live broker on the machine running the suite.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");
const LIFECYCLE_LIB = path.join(PLUGIN_ROOT, "scripts", "lib", "broker-lifecycle.mjs");
const STATE_LIB = path.join(PLUGIN_ROOT, "scripts", "lib", "state.mjs");
const IDLE_ENV = "CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS";
const INHERITED_BROKER_VARS = [
  "CODEX_COMPANION_APP_SERVER_ENDPOINT",
  "CODEX_COMPANION_APP_SERVER_PID_FILE",
  "CODEX_COMPANION_APP_SERVER_LOG_FILE",
  "CODEX_COMPANION_SESSION_ID",
  "CODEX_COMPANION_TRANSCRIPT_PATH",
  "CODEX_BROKER_IDLE_MS",
  IDLE_ENV,
  "GROK_SESSION_ID",
  "CLAUDE_ENV_FILE"
];

const cleanupPids = new Set();

function shortTempDir(prefix = "cxt-") {
  return fs.mkdtempSync(path.join("/tmp", prefix));
}

function isolatedEnv(binDir, extra = {}) {
  const env = buildEnv(binDir);
  for (const name of INHERITED_BROKER_VARS) {
    delete env[name];
  }
  env.TMPDIR = shortTempDir("cxt-tmp-");
  env.CLAUDE_PLUGIN_DATA = shortTempDir("cxt-data-");
  return { ...env, ...extra };
}

function makeRepo(dir = shortTempDir("cxt-repo-")) {
  fs.mkdirSync(dir, { recursive: true });
  initGitRepo(dir);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: dir });
  run("git", ["commit", "-m", "init"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "hello again\n");
  return dir;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function processTree(rootPid) {
  const ps = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  const rows = ps.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((row) => row.length === 2 && Number.isInteger(row[0]));
  const tree = [rootPid];
  for (let index = 0; index < tree.length; index++) {
    for (const [pid, ppid] of rows) {
      if (ppid === tree[index] && !tree.includes(pid)) {
        tree.push(pid);
      }
    }
  }
  return tree;
}

async function waitForTreeExit(pids, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter(isAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    alive = alive.filter(isAlive);
  }
  return alive;
}

function readBrokerRecord(cwd, env) {
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { loadBrokerSession } from ${JSON.stringify(LIFECYCLE_LIB)};` +
        `process.stdout.write(JSON.stringify(loadBrokerSession(process.argv[1]) ?? null));`,
      cwd
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(probe.status, 0, probe.stderr);
  return JSON.parse(probe.stdout);
}

function resolveStateDirFor(cwd, env) {
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { resolveStateDir } from ${JSON.stringify(STATE_LIB)};` +
        `process.stdout.write(resolveStateDir(process.argv[1]));`,
      cwd
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(probe.status, 0, probe.stderr);
  return probe.stdout;
}

function companion(args, { cwd, env }) {
  const result = run("node", [SCRIPT, ...args], { cwd, env });
  assert.equal(result.status, 0, `${args.join(" ")} failed: ${result.stderr}`);
  return result;
}

function startBrokerFor(cwd, env) {
  companion(["task", "say hello"], { cwd, env });
  const record = readBrokerRecord(cwd, env);
  assert.ok(record?.pid, "expected a shared broker to be recorded for the workspace");
  const tree = processTree(record.pid);
  tree.forEach((pid) => cleanupPids.add(pid));
  return { pid: record.pid, endpoint: record.endpoint, tree };
}

function spawnSleeper() {
  // Started through a shell that exits at once, so the sleeper belongs to launchd/init,
  // which reaps it as soon as it dies. A direct child would linger as a zombie until
  // this process reaps it, and kill(pid, 0) succeeds on a zombie.
  const result = spawnSync("/bin/sh", ["-c", `"${process.execPath}" -e "setInterval(() => {}, 1000)" >/dev/null 2>&1 & echo $!`], {
    encoding: "utf8"
  });
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `could not start a sleeper: ${result.stderr}`);
  cleanupPids.add(pid);
  return pid;
}

function runHook(event, { input, env, cwd, deadlineMs = 10000 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [SESSION_HOOK, event], { cwd, env, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), deadlineMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, ms: Date.now() - started, stderr });
    });
    child.stdin.end(JSON.stringify({ hook_event_name: event, ...input }));
  });
}

test.after(() => {
  for (const pid of cleanupPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

function fixture(behavior = "review-ok", extra = {}) {
  const binDir = shortTempDir("cxt-bin-");
  installFakeCodex(binDir, behavior);
  return isolatedEnv(binDir, extra);
}

test("brokers the session started in other worktrees are gone after session end", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "1000", CODEX_COMPANION_SESSION_ID: "sess-s" });
  const repoA = makeRepo();
  const worktreeB = makeRepo();
  const brokerA = startBrokerFor(repoA, env);
  const brokerB = startBrokerFor(worktreeB, env);

  const hook = await runHook("SessionEnd", { input: { session_id: "sess-s", cwd: repoA }, env, cwd: repoA });
  assert.equal(hook.code, 0, hook.stderr);

  assert.deepEqual(await waitForTreeExit([...brokerA.tree, ...brokerB.tree], 5000), []);
});

test("an idle broker exits after CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "1000" });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, env);

  assert.deepEqual(await waitForTreeExit(broker.tree, 4000), []);
  assert.equal(readBrokerRecord(repo, env), null, "the exiting broker should clear its own record");
});

test("an idle broker with no Claude session id still exits after the idle timeout", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "1000", GROK_SESSION_ID: "grok-session-1" });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, env);

  assert.deepEqual(await waitForTreeExit(broker.tree, 4000), []);
});

test("an idle broker takes the tools its app-server launched down with it", async () => {
  const toolPidFile = path.join(shortTempDir("cxt-tool-"), "tool.pid");
  const env = fixture("review-ok", { [IDLE_ENV]: "1000", FAKE_CODEX_TOOL_PID_FILE: toolPidFile });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, env);
  const toolPid = Number(fs.readFileSync(toolPidFile, "utf8"));
  cleanupPids.add(toolPid);
  assert.ok(isAlive(toolPid));

  assert.deepEqual(await waitForTreeExit([...broker.tree, toolPid], 6000), []);
});

test("an unreachable recorded broker does not block commands and is gone within 5 s", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "1000" });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, env);
  const socketPath = broker.endpoint.replace(/^unix:/, "");
  fs.unlinkSync(socketPath);

  const result = companion(["task", "say hello again"], { cwd: repo, env });
  assert.match(result.stdout, /Handled the requested task/);

  assert.deepEqual(await waitForTreeExit(broker.tree, 5000), []);
});

test("a broker that answers after a slow first probe is reused, not replaced", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "60000" });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, env);

  process.kill(broker.pid, "SIGSTOP");
  const pending = new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, "task", "second request"], { cwd: repo, env, stdio: "ignore" });
    child.on("close", resolve);
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.kill(broker.pid, "SIGCONT");
  assert.equal(await pending, 0);

  assert.equal(readBrokerRecord(repo, env)?.pid, broker.pid);
  assert.ok(isAlive(broker.pid));
});

test("session end keeps a shared broker running while another session's job is active", async () => {
  const base = fixture("interruptible-slow-task", { [IDLE_ENV]: "60000" });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, { ...base, CODEX_COMPANION_SESSION_ID: "sess-t" });

  const launched = companion(["task", "--background", "--json", "long running work"], {
    cwd: repo,
    env: { ...base, CODEX_COMPANION_SESSION_ID: "sess-t" }
  });
  const { jobId } = JSON.parse(launched.stdout);

  const hook = await runHook("SessionEnd", {
    input: { session_id: "sess-s", cwd: repo },
    env: { ...base, CODEX_COMPANION_SESSION_ID: "sess-s" },
    cwd: repo
  });
  assert.equal(hook.code, 0, hook.stderr);
  assert.ok(isAlive(broker.pid), "the shared broker must survive another session ending");

  const waited = companion(["status", jobId, "--wait", "--timeout-ms", "15000", "--json"], {
    cwd: repo,
    env: { ...base, CODEX_COMPANION_SESSION_ID: "sess-t" }
  });
  assert.equal(JSON.parse(waited.stdout).job.status, "completed");
});

test("session end does not signal a recorded pid whose process start time no longer matches", async () => {
  const env = fixture("review-ok");
  const repo = makeRepo();
  const sleeper = spawnSleeper();
  const stateDir = resolveStateDirFor(repo, env);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "broker.json"),
    JSON.stringify({ endpoint: "unix:/tmp/cxt-missing/broker.sock", pid: sleeper, pidStartedAt: "Thu Jan  1 00:00:00 1970" })
  );

  const hook = await runHook("SessionEnd", { input: { session_id: "sess-s", cwd: repo }, env, cwd: repo });
  assert.equal(hook.code, 0, hook.stderr);
  assert.ok(isAlive(sleeper), "an unrelated process that reused the pid must not be signalled");
});

test("a recorded broker whose pid now belongs to another process is replaced without signalling it", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "60000" });
  const repo = makeRepo();
  const sleeper = spawnSleeper();
  const stateDir = resolveStateDirFor(repo, env);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "broker.json"),
    JSON.stringify({ endpoint: "unix:/tmp/cxt-missing/broker.sock", pid: sleeper, pidStartedAt: "Thu Jan  1 00:00:00 1970" })
  );

  companion(["task", "say hello"], { cwd: repo, env });

  const record = readBrokerRecord(repo, env);
  assert.ok(record?.pid && record.pid !== sleeper, "a fresh broker should replace the stale record");
  processTree(record.pid).forEach((pid) => cleanupPids.add(pid));
  assert.ok(isAlive(sleeper), "the process that reused the pid must not be signalled");
});

test("session end with five brokers finishes within 4000 ms", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "1000", CODEX_COMPANION_SESSION_ID: "sess-s" });
  const repos = Array.from({ length: 4 }, () => makeRepo());
  const brokers = repos.map((repo) => startBrokerFor(repo, env));

  // The fifth "broker" accepts connections but never answers, like a wedged broker.
  const hookRepo = makeRepo();
  const stuckDir = shortTempDir("cxt-stuck-");
  const stuckSocket = path.join(stuckDir, "broker.sock");
  const stuck = net.createServer(() => {}).listen(stuckSocket);
  await new Promise((resolve) => stuck.once("listening", resolve));
  const stateDir = resolveStateDirFor(hookRepo, env);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "broker.json"), JSON.stringify({ endpoint: `unix:${stuckSocket}` }));

  try {
    const hook = await runHook("SessionEnd", { input: { session_id: "sess-s", cwd: hookRepo }, env, cwd: hookRepo });
    assert.equal(hook.signal, null, "the hook hung until the external deadline");
    assert.ok(hook.ms < 4000, `SessionEnd took ${hook.ms} ms`);
    assert.deepEqual(await waitForTreeExit(brokers.flatMap((broker) => broker.tree), 5000), []);
  } finally {
    stuck.close();
  }
});

test("an idle timeout does not stop a broker while a job is still running", async () => {
  const env = fixture("interruptible-slow-task", { [IDLE_ENV]: "1000" });
  const repo = makeRepo();

  const result = companion(["task", "five second job"], { cwd: repo, env });
  assert.match(result.stdout, /Handled the requested task/);

  const record = readBrokerRecord(repo, env);
  const tree = record?.pid ? processTree(record.pid) : [];
  tree.forEach((pid) => cleanupPids.add(pid));
  assert.deepEqual(await waitForTreeExit(tree, 4000), []);
  assert.equal(readBrokerRecord(repo, env), null);
});

test("activity resets the broker idle clock", async () => {
  // Each gap (1.5 s plus companion start-up) stays under the 4 s timeout, while the
  // whole run lasts well over twice the timeout, so only a reset clock keeps one broker.
  const env = fixture("review-ok", { [IDLE_ENV]: "4000" });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, env);
  const started = Date.now();

  for (let index = 0; index < 5; index++) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    companion(["task", `keepalive ${index}`], { cwd: repo, env });
    assert.equal(readBrokerRecord(repo, env)?.pid, broker.pid, `request ${index} was served by a new broker`);
  }
  assert.ok(Date.now() - started > 8000, "the run must outlast twice the idle timeout");
});

test("session end stops a broker in a worktree whose path contains spaces and quotes", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "1000", CODEX_COMPANION_SESSION_ID: "sess-s" });
  const hookRepo = makeRepo();
  const oddWorktree = makeRepo(path.join(shortTempDir("cxt-odd-"), 'wt "a" b', "é"));
  const broker = startBrokerFor(oddWorktree, env);

  const hook = await runHook("SessionEnd", { input: { session_id: "sess-s", cwd: hookRepo }, env, cwd: hookRepo });
  assert.equal(hook.code, 0, hook.stderr);
  assert.deepEqual(await waitForTreeExit(broker.tree, 5000), []);
});

test("session end without a session id signals no broker", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "60000" });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, env);

  const hook = await runHook("SessionEnd", { input: { session_id: "", cwd: repo }, env, cwd: repo });
  assert.equal(hook.code, 0, hook.stderr);
  assert.deepEqual(broker.tree.filter((pid) => !isAlive(pid)), []);
});

test("reaping never signals a broker recorded by a different state directory", async () => {
  const env = fixture("review-ok", { [IDLE_ENV]: "60000" });
  const repo = makeRepo();
  const broker = startBrokerFor(repo, env);

  const otherEnv = { ...env, CLAUDE_PLUGIN_DATA: shortTempDir("cxt-data-other-") };
  for (const event of ["SessionStart", "SessionEnd"]) {
    const hook = await runHook(event, { input: { session_id: "sess-other", cwd: repo }, env: otherEnv, cwd: repo });
    assert.equal(hook.code, 0, hook.stderr);
  }
  assert.deepEqual(broker.tree.filter((pid) => !isAlive(pid)), []);
});

test("a legacy broker record without identity fields is never signalled", async () => {
  const env = fixture("review-ok");
  delete env.CLAUDE_PLUGIN_DATA;
  const repo = makeRepo();
  const sleeper = spawnSleeper();
  const stateDir = resolveStateDirFor(repo, env);
  fs.mkdirSync(stateDir, { recursive: true });
  const legacyDir = shortTempDir("cxt-legacy-");
  fs.writeFileSync(
    path.join(stateDir, "broker.json"),
    JSON.stringify({
      endpoint: `unix:${path.join(legacyDir, "broker.sock")}`,
      pidFile: path.join(legacyDir, "broker.pid"),
      logFile: path.join(legacyDir, "broker.log"),
      pid: sleeper
    })
  );

  for (const event of ["SessionStart", "SessionEnd"]) {
    const hook = await runHook(event, { input: { session_id: "sess-s", cwd: repo }, env, cwd: repo });
    assert.equal(hook.code, 0, hook.stderr);
  }
  assert.ok(isAlive(sleeper), "a legacy record's pid must never be signalled");
});

test("task reads a prompt from stdin verbatim, shell metacharacters included", () => {
  const binDir = shortTempDir("cxt-bin-");
  installFakeCodex(binDir, "review-ok");
  const env = isolatedEnv(binDir, { [IDLE_ENV]: "1000" });
  const repo = makeRepo();
  const prompt = "Explain $(touch PWNED) and `whoami` and $HOME, with 'quotes' and \"doubles\".\nSecond line.";

  const result = run("node", [SCRIPT, "task"], { cwd: repo, env, input: prompt });
  assert.equal(result.status, 0, result.stderr);

  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.ok(state.lastTurnStart.prompt.includes(prompt), "the prompt must reach Codex unchanged");
  assert.equal(fs.existsSync(path.join(repo, "PWNED")), false);
});

test("the stop review gate allows the stop after 3 blocked rounds by default", () => {
  const binDir = shortTempDir("cxt-bin-");
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir, { [IDLE_ENV]: "1000" });
  delete env.CODEX_REVIEW_GATE_MAX_ROUNDS;
  const repo = makeRepo();
  const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
  companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env });

  const stop = (active) =>
    run("node", [STOP_HOOK], {
      cwd: repo,
      env,
      input: JSON.stringify({
        cwd: repo,
        session_id: "sess-gate",
        stop_hook_active: active,
        last_assistant_message: "I completed the refactor and updated the retry logic."
      })
    });
  const decision = (result) => {
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout).decision ?? "allow" : "allow";
  };

  assert.equal(decision(stop(false)), "block");
  assert.equal(decision(stop(true)), "block");
  assert.equal(decision(stop(true)), "block");
  const fourth = stop(true);
  assert.equal(decision(fourth), "allow");
  assert.match(fourth.stderr, /limit of 3 round/i);
});

test("a foreground task gets no short turn budget unless one is asked for", () => {
  // Rescue runs give their Bash call 10 minutes; a 110 s foreground cap would cut them short.
  const binDir = shortTempDir("cxt-bin-");
  installFakeCodex(binDir, "review-ok");
  const env = isolatedEnv(binDir, { [IDLE_ENV]: "1000" });
  delete env.CODEX_TURN_TIMEOUT_MS;
  const repo = makeRepo();

  companion(["task", "say hello"], { cwd: repo, env });
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.turnTimeoutEnv, null);
});
