// `task --output <file>` saves a job's final output to a file, and `task --cwd <dir>`
// picks the directory Codex works (and, under --write, can write) in.
//
// Evidence from a week of use: about 45 direct `codex exec` calls in 10 sessions
// bypassed the companion because it could not save the final report to a file
// (`codex exec -o`), and choosing Codex's working directory was not obvious.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = path.join(ROOT, "plugins", "codex", "scripts", "lib");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const POLICY = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";

function shortTempDir(prefix) {
  return fs.mkdtempSync(path.join("/tmp", prefix));
}

function fixture(behavior = "review-ok", extra = {}) {
  const binDir = shortTempDir("cxo-bin-");
  installFakeCodex(binDir, behavior);
  const env = buildEnv(binDir);
  for (const name of ["CODEX_COMPANION_APP_SERVER_ENDPOINT", "CODEX_COMPANION_SESSION_ID", "CODEX_TURN_TIMEOUT_MS", "CLAUDE_ENV_FILE"]) {
    delete env[name];
  }
  return {
    env: {
      ...env,
      TMPDIR: shortTempDir("cxo-tmp-"),
      CLAUDE_PLUGIN_DATA: shortTempDir("cxo-data-"),
      CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "1000",
      ...extra
    },
    binDir
  };
}

function makeRepo() {
  const repo = shortTempDir("cxo-repo-");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function companion(args, { cwd, env }) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: "utf8" });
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

