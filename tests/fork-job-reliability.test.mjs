// Job-tracking reliability fixes in this fork.
//
// Evidence from real use: background jobs stuck in "queued" because the worker started
// before its job file existed; a finished job reported as "running" for hours because
// another worker's unlocked read-modify-write of state.json put back an older entry;
// polling loops written by hand because `status --wait` was undocumented and could not
// see a dead worker; and "No job found" from another checkout of the same work.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = path.join(ROOT, "plugins", "codex", "scripts", "lib");
const STATE = JSON.stringify(path.join(LIB, "state.mjs"));
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const PRELOAD = path.join(ROOT, "tests", "race-preload.mjs");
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

// Runs an ES module snippet in a child process with this test's (isolated) environment.
function probe(source, args = []) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, ...args], {
    env: process.env,
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function startProbe(source, args = []) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, ...args], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => child.on("close", (code) => resolve({ code, stderr })));
  return { child, exited };
}

async function waitFor(predicate, { timeoutMs = 10000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

function spawnSleeper() {
  // Started through a shell that exits at once, so launchd/init reaps the sleeper when
  // it dies; a direct child would linger as a zombie, and kill(pid, 0) succeeds on one.
  const result = spawnSync("/bin/sh", ["-c", `"${process.execPath}" -e "setInterval(() => {}, 1000)" >/dev/null 2>&1 & echo $!`], {
    encoding: "utf8"
  });
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `could not start a sleeper: ${result.stderr}`);
  sleepers.add(pid);
  return pid;
}

function companion(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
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

function stateDirOf(workspace) {
  return probe(`import { resolveStateDir } from ${STATE}; console.log(resolveStateDir(process.argv[1]));`, [workspace]).trim();
}

// Writes jobs/<id>.json and state.json for a workspace the way the companion lays them out.
function writeJobs(workspace, { stateJobs, jobFiles = {}, logs = {} }) {
  const stateDir = stateDirOf(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  for (const [id, record] of Object.entries(jobFiles)) {
    fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify(record, null, 2));
  }
  for (const [id, text] of Object.entries(logs)) {
    fs.writeFileSync(path.join(jobsDir, `${id}.log`), text);
  }
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: stateJobs }, null, 2));
  return { stateDir, jobsDir };
}

function readJobFile(workspace, id) {
  return JSON.parse(fs.readFileSync(path.join(stateDirOf(workspace), "jobs", `${id}.json`), "utf8"));
}

function startTimeOf(pid) {
  return probe(
    `import { readProcessStartTime } from ${JSON.stringify(path.join(LIB, "process.mjs"))};
     console.log(JSON.stringify(readProcessStartTime(Number(process.argv[1]))));`,
    [String(pid)]
  ).trim();
}

function makeRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function fakeCodexEnv(behavior = "review-ok", extraPathDirs = []) {
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = buildEnv(binDir);
  if (extraPathDirs.length) {
    env.PATH = `${extraPathDirs.join(":")}:${env.PATH}`;
  }
  return { env, binDir };
}

async function deadPid() {
  const pid = spawnSleeper();
  process.kill(pid, "SIGKILL");
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });
  return pid;
}

function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60000).toISOString();
}

// A job as the state.json entry and the job file both record it.
function trackedJob(workspace, id, fields) {
  const logFile = path.join(stateDirOf(workspace), "jobs", `${id}.log`);
  return {
    id,
    kind: "task",
    kindLabel: "rescue",
    title: "Codex Task",
    jobClass: "task",
    summary: "Investigate the failing test",
    logFile,
    createdAt: minutesAgo(10),
    updatedAt: minutesAgo(9),
    ...fields
  };
}

function writeTrackedJobs(workspace, jobs) {
  writeJobs(workspace, {
    stateJobs: jobs,
    jobFiles: Object.fromEntries(jobs.map((job) => [job.id, job])),
    logs: Object.fromEntries(jobs.map((job) => [job.id, "[2026-11-21T10:00:00.000Z] Starting Codex Task.\n"]))
  });
}

