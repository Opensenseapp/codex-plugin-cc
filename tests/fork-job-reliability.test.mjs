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

import { makeTempDir } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = path.join(ROOT, "plugins", "codex", "scripts", "lib");
const STATE = JSON.stringify(path.join(LIB, "state.mjs"));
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
  const bDone = path.join(markers, "b-done");
  seedState(workspace, [
    { id: "task-a", status: "running", updatedAt: "2026-11-21T10:00:00.000Z" },
    { id: "task-b", status: "running", updatedAt: "2026-11-21T10:00:00.000Z" }
  ]);

  // A starts a read-modify-write and pauses inside it until B has finished its own
  // update, or two seconds pass. Without serialization B finishes at once, and A then
  // writes back the state it read before B's update.
  const a = startProbe(
    `import fs from "node:fs";
     import { updateState } from ${STATE};
     const [workspace, inside, bDone] = process.argv.slice(1);
     updateState(workspace, (state) => {
       fs.writeFileSync(inside, "");
       const deadline = Date.now() + 2000;
       while (!fs.existsSync(bDone) && Date.now() < deadline) {
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
       }
       state.jobs.find((job) => job.id === "task-a").status = "completed";
     });`,
    [workspace, inside, bDone]
  );
  await waitFor(() => fs.existsSync(inside));

  probe(
    `import fs from "node:fs";
     import { upsertJob } from ${STATE};
     upsertJob(process.argv[1], { id: "task-b", status: "completed" });
     fs.writeFileSync(process.argv[2], "");`,
    [workspace, bDone]
  );
  const { code, stderr } = await a.exited;
  assert.equal(code, 0, stderr);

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