function latestJob(repo, env) {
  const status = companionJson(["status", "--all"], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  return status.payload.latestFinished;
}

function stateDirOf(workspace, env) {
  const probe = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { resolveStateDir } from ${JSON.stringify(path.join(LIB, "state.mjs"))}; process.stdout.write(resolveStateDir(process.argv[1]));`, workspace],
    { env, encoding: "utf8" }
  );
  assert.equal(probe.status, 0, probe.stderr);
  return probe.stdout;
}

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

test("task --output saves a foreground job's final output, creating folders, written 0600", () => {
  const { env } = fixture();
  const repo = makeRepo();
  const output = path.join(shortTempDir("cxo-out-"), "nested", "deeper", "report.md");

  const result = companion(["task", "--output", output, "investigate the failing test"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(output, "utf8"), result.stdout);
  assert.match(fs.readFileSync(output, "utf8"), /Handled the requested task/);
  assert.equal(modeOf(output), 0o600);
  assert.deepEqual(
    fs.readdirSync(path.dirname(output)),
    ["report.md"],
    "no temporary file may be left beside the output"
  );

  const job = latestJob(repo, env);
  assert.equal(job.outputFile, output);
  const status = companion(["status", job.id], { cwd: repo, env });
  assert.ok(status.stdout.includes(`Output file: ${output}`), status.stdout);
  const stored = companion(["result", job.id], { cwd: repo, env });
  assert.ok(stored.stdout.includes(`Output file: ${output}`), stored.stdout);
});

test("a failed job's output file holds the error, verbatim, and its hint", () => {
  // The turn fails with an error that no earlier notification carried: the file holds that one.
  const { env } = fixture("turn-error", { FAKE_CODEX_ERRORS: JSON.stringify(["Reconnecting... 1/5"]), FAKE_CODEX_FINAL_ERROR: POLICY });
  const repo = makeRepo();
  const output = path.join(shortTempDir("cxo-out-"), "report.md");

  const result = companion(["task", "--output", output, "audit the parser"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  const saved = fs.readFileSync(output, "utf8");
  assert.ok(saved.includes(POLICY), saved);
  assert.match(saved, /Hint: Policy refusal/);
});

test("a job that fails before Codex answers still writes its error to the output file", () => {
  const { env } = fixture("thread-start-error", { FAKE_CODEX_ERRORS: JSON.stringify(["thread/start blew up"]) });
  const repo = makeRepo();
  const output = path.join(shortTempDir("cxo-out-"), "report.md");

  const result = companion(["task", "--output", output, "audit the parser"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  const saved = fs.readFileSync(output, "utf8");
  assert.match(saved, /thread\/start blew up/);
  assert.match(saved, /failed/i);
});

test("--output refuses a relative path, a folder, and a path into the plugin's state folder", () => {
  const { env, binDir } = fixture();
  const repo = makeRepo();
  const stateRoot = path.join(env.CLAUDE_PLUGIN_DATA, "state");
  fs.mkdirSync(stateRoot, { recursive: true });
  const linkToState = path.join(shortTempDir("cxo-link-"), "via");
  fs.symlinkSync(stateRoot, linkToState);

  const cases = [
    ["report.md", /absolute path/i],
    [shortTempDir("cxo-dir-"), /folder/i],
    [path.join(stateRoot, "some-workspace", "state.json"), /state folder/i],
    [path.join(linkToState, "jobs", "report.md"), /state folder/i]
  ];
  for (const [output, expected] of cases) {
    for (const mode of [[], ["--background"]]) {
      const result = companion(["task", ...mode, "--output", output, "investigate"], { cwd: repo, env });
      assert.equal(result.status, 1, `${output} should be refused`);
      assert.match(result.stderr, expected);
    }
  }
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false, "Codex must not have been started");
});

test("task --cwd runs Codex in that directory, and the job is found from anywhere by its id", () => {
  const { env, binDir } = fixture();
  const here = makeRepo();
  const there = makeRepo();

  const launched = companionJson(["task", "--background", "--cwd", there, "--write", "write the report"], { cwd: here, env });
  assert.equal(launched.status, 0, launched.stderr);
  const waited = companionJson(["status", launched.payload.jobId, "--wait", "--timeout-ms", "20000"], { cwd: here, env });
  assert.equal(waited.payload.waitOutcome, "completed", waited.stderr);

  const codexState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fs.realpathSync(codexState.threads[0].cwd), fs.realpathSync(there));
});

test("--help documents task --output and --cwd", () => {
  const help = companion(["--help"], { cwd: ROOT, env: process.env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /task \[[^\n]*--output <file>/);
  assert.match(help.stdout, /task \[[^\n]*--cwd <dir>/);
  assert.match(help.stdout, /--output <file> saves/);
  assert.match(help.stdout, /--cwd <dir> runs Codex in/);
  assert.match(help.stdout, /read other paths/i);
  assert.match(help.stdout, /failed and cancelled jobs/);
  // An explicit endpoint is an override, and says what it bypasses.
  assert.match(help.stdout, /CODEX_COMPANION_APP_SERVER_ENDPOINT[\s\S]*override[\s\S]*out-of-date login/);
});

// --- One terminal finalization per job -------------------------------------------------
//
// An independent review found that cancel never saved --output (a job cancelled while
// queued had no file; one cancelled while its runner finished kept the runner's output),
// and that a worker failing to start, or a status read finding its worker dead,
// published the failure before writing the file and dropped any write error. The tests
// below observe the output file at the instant a finished job file is published
// (tests/race-preload.mjs, observeOutput), not after the command ends, and count every
// write to it.

const PRELOAD = path.join(ROOT, "tests", "race-preload.mjs");
const children = new Set();
const cleanupPids = new Set();

test.after(() => {
  for (const child of children) {
    child.kill("SIGKILL");
  }
  for (const pid of cleanupPids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
});

async function waitFor(predicate, { timeoutMs = 30000, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

function startCompanion(args, { cwd, env }) {
  const child = spawn(process.execPath, [SCRIPT, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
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

function isGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

// Events and barrier tokens for one test, and the env that loads the preload with them.
function outputWatch(output, extra = {}) {
  const dir = shortTempDir("cxo-race-");
  const events = path.join(dir, "events.log");
  const barriers = path.join(dir, "barriers");
  fs.mkdirSync(barriers);
  fs.writeFileSync(events, "");
  const lines = () => fs.readFileSync(events, "utf8").split("\n").filter(Boolean);
  const parsed = (kind) =>
    lines()
      .map((line) => line.split(" "))
      .filter((parts) => parts[1] === kind)
      .map(([name, , ...rest]) => ({ name, value: JSON.parse(rest.join(" ")) }));
  return {
    env: (env) => ({
      ...env,
      NODE_OPTIONS: `--import=${PRELOAD}`,
      RACE_PRELOAD: JSON.stringify({ events, barriers, observeOutput: output, ...extra })
    }),
    lines,
    release: (token) => fs.writeFileSync(path.join(barriers, token), ""),
    waitForEvent: (predicate, what) => waitFor(() => lines().find(predicate) ?? null, { what: `${what} (events: ${lines().join(" | ")})` }),
    // The first time the job was published as finished, with what the output file held then.
    firstTerminal: (jobId) => parsed("terminal").find((event) => event.value.id === jobId) ?? null,
    outputWrites: () => parsed("output-write")
  };
}

function readJob(workspace, env, jobId) {
  return JSON.parse(fs.readFileSync(path.join(stateDirOf(workspace, env), "jobs", `${jobId}.json`), "utf8"));
}

// An --output path that cannot be written: its folder is a regular file.
function unwritableOutput() {
  const blocker = path.join(shortTempDir("cxo-out-"), "blocker");
  fs.writeFileSync(blocker, "a file, not a folder\n");
  return path.join(blocker, "report.md");
}

function writeQueuedRecord(workspace, env, jobId, fields) {
  const stateDir = stateDirOf(workspace, env);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  const record = {
    id: jobId,
    kind: "task",
    title: "Codex Task",
    jobClass: "task",
    workspaceRoot: workspace,
    status: "queued",
    phase: "queued",
    createdAt: new Date().toISOString(),
    logFile: path.join(stateDir, "jobs", `${jobId}.log`),
    ...fields
  };
  fs.writeFileSync(path.join(stateDir, "jobs", `${jobId}.json`), JSON.stringify(record));
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: [record] }));
  return record;
}

test("a job cancelled before its worker starts saves the cancelled outcome to --output, before the cancel is published", async () => {
  const { env } = fixture();
  const repo = makeRepo();
  const output = path.join(shortTempDir("cxo-out-"), "report.md");
  const watch = outputWatch(output, {
    jobsDir: path.join(stateDirOf(repo, env), "jobs"),
    roles: { launcher: { afterSpawnWorker: "launcher-go" }, worker: { beforeRegister: "worker-go" } }
  });

  // The launcher is held after spawning the worker; the worker before it registers.
  const launch = startCompanion(["task", "--background", "--json", "--output", output, "investigate the failing test"], { cwd: repo, env: watch.env(env) });
  const spawned = await watch.waitForEvent((line) => line.startsWith("launcher spawned-worker"), "the launcher to spawn the worker");
  const jobId = spawned.split(" ")[2];
  await watch.waitForEvent((line) => line === "worker before-register", "the worker to reach registration");

  const cancel = companionJson(["cancel", jobId], { cwd: repo, env: watch.env(env) });
  assert.equal(cancel.status, 0, cancel.stderr);

  const atCancel = watch.firstTerminal(jobId);
  assert.equal(atCancel?.value.status, "cancelled", watch.lines().join("\n"));
  assert.ok(atCancel.value.output?.includes("Cancelled by user."), `the file must exist, with the cancel, once the job reads as cancelled: ${atCancel.value.output}`);

  watch.release("launcher-go");
  watch.release("worker-go");
  assert.equal((await launch.exited).code, 0);
  await watch.waitForEvent((line) => line.startsWith("worker ") && line.includes("released worker-go"), "the worker to go on");
  await waitFor(() => fs.readFileSync(readJob(repo, env, jobId).logFile, "utf8").includes("already cancelled before it started"), { what: "the worker to refuse the job" });

  assert.equal(readJob(repo, env, jobId).status, "cancelled");
  assert.match(fs.readFileSync(output, "utf8"), /Status: cancelled/);
  assert.deepEqual(watch.outputWrites().map((write) => write.name), ["cancel"], "exactly one process writes the output file");
});

for (const outcome of ["completed", "failed"]) {
  test(`a runner that ${outcome === "completed" ? "finishes" : "fails"} while its job is being cancelled leaves the cancelled outcome in --output`, async () => {
    const { env } = fixture("gated-task", { FAKE_CODEX_FINAL_ERROR: "Turn aborted by the interrupt." });
    const gate = path.join(shortTempDir("cxo-gate-"), "gate");
    const repo = makeRepo();
    const output = path.join(shortTempDir("cxo-out-"), "report.md");
    // cancel is held once it has recorded the job as cancelled and released the state
    // lock, before it interrupts the turn or signals the runner.
    const watch = outputWatch(output, { roles: { cancel: { afterRecord: "cancel-go" } } });
    const raceEnv = watch.env({ ...env, FAKE_CODEX_GATE: gate });

    const launched = companionJson(["task", "--background", "--output", output, "investigate the failing test"], { cwd: repo, env: raceEnv });
    assert.equal(launched.status, 0, launched.stderr);
    const { jobId } = launched.payload;
    const running = await waitFor(() => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" && job.turnId && job.pid ? job : null;
    }, { what: "the turn to start" });
    cleanupPids.add(running.pid);

    const cancel = startCompanion(["cancel", jobId, "--json"], { cwd: repo, env: raceEnv });
    await watch.waitForEvent((line) => line === "cancel recorded", "cancel to record the job");

    // The turn ends now, while the cancel is recorded but its runner not yet stopped.
    fs.writeFileSync(gate, outcome === "failed" ? "fail" : "complete");
    await waitFor(() => isGone(running.pid), { what: "the runner to finish" });

    watch.release("cancel-go");
    const cancelled = await cancel.exited;
    assert.equal(cancelled.code, 0, cancelled.stderr);

    const atCancel = watch.firstTerminal(jobId);
    assert.equal(atCancel?.value.status, "cancelled", watch.lines().join("\n"));
    assert.ok(atCancel.value.output?.includes("Cancelled by user."), `the cancel's file must be in place when the cancel is published: ${atCancel.value.output}`);
    const saved = fs.readFileSync(output, "utf8");
    assert.match(saved, /Status: cancelled/);
    assert.doesNotMatch(saved, /Handled the requested task|Turn aborted by the interrupt/, "the runner must not overwrite the cancelled outcome");
    assert.equal(readJob(repo, env, jobId).status, "cancelled");
    assert.deepEqual(watch.outputWrites().map((write) => write.name), ["cancel"], "exactly one process writes the output file");
  });
}

