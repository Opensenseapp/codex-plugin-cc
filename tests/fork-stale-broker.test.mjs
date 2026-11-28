// A job never reuses a shared app-server broker that holds an out-of-date login.
//
// Evidence from a week of use: after `codex login`, the long-lived broker's app-server
// kept the old tokens and every job failed with "Your access token could not be
// refreshed because you have since logged out or signed in to another account", while
// `codex exec` picked up the new login at once. A broker that started before the latest
// change to Codex's auth file ($CODEX_HOME/auth.json, default ~/.codex/auth.json), or
// whose turn failed with that message, is now left to exit on its own, and the next job
// starts a fresh one.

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
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const LIFECYCLE_LIB = path.join(ROOT, "plugins", "codex", "scripts", "lib", "broker-lifecycle.mjs");
const STALE_LOGIN =
  "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.";
const INHERITED_VARS = [
  "CODEX_COMPANION_APP_SERVER_ENDPOINT",
  "CODEX_COMPANION_SESSION_ID",
  "CODEX_BROKER_IDLE_MS",
  "CODEX_TURN_TIMEOUT_MS",
  "CODEX_HOME",
  "CLAUDE_ENV_FILE"
];
const cleanupPids = new Set();

test.after(() => {
  for (const pid of cleanupPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

function shortTempDir(prefix) {
  return fs.mkdtempSync(path.join("/tmp", prefix));
}

function fixture(behavior = "review-ok", extra = {}) {
  const binDir = shortTempDir("cxs-bin-");
  installFakeCodex(binDir, behavior);
  const env = buildEnv(binDir);
  for (const name of INHERITED_VARS) {
    delete env[name];
  }
  const codexHome = shortTempDir("cxs-home-");
  return {
    env: {
      ...env,
      TMPDIR: shortTempDir("cxs-tmp-"),
      CLAUDE_PLUGIN_DATA: shortTempDir("cxs-data-"),
      CODEX_HOME: codexHome,
      CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "60000",
      ...extra
    },
    binDir,
    authFile: path.join(codexHome, "auth.json")
  };
}

function makeRepo() {
  const repo = shortTempDir("cxs-repo-");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function companion(args, { cwd, env }) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: "utf8" });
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
  const record = JSON.parse(probe.stdout);
  if (record?.pid) {
    cleanupPids.add(record.pid);
  }
  return record;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

// `codex login` rewrites auth.json; give it a modification time after the broker started.
async function logInAgain(authFile) {
  await new Promise((resolve) => setTimeout(resolve, 30));
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: `new-${Date.now()}` } }));
  const now = new Date();
  fs.utimesSync(authFile, now, now);
}

function runTask(repo, env, prompt = "say hello") {
  const result = companion(["task", prompt], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

// An open connection keeps a broker from going idle, so a test can check it is still
// running without racing its idle timeout.
async function holdBrokerOpen(endpoint) {
  const socket = net.createConnection({ path: endpoint.replace(/^unix:/, "") });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return () => new Promise((resolve) => socket.end(resolve));
}

test("a job does not reuse a broker that started before the latest login, and the old broker is left to exit", async () => {
  const { env, authFile } = fixture("review-ok", { CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "3000" });
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "old" } }));
  const repo = makeRepo();

  runTask(repo, env);
  const before = readBrokerRecord(repo, env);
  assert.ok(before?.pid && before.startedAt, "the broker record should say when it started");
  // Held open until the check below, however long the second job takes.
  const releaseOldBroker = await holdBrokerOpen(before.endpoint);

  await logInAgain(authFile);
  runTask(repo, env, "say hello again");
  const after = readBrokerRecord(repo, env);
  assert.ok(after?.pid && after.pid !== before.pid, "a fresh broker should serve the job");
  assert.ok(isAlive(before.pid), "the old broker must not be stopped by the new job");

  // The new broker is held open too, so its own idle exit (which clears its record)
  // cannot stand in for the old broker's.
  const releaseNewBroker = await holdBrokerOpen(after.endpoint);
  await releaseOldBroker();
  assert.ok(await waitFor(() => !isAlive(before.pid), 15000), "the old broker should exit by itself once idle");
  assert.equal(fs.existsSync(before.sessionDir), false, "the old broker should remove its own directory");
  assert.equal(readBrokerRecord(repo, env)?.pid, after.pid, "the old broker's exit must not clear the new record");
  await releaseNewBroker();
});

