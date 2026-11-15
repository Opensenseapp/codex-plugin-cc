// Fixes from the fork's final whole-branch review.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, run } from "./helpers.mjs";
import { terminateProcessTree } from "../plugins/codex/scripts/lib/process.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");
const LIB = path.join(PLUGIN_ROOT, "scripts", "lib");
const sleepers = new Set();

test.after(() => {
  for (const pid of sleepers) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

function tempDir(prefix) {
  return fs.mkdtempSync(path.join("/tmp", prefix));
}

function isolatedEnv(binDir, extra = {}) {
  const env = buildEnv(binDir);
  for (const name of ["CODEX_COMPANION_SESSION_ID", "CODEX_COMPANION_APP_SERVER_ENDPOINT", "CODEX_TURN_TIMEOUT_MS", "CLAUDE_ENV_FILE"]) {
    delete env[name];
  }
  return { ...env, TMPDIR: tempDir("cxr-tmp-"), CLAUDE_PLUGIN_DATA: tempDir("cxr-data-"), CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "1000", ...extra };
}

function makeRepo() {
  const repo = tempDir("cxr-repo-");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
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
  sleepers.add(pid);
  return pid;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function writeRunningJob(repo, env, job) {
  const probe = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { saveState } from ${JSON.stringify(path.join(LIB, "state.mjs"))};
      saveState(process.argv[1], { version: 1, config: {}, jobs: [JSON.parse(process.argv[2])] });`, repo, JSON.stringify(job)],
    { env, encoding: "utf8" }
  );
  assert.equal(probe.status, 0, probe.stderr);
}

test("terminateProcessTree never signals pid 0 or 1", () => {
  for (const pid of [0, 1, -1]) {
    const calls = [];
    const outcome = terminateProcessTree(pid, { platform: "darwin", killImpl: (...args) => calls.push(args) });
    assert.equal(outcome.attempted, false, `pid ${pid} must not be signalled`);
    assert.deepEqual(calls, []);
  }
});

test("session end does not signal a job runner pid that now belongs to another process", () => {
  const binDir = tempDir("cxr-bin-");
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir);
  const repo = makeRepo();
  const sleeper = spawnSleeper();
  writeRunningJob(repo, env, {
    id: "task-stale",
    status: "running",
    sessionId: "sess-a",
    pid: sleeper,
    pidStartedAt: "Thu Jan  1 00:00:00 1970",
    createdAt: "2026-11-15T00:00:00.000Z",
    updatedAt: "2026-11-15T00:00:00.000Z"
  });

  const result = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-a", cwd: repo })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(isAlive(sleeper), "a reused pid must not be signalled");
});

test("cancel does not signal a job runner pid that now belongs to another process", () => {
  const binDir = tempDir("cxr-bin-");
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir);
  const repo = makeRepo();
  const sleeper = spawnSleeper();
  writeRunningJob(repo, env, {
    id: "task-stale",
    status: "running",
    sessionId: "sess-a",
    pid: sleeper,
    pidStartedAt: "Thu Jan  1 00:00:00 1970",
    createdAt: "2026-11-15T00:00:00.000Z",
    updatedAt: "2026-11-15T00:00:00.000Z"
  });

  run("node", [SCRIPT, "cancel", "task-stale", "--json"], { cwd: repo, env });
  assert.ok(isAlive(sleeper), "a reused pid must not be signalled");
});

test("process identity checks work under any locale", () => {
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readProcessStartTime, snapshotProcessTree } from ${JSON.stringify(path.join(LIB, "process.mjs"))};
       const tree = snapshotProcessTree(process.pid, { expectedRootStartedAt: readProcessStartTime(process.pid) });
       process.stdout.write(JSON.stringify(tree.map((entry) => entry.pid)));`
    ],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: "ja_JP.UTF-8", LANG: "ja_JP.UTF-8" }, encoding: "utf8" }
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.ok(JSON.parse(probe.stdout).length > 0, "the snapshot must find the process under a Japanese locale");
});

test("turns have no deadline unless one is configured", async () => {
  const { resolveTurnTimeoutMs } = await import("../plugins/codex/scripts/lib/codex.mjs");
  const saved = process.env.CODEX_TURN_TIMEOUT_MS;
  delete process.env.CODEX_TURN_TIMEOUT_MS;
  try {
    assert.equal(resolveTurnTimeoutMs({}), null);
    assert.equal(resolveTurnTimeoutMs({ turnTimeoutMs: 45000 }), 45000);
  } finally {
    if (saved !== undefined) process.env.CODEX_TURN_TIMEOUT_MS = saved;
  }
});

test("an explicit turn budget interrupts the turn when it runs out", () => {
  const binDir = tempDir("cxr-bin-");
  installFakeCodex(binDir, "interruptible-slow-task");
  const env = isolatedEnv(binDir);
  const repo = makeRepo();

  const result = run("node", [SCRIPT, "task", "--turn-timeout-ms", "1000", "a slow job"], { cwd: repo, env });
  assert.notEqual(result.status, 0, "the command should fail when the budget runs out");
  assert.match(`${result.stdout}\n${result.stderr}`, /turn budget/i);

  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.ok(state.lastInterrupt?.turnId, "the running turn should be interrupted, not abandoned");
});

test("rescue prompts use a fresh heredoc delimiter that the text cannot contain", () => {
  const skill = fs.readFileSync(path.join(PLUGIN_ROOT, "skills", "codex-cli-runtime", "SKILL.md"), "utf8");
  const agent = fs.readFileSync(path.join(PLUGIN_ROOT, "agents", "codex-rescue.md"), "utf8");
  assert.match(skill, /<<'CODEX_TASK_PROMPT_<random>'/);
  assert.match(skill, /new random suffix for every call/i);
  assert.match(skill, /no line of the task text is exactly the delimiter/i);
  assert.doesNotMatch(skill, /<<'CODEX_TASK_PROMPT'\n/);
  assert.match(agent, /fresh random heredoc delimiter/i);
});