test("a background job's output file is in place at the instant it is published as finished, written once", async () => {
  const { env } = fixture("slow-task");
  const repo = makeRepo();
  const output = path.join(shortTempDir("cxo-out-"), "report.md");
  const watch = outputWatch(output);

  const launched = companionJson(["task", "--background", "--output", output, "investigate the failing test"], { cwd: repo, env: watch.env(env) });
  assert.equal(launched.status, 0, launched.stderr);
  assert.equal(launched.payload.outputFile, output);
  assert.match(launched.payload.jobId, /^task-/);
  const waited = companionJson(["status", launched.payload.jobId, "--wait", "--timeout-ms", "20000"], { cwd: repo, env });
  assert.equal(waited.payload.waitOutcome, "completed", waited.stderr);
  assert.equal(waited.payload.job.outputFile, output);

  const atFinish = watch.firstTerminal(launched.payload.jobId);
  assert.equal(atFinish?.value.status, "completed");
  assert.match(atFinish.value.output ?? "", /Handled the requested task/);
  assert.deepEqual(watch.outputWrites().map((write) => write.name), ["worker"]);
  assert.equal(modeOf(output), 0o600);
});

test("a foreground job that fails has its error in --output at the instant it is published as failed", () => {
  const { env } = fixture("turn-error", { FAKE_CODEX_ERRORS: JSON.stringify(["Reconnecting... 1/5"]), FAKE_CODEX_FINAL_ERROR: POLICY });
  const repo = makeRepo();
  const output = path.join(shortTempDir("cxo-out-"), "report.md");
  const watch = outputWatch(output);

  const result = companion(["task", "--output", output, "audit the parser"], { cwd: repo, env: watch.env(env) });
  assert.notEqual(result.status, 0);
  const job = latestJob(repo, env);
  const atFinish = watch.firstTerminal(job.id);
  assert.equal(atFinish?.value.status, "failed");
  assert.ok(atFinish.value.output?.includes(POLICY), atFinish.value.output);
  assert.equal(watch.outputWrites().length, 1);
});