test("a broker that started after the latest login is reused", async () => {
  const { env, authFile } = fixture();
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "current" } }));
  const repo = makeRepo();

  runTask(repo, env);
  const first = readBrokerRecord(repo, env);
  runTask(repo, env, "say hello again");
  assert.equal(readBrokerRecord(repo, env)?.pid, first.pid);
});

test("a broker with an out-of-date login keeps serving the turn it is running", async () => {
  const { env, authFile } = fixture("interruptible-slow-task");
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "old" } }));
  const repo = makeRepo();

  const launched = companion(["task", "--background", "--json", "long running work"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  assert.ok(await waitFor(() => readBrokerRecord(repo, env)?.pid), "the background job should start a broker");
  const old = readBrokerRecord(repo, env);
  await waitFor(() => {
    const status = JSON.parse(companion(["status", jobId, "--json"], { cwd: repo, env }).stdout);
    return status.job.turnId;
  });

  await logInAgain(authFile);
  // Another job starts a fresh broker while the old one is mid-turn.
  const second = spawn(process.execPath, [SCRIPT, "task", "--background", "--json", "second job"], { cwd: repo, env, stdio: "ignore" });
  await new Promise((resolve) => second.on("close", resolve));
  assert.ok(await waitFor(() => readBrokerRecord(repo, env)?.pid !== old.pid), "a fresh broker should be recorded");

  const waited = companion(["status", jobId, "--wait", "--timeout-ms", "20000", "--json"], { cwd: repo, env });
  assert.equal(JSON.parse(waited.stdout).job.status, "completed", "the running turn must finish on the old broker");
  assert.ok(isAlive(old.pid), "the old broker must not be stopped while it was busy");
});

test("a turn that fails because the login is out of date marks its broker stale for the next job", () => {
  const { env } = fixture("turn-error", { FAKE_CODEX_ERRORS: JSON.stringify([STALE_LOGIN]) });
  const repo = makeRepo();

  const failed = companion(["task", "say hello"], { cwd: repo, env });
  assert.notEqual(failed.status, 0);
  const marked = readBrokerRecord(repo, env);
  assert.ok(marked?.staleReason, "the broker record should be marked stale");

  companion(["task", "say hello again"], { cwd: repo, env });
  const next = readBrokerRecord(repo, env);
  assert.ok(next?.pid && next.pid !== marked.pid, "the next job should start a fresh broker");
  assert.ok(isAlive(marked.pid), "the stale broker is left to exit on its own");
});

test("without CODEX_HOME, the login checked is ~/.codex/auth.json", async () => {
  const { env } = fixture();
  delete env.CODEX_HOME;
  env.HOME = shortTempDir("cxs-user-");
  const authFile = path.join(env.HOME, ".codex", "auth.json");
  fs.mkdirSync(path.dirname(authFile), { recursive: true });
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "old" } }));
  const repo = makeRepo();

  runTask(repo, env);
  const before = readBrokerRecord(repo, env);
  await logInAgain(authFile);
  runTask(repo, env, "say hello again");
  assert.notEqual(readBrokerRecord(repo, env)?.pid, before.pid);
});

test("setup's login check does not ask a broker that holds an out-of-date login", async () => {
  const { env, authFile, binDir } = fixture();
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "old" } }));
  const repo = makeRepo();
  runTask(repo, env);
  readBrokerRecord(repo, env);
  const startsBefore = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8")).appServerStarts;

  await logInAgain(authFile);
  const setup = companion(["setup", "--json"], { cwd: repo, env });
  assert.equal(setup.status, 0, setup.stderr);
  const startsAfter = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8")).appServerStarts;
  assert.equal(startsAfter, startsBefore + 1, "setup should read the login from a fresh app-server");
});