function readState(workspace) {
  const stateFile = probe(`import { resolveStateFile } from ${STATE}; console.log(resolveStateFile(process.argv[1]));`, [workspace]).trim();
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}

function seedState(workspace, jobs) {
  probe(
    `import { saveState } from ${STATE};
     saveState(process.argv[1], { version: 1, config: {}, jobs: JSON.parse(process.argv[2]) });`,
    [workspace, JSON.stringify(jobs)]
  );
}

test("a state update from another process waits for one in progress instead of being lost", async () => {
  const workspace = makeTempDir();
  const markers = makeTempDir();
  const inside = path.join(markers, "a-inside");
  const bTried = path.join(markers, "b-tried");
  const bDone = path.join(markers, "b-done");
  seedState(workspace, [
    { id: "task-a", status: "running", updatedAt: "2026-11-21T10:00:00.000Z" },
    { id: "task-b", status: "running", updatedAt: "2026-11-21T10:00:00.000Z" }
  ]);

  // A starts a read-modify-write and holds it until B has run into A's lock (B reports
  // the failed attempt) or, with no lock to run into, has finished its own update. The
  // two updates therefore really overlap: without serialization B finishes inside A's
  // read-modify-write, and A then writes back the state it read before B's update.
  const a = startProbe(
    `import fs from "node:fs";
     import { updateState } from ${STATE};
     const [workspace, inside, bTried, bDone] = process.argv.slice(1);
     updateState(workspace, (state) => {
       fs.writeFileSync(inside, "");
       const deadline = Date.now() + 60000;
       while (!fs.existsSync(bTried) && !fs.existsSync(bDone)) {
         if (Date.now() > deadline) throw new Error("B never ran");
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
       }
       state.jobs.find((job) => job.id === "task-a").status = "completed";
     });`,
    [workspace, inside, bTried, bDone]
  );
  await waitFor(() => fs.existsSync(inside));

  probe(
    `import fs from "node:fs";
     import { resolveStateLockFile, upsertJob } from ${STATE};
     const [workspace, bTried, bDone] = process.argv.slice(1);
     const lockFile = resolveStateLockFile(workspace);
     const realLink = fs.linkSync;
     fs.linkSync = function (from, to) {
       try {
         return realLink.call(this, from, to);
       } catch (error) {
         if (to === lockFile && error?.code === "EEXIST") fs.writeFileSync(bTried, "");
         throw error;
       }
     };
     upsertJob(workspace, { id: "task-b", status: "completed" });
     fs.writeFileSync(bDone, "");`,
    [workspace, bTried, bDone]
  );
  const { code, stderr } = await a.exited;
  assert.equal(code, 0, stderr);
  assert.ok(fs.existsSync(bTried), "B must have met A's lock: the updates did not overlap");

  const jobs = Object.fromEntries(readState(workspace).jobs.map((job) => [job.id, job.status]));
  assert.deepEqual(jobs, { "task-a": "completed", "task-b": "completed" });
});

test("a state lock held by a live process is waited for, with a bounded wait", () => {
  const workspace = makeTempDir();
  const sleeper = spawnSleeper();
  const output = probe(
    `import fs from "node:fs";
     import { ensureStateDir, resolveStateLockFile, withStateLock } from ${STATE};
     import { readProcessStartTime } from ${JSON.stringify(path.join(LIB, "process.mjs"))};
     const workspace = process.argv[1];
     const pid = Number(process.argv[2]);
     ensureStateDir(workspace);
     fs.writeFileSync(resolveStateLockFile(workspace), JSON.stringify({ pid, pidStartedAt: readProcessStartTime(pid) }));
     const started = Date.now();
     let ran = false;
     let message = "";
     try {
       withStateLock(workspace, () => { ran = true; }, { timeoutMs: 400 });
     } catch (error) {
       message = error.message;
     }
     console.log(JSON.stringify({ ran, message, waitedMs: Date.now() - started }));`,
    [workspace, String(sleeper)]
  );
  const { ran, message, waitedMs } = JSON.parse(output);
  assert.equal(ran, false, "the critical section must not run while another live process holds the lock");
  assert.match(message, /state lock/i);
  assert.ok(waitedMs >= 350 && waitedMs < 5000, `waited ${waitedMs} ms`);
});