test("a worker that cannot run its job writes --output before publishing the failure, and records a write error", () => {
  const { env } = fixture();
  const repo = makeRepo();

  const output = path.join(shortTempDir("cxo-out-"), "report.md");
  const watch = outputWatch(output);
  const jobId = "task-mwzfxc11-out002";
  writeQueuedRecord(repo, env, jobId, { outputFile: output });
  const worker = companion(["task-worker", "--cwd", repo, "--job-id", jobId], { cwd: repo, env: watch.env(env) });
  assert.notEqual(worker.status, 0);
  const atFailure = watch.firstTerminal(jobId);
  assert.equal(atFailure?.value.status, "failed", watch.lines().join("\n"));
  assert.match(atFailure.value.output ?? "", /missing its task request/, "the file must exist once the job reads as failed");

  const blocked = unwritableOutput();
  const blockedId = "task-mwzfxc11-out003";
  writeQueuedRecord(repo, env, blockedId, { outputFile: blocked });
  assert.notEqual(companion(["task-worker", "--cwd", repo, "--job-id", blockedId], { cwd: repo, env }).status, 0);
  const failed = readJob(repo, env, blockedId);
  assert.equal(failed.status, "failed");
  assert.ok(failed.outputFileError, "a file that cannot be written is recorded as outputFileError");
  const entry = companionJson(["status", blockedId], { cwd: repo, env });
  assert.ok(entry.payload.job.outputFileError, "status shows the write error");
});

