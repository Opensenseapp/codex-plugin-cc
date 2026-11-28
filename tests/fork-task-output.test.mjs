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
import { spawnSync } from "node:child_process";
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

test("a background job's output file exists by the time status --wait reports it finished", () => {
  const { env } = fixture("slow-task");
  const repo = makeRepo();
  const output = path.join(shortTempDir("cxo-out-"), "report.md");

  const launched = companionJson(["task", "--background", "--output", output, "investigate the failing test"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  assert.equal(launched.payload.outputFile, output);
  assert.match(launched.payload.jobId, /^task-/);

  const waited = companionJson(["status", launched.payload.jobId, "--wait", "--timeout-ms", "20000"], { cwd: repo, env });
  assert.equal(waited.payload.waitOutcome, "completed", waited.stderr);
  assert.equal(waited.payload.job.outputFile, output);
  assert.match(fs.readFileSync(output, "utf8"), /Handled the requested task/);
  assert.equal(modeOf(output), 0o600);
});

test("a failed job's output file holds the error, verbatim, and its hint", () => {
  const { env } = fixture("turn-error", { FAKE_CODEX_ERRORS: JSON.stringify([POLICY]) });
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

test("a background worker that cannot run its job writes the failure to the output file", () => {
  const { env } = fixture();
  const repo = makeRepo();
  const output = path.join(shortTempDir("cxo-out-"), "report.md");
  const jobId = "task-mwzfxc11-out001";
  const stateDir = stateDirOf(repo, env);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  const record = {
    id: jobId,
    kind: "task",
    title: "Codex Task",
    jobClass: "task",
    workspaceRoot: repo,
    status: "queued",
    phase: "queued",
    createdAt: new Date().toISOString(),
    logFile: path.join(stateDir, "jobs", `${jobId}.log`),
    outputFile: output
  };
  fs.writeFileSync(path.join(stateDir, "jobs", `${jobId}.json`), JSON.stringify(record));
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: [record] }));

  const worker = companion(["task-worker", "--cwd", repo, "--job-id", jobId], { cwd: repo, env });
  assert.notEqual(worker.status, 0);
  assert.match(fs.readFileSync(output, "utf8"), /missing its task request/);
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
});

test("a job whose worker died gets its failure written to the output file when status finds it", async () => {
  const { env } = fixture();
  const workspace = shortTempDir("cxo-ws-");
  const output = path.join(shortTempDir("cxo-out-"), "report.md");
  // A pid that is certainly gone: a child that has already exited and been reaped.
  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const pid = Number(gone.stdout);
  const jobId = "task-mwzfxc11-dead01";
  const stateDir = stateDirOf(workspace, env);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  const record = {
    id: jobId,
    kind: "task",
    title: "Codex Task",
    jobClass: "task",
    workspaceRoot: workspace,
    status: "running",
    phase: "running",
    pid,
    createdAt: new Date().toISOString(),
    logFile: path.join(stateDir, "jobs", `${jobId}.log`),
    outputFile: output
  };
  fs.writeFileSync(path.join(stateDir, "jobs", `${jobId}.json`), JSON.stringify(record));
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: [record] }));

  const status = companionJson(["status", jobId], { cwd: workspace, env });
  assert.equal(status.payload.job.status, "failed", status.stderr);
  assert.match(fs.readFileSync(output, "utf8"), /Worker exited without finishing/);
});