test("a state lock left by a process that is gone, or whose pid was reused, is recovered", () => {
  const workspace = makeTempDir();
  const sleeper = spawnSleeper();
  for (const holder of [
    // A pid that is alive but belongs to a process started at another time.
    { pid: sleeper, pidStartedAt: "Thu Jan  1 00:00:00 1970" },
    // A pid that no longer exists.
    { pid: 2 ** 22 + 12345, pidStartedAt: "Thu Jan  1 00:00:00 1970" }
  ]) {
    const output = probe(
      `import fs from "node:fs";
       import { ensureStateDir, resolveStateLockFile, upsertJob, listJobs } from ${STATE};
       const workspace = process.argv[1];
       ensureStateDir(workspace);
       fs.writeFileSync(resolveStateLockFile(workspace), process.argv[2]);
       const started = Date.now();
       upsertJob(workspace, { id: "task-x", status: "running" });
       console.log(JSON.stringify({
         waitedMs: Date.now() - started,
         found: listJobs(workspace).some((job) => job.id === "task-x"),
         lockLeft: fs.existsSync(resolveStateLockFile(workspace))
       }));`,
      [workspace, JSON.stringify(holder)]
    );
    const { waitedMs, found, lockLeft } = JSON.parse(output);
    assert.equal(found, true);
    assert.equal(lockLeft, false, "the lock must be released after the update");
    assert.ok(waitedMs < 3000, `a stale lock took ${waitedMs} ms to recover`);
  }
});

test("a finished job file wins over a stale running entry in state.json, and the entry is repaired", () => {
  const workspace = makeTempDir();
  const sleeper = spawnSleeper();
  const id = "task-mwzfxc11-a1b2c3";
  writeJobs(workspace, {
    stateJobs: [
      {
        id,
        status: "running",
        phase: "finalizing",
        title: "Codex Task",
        jobClass: "task",
        summary: "Investigate the flaky test",
        // A live process: only the job file can say this job is done.
        pid: sleeper,
        pidStartedAt: JSON.parse(startTimeOf(sleeper)),
        createdAt: "2026-11-21T10:00:00.000Z",
        startedAt: "2026-11-21T10:00:01.000Z",
        updatedAt: "2026-11-21T10:05:00.000Z"
      }
    ],
    jobFiles: {
      [id]: {
        id,
        status: "completed",
        phase: "done",
        title: "Codex Task",
        jobClass: "task",
        pid: null,
        threadId: "thr_done",
        completedAt: "2026-11-21T10:06:00.000Z",
        result: { rawOutput: "Fixed the flaky test." },
        rendered: "Fixed the flaky test.\n"
      }
    }
  });

  const single = companionJson(["status", id], { cwd: workspace });
  assert.equal(single.status, 0, single.stderr);
  assert.equal(single.payload.job.status, "completed");
  assert.equal(single.payload.job.phase, "done");

  const listing = companionJson(["status"], { cwd: workspace });
  assert.equal(listing.status, 0, listing.stderr);
  assert.deepEqual(listing.payload.running, []);
  assert.equal(listing.payload.latestFinished?.id, id);

  const result = companion(["result", id], { cwd: workspace });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Fixed the flaky test\./);

  const repaired = readState(workspace).jobs.find((job) => job.id === id);
  assert.equal(repaired.status, "completed");
  assert.equal(repaired.pid, null);
  assert.equal(repaired.completedAt, "2026-11-21T10:06:00.000Z");
});

