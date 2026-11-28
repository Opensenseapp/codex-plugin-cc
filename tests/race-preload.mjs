// Test-only preload, loaded with `node --import` (directly, or through NODE_OPTIONS so a
// background worker inherits it). It turns chosen operations of a companion process into
// barriers, so a test can force one interleaving of several processes instead of hoping
// a timing window produces it. Nothing in the plugin knows about it.
//
// RACE_PRELOAD is JSON: { events, barriers, roles: { <role>: { <hook>: <token> } } }.
// The role is taken from the command line: "worker" for task-worker, "launcher" for
// `task --background`, "cancel" for cancel. A process with no matching role is untouched.
// Each hook writes "<role> <event>" lines to the events file, and a hook given a token
// blocks until the file <barriers>/<token> exists.
//
// Hooks:
//   afterSignal       cancel: after a signal (not 0) is delivered to a pid, block.
//   afterSpawnWorker  launcher: after spawning the worker, block. "until-completed" blocks
//                     until the job file says completed instead.
//   beforeRegister    worker: before its first attempt to take the state lock, block.
//   onMissingJobFile  worker: report the first read of a job file that is not there.
//   afterRecord       cancel: once it has written the job file as cancelled, block right
//                     after it next releases the state lock (before it interrupts or
//                     signals anything).
//
// observeOutput (top level, for every process given the preload, whatever its role): an
// --output path. Each rename onto it reports "<name> output-write <first line>". Each
// rename that publishes a job file with a finished status reports "<name> terminal
// <json>", where the JSON holds the job's id, status and outputFileError and what the
// output file held at that instant (null when it did not exist). <name> is the role, or
// the command's first argument.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const config = JSON.parse(process.env.RACE_PRELOAD || "null");
const argv = process.argv.slice(2).join(" ");
const role = !config
  ? null
  : argv.includes("task-worker")
    ? "worker"
    : / task .*--background|^task .*--background/.test(` ${argv}`)
      ? "launcher"
      : / cancel( |$)/.test(` ${argv}`)
        ? "cancel"
        : null;
const hooks = (role && config.roles?.[role]) || null;
const name = role ?? process.argv[2] ?? "node";

const realAppendFileSync = fs.appendFileSync;
const realExistsSync = fs.existsSync;
const realReadFileSync = fs.readFileSync;
const realLinkSync = fs.linkSync;
const realRenameSync = fs.renameSync;
const realUnlinkSync = fs.unlinkSync;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const BARRIER_LIMIT_MS = 60000;
const FINISHED = new Set(["completed", "failed", "cancelled"]);

function emit(event) {
  realAppendFileSync(config.events, `${name} ${event}\n`);
}

function waitUntil(predicate, what) {
  const deadline = Date.now() + BARRIER_LIMIT_MS;
  while (!predicate()) {
    if (Date.now() > deadline) {
      emit(`barrier-timeout ${what}`);
      throw new Error(`race-preload: ${role} waited too long for ${what}`);
    }
    Atomics.wait(sleeper, 0, 0, 5);
  }
}

function waitForToken(token) {
  emit(`waiting ${token}`);
  waitUntil(() => realExistsSync(path.join(config.barriers, token)), token);
  emit(`released ${token}`);
}

function argAfter(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

if (hooks?.afterSignal) {
  const realKill = process.kill.bind(process);
  let paused = false;
  process.kill = (pid, signal) => {
    const result = realKill(pid, signal);
    if (signal !== 0 && !paused) {
      paused = true;
      emit(`signalled ${Math.abs(pid)}`);
      waitForToken(hooks.afterSignal);
    }
    return result;
  };
}

if (hooks?.afterSpawnWorker) {
  const realSpawn = childProcess.spawn;
  childProcess.spawn = function spawn(command, args = [], options) {
    const isWorker = Array.isArray(args) && args.includes("task-worker");
    if (!isWorker) {
      return realSpawn.call(this, command, args, options);
    }
    const jobId = argAfter(args, "--job-id");
    const jobFile = path.join(config.jobsDir, `${jobId}.json`);
    emit(`spawn-worker ${jobId} job-file-exists=${realExistsSync(jobFile)}`);
    const child = realSpawn.call(this, command, args, options);
    emit(`spawned-worker ${jobId} pid=${child.pid}`);
    if (hooks.afterSpawnWorker === "until-completed") {
      waitUntil(() => {
        try {
          return JSON.parse(realReadFileSync(jobFile, "utf8")).status === "completed";
        } catch {
          return false;
        }
      }, "job completed");
      emit("saw-completed");
    } else {
      waitForToken(hooks.afterSpawnWorker);
    }
    return child;
  };
  syncBuiltinESMExports();
}

if (hooks?.beforeRegister) {
  let paused = false;
  fs.linkSync = function linkSync(existingPath, newPath) {
    if (!paused && path.basename(String(newPath)) === "state.lock") {
      paused = true;
      emit("before-register");
      waitForToken(hooks.beforeRegister);
    }
    return realLinkSync.call(this, existingPath, newPath);
  };
}

if (hooks?.onMissingJobFile) {
  let reported = false;
  fs.readFileSync = function readFileSync(file, ...rest) {
    try {
      return realReadFileSync.call(this, file, ...rest);
    } catch (error) {
      const name = typeof file === "string" ? file : "";
      if (!reported && error?.code === "ENOENT" && name.endsWith(".json") && path.basename(path.dirname(name)) === "jobs") {
        reported = true;
        emit(`job-file-missing ${path.basename(name)}`);
      }
      throw error;
    }
  };
}

function readOrNull(file) {
  try {
    return realReadFileSync(file, "utf8");
  } catch {
    return null;
  }
}

let wroteCancelled = false;
if (config?.observeOutput || hooks?.afterRecord) {
  fs.renameSync = function renameSync(from, to) {
    const target = String(to);
    if (config.observeOutput && target === config.observeOutput) {
      emit(`output-write ${JSON.stringify(String(readOrNull(from) ?? "").split("\n")[0])}`);
    } else if (target.endsWith(".json") && path.basename(path.dirname(target)) === "jobs") {
      let record = null;
      try {
        record = JSON.parse(readOrNull(from) ?? "null");
      } catch {
        record = null;
      }
      if (record && FINISHED.has(record.status)) {
        if (record.status === "cancelled") {
          wroteCancelled = true;
        }
        if (config.observeOutput) {
          emit(
            `terminal ${JSON.stringify({ id: record.id, status: record.status, outputFileError: record.outputFileError ?? null, output: readOrNull(config.observeOutput) })}`
          );
        }
      }
    }
    return realRenameSync.call(this, from, to);
  };
}

if (hooks?.afterRecord) {
  let paused = false;
  fs.unlinkSync = function unlinkSync(file, ...rest) {
    const result = realUnlinkSync.call(this, file, ...rest);
    if (wroteCancelled && !paused && path.basename(String(file)) === "state.lock") {
      paused = true;
      emit("recorded");
      waitForToken(hooks.afterRecord);
    }
    return result;
  };
}

if (config?.observeOutput || hooks?.afterRecord) {
  syncBuiltinESMExports();
}