const MODEL_UNSUPPORTED = "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.";

// An independent review found that hint precedence decided broker retirement: a turn
// whose errors held both an account-plan message and the stale-login message got the
// account-plan hint, and its broker kept taking jobs.
test("a turn with the stale-login message among its errors marks its broker stale, whichever hint is shown", () => {
  const { env } = fixture("turn-error", {
    FAKE_CODEX_ERRORS: JSON.stringify([STALE_LOGIN]),
    FAKE_CODEX_FINAL_ERROR: MODEL_UNSUPPORTED
  });
  const repo = makeRepo();

  const failed = companion(["task", "--json", "say hello"], { cwd: repo, env });
  assert.notEqual(failed.status, 0);
  assert.equal(JSON.parse(failed.stdout).errorKind, "account-plan", "the terminal error decides the hint");
  assert.ok(readBrokerRecord(repo, env)?.staleReason, "the broker record should still be marked stale");
});

// The same review found that a relative CODEX_HOME was read against the companion's
// directory for the login check, while the broker and its app-server, started in the
// task's --cwd, read it against that.
test("a relative CODEX_HOME is made absolute once, and the broker's app-server gets that same path", () => {
  const { env, binDir } = fixture();
  const here = makeRepo();
  const there = makeRepo();
  env.CODEX_HOME = ".codex-relative";
  const expected = path.join(fs.realpathSync(here), ".codex-relative");
  fs.mkdirSync(expected, { recursive: true });
  fs.writeFileSync(path.join(expected, "auth.json"), JSON.stringify({ tokens: { refresh_token: "current" } }));

  const result = companion(["task", "--cwd", there, "say hello"], { cwd: here, env });
  assert.equal(result.status, 0, result.stderr);
  readBrokerRecord(there, { ...env, CODEX_HOME: expected });
  const { codexHomes } = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.ok(codexHomes.length > 0, "an app-server should have started");
  for (const home of codexHomes) {
    assert.ok(path.isAbsolute(home ?? ""), `the app-server got a relative CODEX_HOME: ${home}`);
    assert.equal(fs.realpathSync(home), expected);
  }
});

// The same review found that an auth file with a modification time in the future made
// every broker look older than the login, so each job replaced the broker before it.
test("an auth file with a future modification time does not make a fresh broker stale", () => {
  const { env, authFile } = fixture();
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "current" } }));
  const future = new Date(Date.now() + 3600 * 1000);
  fs.utimesSync(authFile, future, future);
  const repo = makeRepo();

  runTask(repo, env);
  const first = readBrokerRecord(repo, env);
  runTask(repo, env, "say hello again");
  assert.equal(readBrokerRecord(repo, env)?.pid, first.pid, "the same broker should be reused");
  // What it is compared with: the auth file as it was when the broker started.
  assert.equal(first.authFingerprint?.path, authFile);
  assert.equal(first.authFingerprint.mtimeMs, fs.statSync(authFile).mtimeMs);
});

test("an auth file rewritten with the same size and time still counts as a new login", () => {
  const { env, authFile } = fixture();
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { refresh_token: "aaaa" } }));
  const repo = makeRepo();

  runTask(repo, env);
  const first = readBrokerRecord(repo, env);
  const { mtime } = fs.statSync(authFile);
  // `codex login` writes a new file and renames it into place: a new inode.
  const replacement = `${authFile}.new`;
  fs.writeFileSync(replacement, JSON.stringify({ tokens: { refresh_token: "bbbb" } }));
  fs.utimesSync(replacement, mtime, mtime);
  fs.renameSync(replacement, authFile);
  runTask(repo, env, "say hello again");
  assert.notEqual(readBrokerRecord(repo, env)?.pid, first.pid, "a fresh broker should serve the job");
});