test("a background worker never starts before its job file exists, and the launcher's late pid write does not undo its result", () => {
  const repo = makeRepo();
  const jobsDir = path.join(stateDirOf(repo), "jobs");
  const control = makeTempDir();
  const events = path.join(control, "events.log");
  fs.writeFileSync(events, "");
  const { env } = fakeCodexEnv("review-ok");
  // The launcher reports, at the moment it spawns the worker, whether the job file is
  // there, and is then held until the job file says completed: its pid write lands
  // after the worker's result.
  const raceEnv = {
    ...env,
    NODE_OPTIONS: `--import=${PRELOAD}`,
    RACE_PRELOAD: JSON.stringify({ events, barriers: control, jobsDir, roles: { launcher: { afterSpawnWorker: "until-completed" } } })
  };

  const launched = companionJson(["task", "--background", "investigate the failing test"], { cwd: repo, env: raceEnv });
  assert.equal(launched.status, 0, launched.stderr);
  const jobId = launched.payload.jobId;
  const log = fs.readFileSync(events, "utf8");
  assert.match(log, new RegExp(`launcher spawn-worker ${jobId} job-file-exists=true`), `the worker was spawned before its job file existed: ${log}`);
  assert.match(log, /launcher saw-completed/);

  // The launcher has exited, after its late pid write. The job must be finished, not
  // stuck in "queued" with a worker that found no job file.
  const status = companionJson(["status", jobId], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.payload.job.status, "completed");
  assert.equal(readJobFile(repo, jobId).status, "completed");
  assert.equal(readState(repo).jobs.find((job) => job.id === jobId).status, "completed");
});

function queuedJobRecord(repo, id, extra = {}) {
  const logFile = path.join(stateDirOf(repo), "jobs", `${id}.log`);
  return {
    id,
    kind: "task",
    kindLabel: "rescue",
    title: "Codex Task",
    workspaceRoot: repo,
    jobClass: "task",
    summary: "Investigate the failing test",
    write: false,
    createdAt: new Date().toISOString(),
    status: "queued",
    phase: "queued",
    logFile,
    request: { cwd: repo, model: null, effort: null, prompt: "investigate the failing test", write: false, resumeLast: false, jobId: id },
    ...extra
  };
}

function writeQueuedJob(repo, record) {
  const { request, ...entry } = record;
  writeJobs(repo, { stateJobs: [entry], jobFiles: { [record.id]: record }, logs: { [record.id]: "" } });
}

function runWorker(repo, jobId, env) {
  return companion(["task-worker", "--cwd", repo, "--job-id", jobId], { cwd: repo, env });
}