test("a status read that finds the worker dead writes --output before publishing the failure, and records a write error", () => {
  const { env } = fixture();
  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const pid = Number(gone.stdout);

  const workspace = shortTempDir("cxo-ws-");
  const output = path.join(shortTempDir("cxo-out-"), "report.md");
  const watch = outputWatch(output);
  const jobId = "task-mwzfxc11-dead02";
  writeQueuedRecord(workspace, env, jobId, { status: "running", phase: "running", pid, outputFile: output });
  const status = companionJson(["status", jobId], { cwd: workspace, env: watch.env(env) });
  assert.equal(status.payload.job.status, "failed", status.stderr);
  const atFailure = watch.firstTerminal(jobId);
  assert.equal(atFailure?.value.status, "failed", watch.lines().join("\n"));
  assert.match(atFailure.value.output ?? "", /Worker exited without finishing/, "the file must exist once the job reads as failed");

  const blockedWorkspace = shortTempDir("cxo-ws-");
  const blockedId = "task-mwzfxc11-dead03";
  writeQueuedRecord(blockedWorkspace, env, blockedId, { status: "running", phase: "running", pid, outputFile: unwritableOutput() });
  const blocked = companionJson(["status", blockedId], { cwd: blockedWorkspace, env });
  assert.equal(blocked.payload.job.status, "failed");
  assert.ok(blocked.payload.job.outputFileError, "the status read shows the write error");
  assert.ok(readJob(blockedWorkspace, env, blockedId).outputFileError, "the job file records the write error");
});