test("a background worker waits briefly for a job file that is not there yet", async () => {
  const repo = makeRepo();
  const { env } = fakeCodexEnv();
  const jobId = "task-mwzfxc11-late01";
  const control = makeTempDir();
  const events = path.join(control, "events.log");
  fs.writeFileSync(events, "");
  // The worker reports its first read of a job file that is missing; the file is
  // written only after that, so the job can only run if the worker read it again.
  const worker = spawn(process.execPath, [SCRIPT, "task-worker", "--cwd", repo, "--job-id", jobId], {
    cwd: repo,
    env: {
      ...process.env,
      ...env,
      NODE_OPTIONS: `--import=${PRELOAD}`,
      RACE_PRELOAD: JSON.stringify({ events, barriers: control, roles: { worker: { onMissingJobFile: true } } })
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  worker.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => worker.on("close", resolve));

  await waitFor(() => fs.readFileSync(events, "utf8").includes(`worker job-file-missing ${jobId}.json`));
  writeQueuedJob(repo, queuedJobRecord(repo, jobId));
  assert.equal(await exited, 0, stderr);
  assert.equal(readJobFile(repo, jobId).status, "completed");
});

test("a background worker that cannot start records the failure in the job file, state.json and the log", () => {
  const repo = makeRepo();
  const { env } = fakeCodexEnv();
  const jobId = "task-mwzfxc11-noreq1";
  const record = queuedJobRecord(repo, jobId);
  delete record.request;
  writeQueuedJob(repo, record);

  const worker = runWorker(repo, jobId, env);
  assert.notEqual(worker.status, 0);

  const stored = readJobFile(repo, jobId);
  assert.equal(stored.status, "failed");
  assert.match(stored.errorMessage, /missing its task request/);
  const entry = readState(repo).jobs.find((job) => job.id === jobId);
  assert.equal(entry.status, "failed");
  assert.match(entry.errorMessage, /missing its task request/);
  assert.match(fs.readFileSync(record.logFile, "utf8"), /missing its task request/);
});

test("a background worker whose job file never appears records the failure", () => {
  const repo = makeRepo();
  const { env } = fakeCodexEnv();
  const jobId = "task-mwzfxc11-gone01";
  const worker = runWorker(repo, jobId, env);
  assert.notEqual(worker.status, 0);

  const stored = readJobFile(repo, jobId);
  assert.equal(stored.status, "failed");
  assert.match(stored.errorMessage, /No stored job found/);
  assert.equal(readState(repo).jobs.find((job) => job.id === jobId)?.status, "failed");
  assert.match(fs.readFileSync(path.join(stateDirOf(repo), "jobs", `${jobId}.log`), "utf8"), /No stored job found/);
});

test("a background worker does not run a job that was cancelled before it started", () => {
  const repo = makeRepo();
  const { env, binDir } = fakeCodexEnv();
  const jobId = "task-mwzfxc11-cncl01";
  writeQueuedJob(repo, queuedJobRecord(repo, jobId, { status: "cancelled", phase: "cancelled", errorMessage: "Cancelled by user." }));

  const worker = runWorker(repo, jobId, env);
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(readJobFile(repo, jobId).status, "cancelled");
  assert.equal(readState(repo).jobs.find((job) => job.id === jobId).status, "cancelled");
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false, "Codex must not have been started");
});

test("status marks a running job failed when its worker is gone or its pid now names another process", async () => {
  const workspace = makeTempDir();
  const sleeper = spawnSleeper();
  const jobs = [
    trackedJob(workspace, "task-mwzfxc11-dead01", { status: "running", phase: "running", pid: await deadPid(), pidStartedAt: "Thu Jan  1 00:00:00 1970", startedAt: minutesAgo(9) }),
    trackedJob(workspace, "task-mwzfxc11-reuse1", { status: "running", phase: "running", pid: sleeper, pidStartedAt: "Thu Jan  1 00:00:00 1970", startedAt: minutesAgo(9) })
  ];
  writeTrackedJobs(workspace, jobs);

  for (const job of jobs) {
    const status = companionJson(["status", job.id], { cwd: workspace });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.payload.job.status, "failed", job.id);
    assert.match(status.payload.job.errorMessage, /worker exited without finishing/i);

    const entry = readState(workspace).jobs.find((candidate) => candidate.id === job.id);
    assert.equal(entry.status, "failed");
    assert.equal(entry.pid, null);
    assert.match(entry.errorMessage, /worker exited without finishing/i);
    assert.equal(readJobFile(workspace, job.id).status, "failed");
    assert.match(fs.readFileSync(job.logFile, "utf8"), /worker exited without finishing/i);
  }
});

test("status leaves a job alone while its worker is alive", () => {
  const workspace = makeTempDir();
  const sleeper = spawnSleeper();
  const job = trackedJob(workspace, "task-mwzfxc11-alive1", {
    status: "running",
    phase: "running",
    pid: sleeper,
    pidStartedAt: JSON.parse(startTimeOf(sleeper)),
    startedAt: minutesAgo(9)
  });
  writeTrackedJobs(workspace, [job]);
  const stateFile = path.join(stateDirOf(workspace), "state.json");
  const before = fs.readFileSync(stateFile, "utf8");

  const status = companionJson(["status", job.id], { cwd: workspace });
  assert.equal(status.payload.job.status, "running");
  const listing = companionJson(["status"], { cwd: workspace });
  assert.deepEqual(listing.payload.running.map((candidate) => candidate.id), [job.id]);
  assert.equal(fs.readFileSync(stateFile, "utf8"), before, "state.json must not be rewritten");
});

test("status marks a queued job failed when no worker started it within the grace period", async () => {
  const workspace = makeTempDir();
  const jobs = [
    trackedJob(workspace, "task-mwzfxc11-stale1", { status: "queued", phase: "queued", createdAt: minutesAgo(2), updatedAt: minutesAgo(2) }),
    trackedJob(workspace, "task-mwzfxc11-fresh1", { status: "queued", phase: "queued", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
    trackedJob(workspace, "task-mwzfxc11-qdead1", { status: "queued", phase: "queued", pid: await deadPid(), pidStartedAt: "Thu Jan  1 00:00:00 1970", createdAt: new Date().toISOString() })
  ];
  writeTrackedJobs(workspace, jobs);

  const listing = companionJson(["status", "--all"], { cwd: workspace });
  assert.equal(listing.status, 0, listing.stderr);
  const statuses = Object.fromEntries(readState(workspace).jobs.map((job) => [job.id, job.status]));
  assert.deepEqual(statuses, {
    "task-mwzfxc11-stale1": "failed",
    "task-mwzfxc11-fresh1": "queued",
    "task-mwzfxc11-qdead1": "failed"
  });
  for (const id of ["task-mwzfxc11-stale1", "task-mwzfxc11-qdead1"]) {
    assert.match(readState(workspace).jobs.find((job) => job.id === id).errorMessage, /background worker never started/i);
    assert.equal(readJobFile(workspace, id).status, "failed");
  }

  // The grace period can be shortened.
  const shortened = companionJson(["status", "task-mwzfxc11-fresh1"], {
    cwd: workspace,
    env: { CODEX_COMPANION_QUEUED_GRACE_MS: "0" }
  });
  assert.equal(shortened.payload.job.status, "failed");
});

test("result returns a job whose worker died instead of calling it still running", async () => {
  const workspace = makeTempDir();
  const job = trackedJob(workspace, "task-mwzfxc11-dead02", {
    status: "running",
    phase: "running",
    pid: await deadPid(),
    pidStartedAt: "Thu Jan  1 00:00:00 1970",
    startedAt: minutesAgo(9)
  });
  writeTrackedJobs(workspace, [job]);

  const result = companion(["result", job.id], { cwd: workspace });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Status: failed/);
  assert.match(result.stdout, /worker exited without finishing/i);
});

test("a foreground job whose companion process was killed is marked failed", async () => {
  const repo = makeRepo();
  const { env } = fakeCodexEnv("interruptible-slow-task");
  env.CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS = "1000";
  const foreground = spawn(process.execPath, [SCRIPT, "task", "investigate the failing test"], {
    cwd: repo,
    env: { ...process.env, ...env },
    stdio: "ignore"
  });
  const exited = new Promise((resolve) => foreground.on("close", resolve));
  const running = await waitFor(() => {
    try {
      return readState(repo).jobs.find((job) => job.status === "running" && job.pid === foreground.pid) ?? null;
    } catch {
      return null;
    }
  });
  foreground.kill("SIGKILL");
  await exited;

  const status = companionJson(["status", running.id], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.payload.job.status, "failed");
  assert.match(status.payload.job.errorMessage, /worker exited without finishing/i);
});

test("status --wait returns at once, with exit code 1, for a job whose worker is gone", async () => {
  const workspace = makeTempDir();
  const job = trackedJob(workspace, "task-mwzfxc11-wdead1", {
    status: "running",
    phase: "running",
    pid: await deadPid(),
    pidStartedAt: "Thu Jan  1 00:00:00 1970",
    startedAt: minutesAgo(9)
  });
  writeTrackedJobs(workspace, [job]);

  const started = Date.now();
  const waited = companionJson(["status", job.id, "--wait", "--timeout-ms", "4000"], { cwd: workspace });
  assert.ok(Date.now() - started < 3500, "the wait must end as soon as the job is known to have failed");
  assert.equal(waited.status, 1, waited.stderr);
  assert.equal(waited.payload.waitOutcome, "failed");
  assert.equal(waited.payload.job.status, "failed");
});

test("status --wait reports a job whose log has not grown for --stall-ms as stalled, without changing it", () => {
  const workspace = makeTempDir();
  const sleeper = spawnSleeper();
  const job = trackedJob(workspace, "task-mwzfxc11-stall1", {
    status: "running",
    phase: "verifying",
    pid: sleeper,
    pidStartedAt: JSON.parse(startTimeOf(sleeper)),
    startedAt: minutesAgo(30)
  });
  writeTrackedJobs(workspace, [job]);
  const longAgo = new Date(Date.now() - 20 * 60000);
  fs.utimesSync(job.logFile, longAgo, longAgo);
  const stateFile = path.join(stateDirOf(workspace), "state.json");
  const jobFile = path.join(stateDirOf(workspace), "jobs", `${job.id}.json`);
  const before = fs.readFileSync(stateFile, "utf8");
  const jobFileBefore = fs.readFileSync(jobFile);

  const waited = companionJson(["status", job.id, "--wait", "--stall-ms", "1000", "--timeout-ms", "4000"], { cwd: workspace });
  assert.equal(waited.status, 3, waited.stderr);
  assert.equal(waited.payload.waitOutcome, "stalled");
  assert.equal(waited.payload.job.status, "running");
  assert.equal(fs.readFileSync(stateFile, "utf8"), before, "a stalled job must not be changed");
  assert.ok(fs.readFileSync(jobFile).equals(jobFileBefore), "a stalled job's file must not be changed");

  const text = companion(["status", job.id, "--wait", "--stall-ms", "1000", "--timeout-ms", "4000"], { cwd: workspace });
  assert.equal(text.status, 3);
  assert.match(text.stdout, /stalled/i);
});

test("status --wait reports a timeout with exit code 2 while a live job has a fresh log", () => {
  const workspace = makeTempDir();
  const sleeper = spawnSleeper();
  const job = trackedJob(workspace, "task-mwzfxc11-tmout1", {
    status: "running",
    phase: "running",
    pid: sleeper,
    pidStartedAt: JSON.parse(startTimeOf(sleeper)),
    startedAt: minutesAgo(1)
  });
  writeTrackedJobs(workspace, [job]);

  const waited = companionJson(["status", job.id, "--wait", "--timeout-ms", "300", "--poll-interval-ms", "100"], { cwd: workspace });
  assert.equal(waited.status, 2, waited.stderr);
  assert.equal(waited.payload.waitOutcome, "timeout");
  assert.equal(waited.payload.waitTimedOut, true);
  assert.equal(waited.payload.job.status, "running");
});

test("status --wait exits 0 for a completed job and 1 for a cancelled one", () => {
  const workspace = makeTempDir();
  writeTrackedJobs(workspace, [
    trackedJob(workspace, "task-mwzfxc11-done01", { status: "completed", phase: "done", completedAt: minutesAgo(1) }),
    trackedJob(workspace, "task-mwzfxc11-cncl02", { status: "cancelled", phase: "cancelled", completedAt: minutesAgo(1) })
  ]);

  const completed = companionJson(["status", "task-mwzfxc11-done01", "--wait"], { cwd: workspace });
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(completed.payload.waitOutcome, "completed");
  const cancelled = companionJson(["status", "task-mwzfxc11-cncl02", "--wait"], { cwd: workspace });
  assert.equal(cancelled.status, 1, cancelled.stderr);
  assert.equal(cancelled.payload.waitOutcome, "cancelled");
});

test("--help documents waiting on a job and --cwd", () => {
  const help = companion(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  for (const flag of ["--wait", "--timeout-ms", "--poll-interval-ms", "--stall-ms", "--cwd", "waitOutcome"]) {
    assert.ok(help.stdout.includes(flag), `--help should mention ${flag}`);
  }
  assert.match(help.stdout, /status <job-id> --wait/);
  assert.match(help.stdout, /result \[job-id\] .*--cwd/);
  assert.match(help.stdout, /--timeout-ms 0\s+checks once without waiting/);
  assert.match(help.stdout, /cancel records the job as cancelled first/);
  assert.match(help.stdout, /exits 0 once the cancel is recorded/);
  assert.match(help.stdout, /more than one other workspace has that id/);
});

test("status, result and cancel find a job by its full id in another workspace", () => {
  const here = makeTempDir();
  const there = makeTempDir();
  const sleeper = spawnSleeper();
  const doneId = "task-mwzfxc11-other1";
  const liveId = "review-mwzfxc11-other2";
  writeTrackedJobs(here, [trackedJob(here, "task-mwzfxc11-local1", { status: "completed", phase: "done", workspaceRoot: here })]);
  writeJobs(there, {
    stateJobs: [
      trackedJob(there, doneId, { status: "completed", phase: "done", workspaceRoot: there, threadId: "thr_other" }),
      trackedJob(there, liveId, {
        status: "running",
        phase: "reviewing",
        jobClass: "review",
        workspaceRoot: there,
        pid: sleeper,
        pidStartedAt: JSON.parse(startTimeOf(sleeper))
      })
    ],
    jobFiles: {
      [doneId]: { id: doneId, status: "completed", workspaceRoot: there, result: { rawOutput: "Answer from the other checkout." }, rendered: "Answer from the other checkout.\n" },
      [liveId]: { id: liveId, status: "running", workspaceRoot: there }
    }
  });

  const status = companionJson(["status", doneId], { cwd: here });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.payload.job.id, doneId);
  assert.equal(status.payload.job.status, "completed");
  assert.match(status.stderr, new RegExp(`another workspace: ${there.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  const waited = companionJson(["status", doneId, "--wait"], { cwd: here });
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(waited.payload.waitOutcome, "completed");

  const result = companion(["result", doneId], { cwd: here });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Answer from the other checkout\./);

  const cancel = companionJson(["cancel", liveId], { cwd: here });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(cancel.payload.status, "cancelled");
  assert.equal(readState(there).jobs.find((job) => job.id === liveId).status, "cancelled");
  assert.equal(readJobFile(there, liveId).status, "cancelled");

  // Without a job id, status still shows only this workspace.
  const listing = companionJson(["status", "--all"], { cwd: here });
  assert.deepEqual(
    [listing.payload.latestFinished, ...listing.payload.recent, ...listing.payload.running].filter(Boolean).map((job) => job.id),
    ["task-mwzfxc11-local1"]
  );
  assert.deepEqual(readState(here).jobs.map((job) => job.id), ["task-mwzfxc11-local1"]);
});

test("a full job id that exists in no workspace is reported as such", () => {
  const here = makeTempDir();
  writeTrackedJobs(here, [trackedJob(here, "task-mwzfxc11-local2", { status: "completed", phase: "done", workspaceRoot: here })]);
  const missing = "task-mwzfxc11-nowhre";
  for (const command of ["status", "result", "cancel"]) {
    const outcome = companion([command, missing], { cwd: here });
    assert.equal(outcome.status, 1, `${command}: ${outcome.stderr}`);
    assert.match(outcome.stderr, new RegExp(`No job ${missing} in any Codex workspace`), command);
  }
  // A partial reference keeps the existing message.
  const partial = companion(["status", "task-nope"], { cwd: here });
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /No job found for "task-nope"/);
});

test("a job whose workspace was removed is still found by its full id", () => {
  const here = makeTempDir();
  const stateRoot = probe(`import { resolveStateRoot } from ${STATE}; console.log(resolveStateRoot());`).trim();
  const id = "task-mwzfxc11-moved1";
  const removedWorkspace = path.join(makeTempDir(), "removed-worktree");
  const stateDir = path.join(stateRoot, "removed-worktree-0123456789abcdef");
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  const job = { id, status: "completed", phase: "done", title: "Codex Task", jobClass: "task", workspaceRoot: removedWorkspace, updatedAt: minutesAgo(1) };
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: [job] }));
  fs.writeFileSync(path.join(stateDir, "jobs", `${id}.json`), JSON.stringify({ ...job, rendered: "Done before the worktree went away.\n" }));

  const result = companion(["result", id], { cwd: here });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Done before the worktree went away\./);
  assert.equal(fs.existsSync(removedWorkspace), false);
});
