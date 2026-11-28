import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { writeFileAtomic } from "./fs.mjs";
import { probeRecordedProcess, PS_TIMEOUT_MS, readProcessStartTime } from "./process.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const LOCK_FILE_NAME = "state.lock";
const LOCK_GUARD_SUFFIX = ".breaking";
// state.lock is broken under state.lock.breaking, and that guard under
// state.lock.breaking.breaking, which is never broken automatically.
const LOCK_LEVELS = 3;
const MAX_JOBS = 50;
const DEFAULT_LOCK_TIMEOUT_MS = 10000;
const LOCK_POLL_MS = 10;
const LOCK_HOLDER_CHECK_MS = 200;

function nowIso() {
  return new Date().toISOString();
}

export function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

export function isTerminalJobStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

// Workspaces whose state directory was found by scanning the state root (see
// findJobInOtherWorkspaces) rather than derived from their path.
const pinnedStateDirs = new Map();

export function pinWorkspaceStateDir(workspaceRoot, stateDir) {
  pinnedStateDirs.set(workspaceRoot, stateDir);
}

export function resolveStateDir(cwd) {
  if (pinnedStateDirs.has(cwd)) {
    return pinnedStateDirs.get(cwd);
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  if (pinnedStateDirs.has(workspaceRoot)) {
    return pinnedStateDirs.get(workspaceRoot);
  }
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  return path.join(resolveStateRoot(), `${slug}-${hash}`);
}

// Without CLAUDE_PLUGIN_DATA, keep state in a private per-user folder
// ($XDG_STATE_HOME/codex-companion, else ~/.local/state/codex-companion). Upstream used
// os.tmpdir()/codex-companion, which another local user (on a shared /tmp) or a
// sandboxed Codex task (which may write to the temp directory) could create or fill
// first, steering what the companion later deletes or signals.
export function resolveStateRoot() {
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  if (pluginDataDir) {
    return path.join(pluginDataDir, "state");
  }
  const xdgStateHome = process.env.XDG_STATE_HOME;
  const base = xdgStateHome && path.isAbsolute(xdgStateHome) ? xdgStateHome : path.join(os.homedir(), ".local", "state");
  return path.join(base, "codex-companion");
}

// The state root must be a real directory owned by this user, readable only by them.
function ensurePrivateStateRoot() {
  const root = resolveStateRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use the codex-companion state root ${root}: it is not a real directory.`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Refusing to use the codex-companion state root ${root}: it belongs to another user.`);
  }
  if ((stat.mode & 0o077) !== 0) {
    fs.chmodSync(root, 0o700);
  }
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

function assertRealDirectory(dir, label) {
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use the codex-companion ${label} ${dir}: it is not a real directory.`);
  }
}

// A workspace's state directory and its jobs directory must be real directories: a
// symlink there would carry every job file, and every deletion, outside the state root.
export function ensureStateDir(cwd) {
  ensurePrivateStateRoot();
  const stateDir = resolveStateDir(cwd);
  const jobsDir = path.join(stateDir, JOBS_DIR_NAME);
  fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  assertRealDirectory(stateDir, "state directory");
  assertRealDirectory(jobsDir, "jobs directory");
}

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState();
  }
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);
}

// The files of a job that a write drops from the index: its job file and log, in the
// jobs directory. Its recorded logFile is deleted too when it is a .log file directly in
// the jobs directory; one recorded anywhere else is left alone, since state.json names
// it and nothing outside the jobs directory is this plugin's to delete.
function removeJobArtifacts(cwd, job) {
  const jobsDir = resolveJobsDir(cwd);
  const files = isSafeJobId(job?.id) ? [path.join(jobsDir, `${job.id}.json`), path.join(jobsDir, `${job.id}.log`)] : [];
  if (typeof job?.logFile === "string" && job.logFile.endsWith(".log") && path.dirname(path.resolve(job.logFile)) === jobsDir) {
    files.push(path.resolve(job.logFile));
  }
  for (const file of files) {
    fs.rmSync(file, { force: true });
  }
}

// Write state.json. baseJobs are the jobs the caller started from: a job's files are
// deleted only when the caller saw it (in baseJobs or in its own list) and this write
// drops it. A job added by another process after the caller read the state is never
// deleted here, even if the caller's list is out of date.
function writeState(cwd, state, baseJobs = state.jobs ?? []) {
  ensureStateDir(cwd);
  const givenJobs = state.jobs ?? [];
  const nextJobs = pruneJobs(givenJobs);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  const dropped = new Map();
  for (const job of [...baseJobs, ...givenJobs]) {
    if (job?.id && !retainedIds.has(job.id)) {
      dropped.set(job.id, job);
    }
  }
  for (const job of dropped.values()) {
    removeJobArtifacts(cwd, job);
  }

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  return nextState;
}

// Replace the index with the given jobs (pruned to the newest 50). Only the files of
// jobs it was given and then pruned are deleted.
export function saveState(cwd, state) {
  return withStateLock(cwd, () => writeState(cwd, state));
}

// Every worker updates the one state.json of its workspace. An atomic rename keeps
// readers from seeing a torn file, but two unserialized read-modify-writes still lose
// one update: a worker's "completed" entry was put back to "running" by another
// worker's progress update. Writers therefore hold the workspace's state lock, and read
// the state under it.
export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    const baseJobs = [...state.jobs];
    mutate(state);
    return writeState(cwd, state, baseJobs);
  });
}

export function resolveStateLockFile(cwd) {
  return path.join(resolveStateDir(cwd), LOCK_FILE_NAME);
}

const heldLocks = new Map();
let ownStartTime;

// This process's start time, as other processes will read it with ps. A read that a
// deadline cut short of ps's full time budget and that failed is not remembered, so a
// later call can still learn it; any other answer is read once per process.
function ownProcessStartTime(deadline) {
  if (ownStartTime !== undefined) {
    return ownStartTime;
  }
  const fullBudget = deadline == null || deadline - Date.now() >= PS_TIMEOUT_MS;
  const startedAt = readProcessStartTime(process.pid, { deadline });
  if (startedAt != null || fullBudget) {
    ownStartTime = startedAt;
  }
  return startedAt;
}

function sleepSync(ms) {
  if (ms > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
}

function lockLevelPath(lockFile, level) {
  return lockFile + LOCK_GUARD_SUFFIX.repeat(level);
}

// A holder record, made at the moment it is offered: acquiredAt is when the lock (or
// guard) was taken, not when the wait for it began.
function holderRecord(pidStartedAt) {
  return JSON.stringify({
    pid: process.pid,
    pidStartedAt,
    token: randomBytes(8).toString("hex"),
    acquiredAt: nowIso()
  });
}

// Create filePath holding content, or return false when it exists. The file appears
// complete or not at all: the record goes to a private temporary file, which is then
// hard-linked into place; link fails if the path exists (O_EXCL semantics, with no
// moment at which the file exists but is empty).
function createExclusive(filePath, content) {
  const tmpFile = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpFile, content, { encoding: "utf8", mode: 0o600 });
  try {
    fs.linkSync(tmpFile, filePath);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

// The lock or guard file at filePath: its content, parsed holder and inode, all of the
// one file that was opened. null when there is none.
function readHolderFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const raw = fs.readFileSync(fd, "utf8");
    let holder = null;
    try {
      holder = JSON.parse(raw);
    } catch {
      holder = null;
    }
    return { raw, holder, dev: stat.dev, ino: stat.ino };
  } finally {
    fs.closeSync(fd);
  }
}

function isSameHolderFile(left, right) {
  return Boolean(left && right) && left.dev === right.dev && left.ino === right.ino && left.raw === right.raw;
}

// A holder is gone only on positive evidence (probeRecordedProcess). A record that
// cannot be read, or names no pid, is never assumed gone, whatever its age.
function isHolderGone(observed, deadline) {
  const holder = observed?.holder;
  if (!holder || !Number.isInteger(holder.pid)) {
    return false;
  }
  return probeRecordedProcess(holder.pid, holder.pidStartedAt ?? null, { deadline }) === "gone";
}

// Delete filePath only while it holds exactly the record observed (same inode, same
// content). Safe only under the guard one level up: then no other breaker acts on it,
// its holder is gone and cannot release it, and nobody can create a new file there
// while it exists, so it cannot change between this check and the unlink.
function removeIfUnchanged(filePath, observed) {
  if (!isSameHolderFile(readHolderFile(filePath), observed)) {
    return false;
  }
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
  return true;
}

// Release a lock or guard this process holds. Nobody else removes a file whose holder
// is alive, so the file read here is still ours when it is unlinked.
function releaseHeld(filePath, content) {
  try {
    if (fs.readFileSync(filePath, "utf8") === content) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Already gone, or unreadable: the next writer recovers it once this process exits.
  }
}

// Remove the file at `level` (observed, whose holder is gone) while holding the guard
// at level + 1. Returns null when that was done or is no longer needed, or the path of
// the guard that is in the way.
function breakStaleHolder(lockFile, level, observed, deadline, pidStartedAt) {
  const target = lockLevelPath(lockFile, level);
  const guard = lockLevelPath(lockFile, level + 1);
  const guardContent = holderRecord(pidStartedAt);
  if (!createExclusive(guard, guardContent)) {
    // Another process is breaking it; a guard is held for a few file operations. A
    // guard whose holder is gone is broken in turn, under the guard above it. The top
    // guard is never broken automatically.
    if (level + 2 < LOCK_LEVELS) {
      const guardObserved = readHolderFile(guard);
      if (guardObserved && isHolderGone(guardObserved, deadline)) {
        return breakStaleHolder(lockFile, level + 1, guardObserved, deadline, pidStartedAt);
      }
    }
    return guard;
  }
  try {
    removeIfUnchanged(target, observed);
  } finally {
    releaseHeld(guard, guardContent);
  }
  return null;
}

function describeHolder(observed) {
  const holder = observed?.holder;
  if (!holder || !Number.isInteger(holder.pid)) {
    return "its holder record cannot be read";
  }
  return `held by pid ${holder.pid}, which is running or cannot be checked`;
}

// Take the lock file, waiting until deadline. A lock is taken from its holder only once
// the holder is positively gone, and only under the breaking guard.
function acquireLock(lockFile, deadline, timeoutMs) {
  // Critical sections take milliseconds, so the holder's identity (a ps call) is
  // checked only once a wait has lasted a while.
  let nextHolderCheck = Date.now() + LOCK_HOLDER_CHECK_MS;
  let observed = null;
  let blockingGuard = null;
  // Read once: without it (ps failing or out of time) the record says null, and the lock
  // can then only be taken from this process once its pid is gone.
  const pidStartedAt = ownProcessStartTime(deadline);
  for (;;) {
    const content = holderRecord(pidStartedAt);
    if (createExclusive(lockFile, content)) {
      return content;
    }
    observed = readHolderFile(lockFile);
    if (observed && Date.now() >= nextHolderCheck) {
      nextHolderCheck = Date.now() + LOCK_HOLDER_CHECK_MS;
      if (isHolderGone(observed, deadline)) {
        blockingGuard = breakStaleHolder(lockFile, 0, observed, deadline, pidStartedAt);
        if (!blockingGuard) {
          continue;
        }
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const detail = blockingGuard
        ? `its holder is gone, but the guard ${blockingGuard} is in the way. If no codex-companion process is running, remove ${blockingGuard}.`
        : `${describeHolder(observed)}. If no codex-companion process is running, remove ${lockFile}.`;
      throw new Error(`Timed out after ${timeoutMs} ms waiting for the codex-companion state lock ${lockFile}: ${detail}`);
    }
    if (observed) {
      sleepSync(Math.min(remaining, LOCK_POLL_MS + Math.floor(Math.random() * LOCK_POLL_MS)));
    }
  }
}

// Run fn while holding this workspace's state lock, waiting at most options.timeoutMs
// (default 10 s) for it. The lock is re-entrant within a process, so a locked section
// may call updateState or upsertJob.
export function withStateLock(cwd, fn, options = {}) {
  ensureStateDir(cwd);
  const lockFile = resolveStateLockFile(cwd);
  const depth = heldLocks.get(lockFile) ?? 0;
  if (depth > 0) {
    heldLocks.set(lockFile, depth + 1);
    try {
      return fn();
    } finally {
      heldLocks.set(lockFile, depth);
    }
  }

  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const content = acquireLock(lockFile, Date.now() + timeoutMs, timeoutMs);
  heldLocks.set(lockFile, 1);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockFile);
    releaseHeld(lockFile, content);
  }
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

// A complete id as generateJobId makes it: a prefix such as task or review, a base-36
// millisecond timestamp, and a short random part. It is also safe to use in a file name.
const FULL_JOB_ID_PATTERN = /^[a-z]+-[0-9a-z]{8,}-[0-9a-z]{1,6}$/;

export function isFullJobId(value) {
  return typeof value === "string" && FULL_JOB_ID_PATTERN.test(value);
}

// An id that can name a file in the jobs directory: no separator, no "..", nothing
// hidden. Ids come from generateJobId, but state.json and job files are read back from
// disk, so an id is checked again before a path is built from it.
const SAFE_JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeJobId(value) {
  return typeof value === "string" && SAFE_JOB_ID_PATTERN.test(value) && !value.includes("..");
}

// A regular file read without following a symlink at its last component, or null.
function readJsonFileNoFollow(filePath) {
  try {
    if (!fs.lstatSync(filePath).isFile()) {
      return null;
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isRealDirectory(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

// Where a job id is recorded in one state directory: its state.json entry, and its job
// file. Only real directories and regular files are read, so nothing outside the state
// directory is reached through a symlink.
export function findJobInStateDir(stateDir, jobId) {
  if (!isSafeJobId(jobId) || !isRealDirectory(stateDir)) {
    return null;
  }
  const jobsDir = path.join(stateDir, JOBS_DIR_NAME);
  const jobFile = isRealDirectory(jobsDir) ? readJsonFileNoFollow(path.join(jobsDir, `${jobId}.json`)) : null;
  const stateEntry = readJsonFileNoFollow(path.join(stateDir, STATE_FILE_NAME))?.jobs?.find?.((job) => job?.id === jobId) ?? null;
  const stored = jobFile?.id === jobId ? jobFile : null;
  if (!stateEntry && !stored) {
    return null;
  }
  return { stateDir, workspaceRoot: stateEntry?.workspaceRoot ?? stored?.workspaceRoot ?? null, stateEntry, jobFile: stored };
}

// State is kept per workspace, so a job started in another checkout or worktree is not
// in this one. Look for a full job id in every other workspace's state directory under
// the state root, by its job file or its state.json entry, and return every match: the
// caller must not pick one of several.
export function findJobInOtherWorkspaces(jobId, options = {}) {
  if (!isFullJobId(jobId)) {
    return [];
  }
  const stateRoot = resolveStateRoot();
  let entries;
  try {
    entries = fs.readdirSync(stateRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const matches = [];
  for (const entry of entries) {
    // Dirent types come from lstat: a symlinked state directory is skipped here.
    if (!entry.isDirectory()) {
      continue;
    }
    const stateDir = path.join(stateRoot, entry.name);
    if (stateDir === options.excludeStateDir) {
      continue;
    }
    const found = findJobInStateDir(stateDir, jobId);
    if (found) {
      matches.push(found);
    }
  }
  return matches;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

// A job's two records: its state.json entry and its job file, either of which may be
// missing.
export function readJobRecords(cwd, jobId) {
  return {
    entry: listJobs(cwd).find((job) => job.id === jobId) ?? null,
    stored: readJobFileIfPresent(cwd, jobId)
  };
}

// The finished record of a job, from its job file or its state.json entry: a terminal
// status in either place is final, whatever the other one says.
export function finishedJobRecord({ entry, stored }) {
  if (stored && isTerminalJobStatus(stored.status)) {
    return stored;
  }
  if (entry && isTerminalJobStatus(entry.status)) {
    return entry;
  }
  return null;
}

/**
 * Check whether a process with the given pid is currently alive.
 * Cross-platform: uses `process.kill(pid, 0)` which sends signal 0
 * (no-op signal) and throws ESRCH if the process is gone. Any other error
 * (EPERM: it exists but cannot be signalled; anything else: it cannot be
 * told) counts as alive, so a live process is never taken for a dead one.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

/**
 * A job counts as "active" only if its status says queued/running AND
 * the recorded pid is still alive. This prevents zombie state from
 * causing false alarms when the codex process was SIGKILL'd
 * (e.g., by a cleanup script or an OS reboot) without getting a chance
 * to write status="completed" to disk.
 */
export function isJobActive(job) {
  if (!job) return false;
  if (job.status !== "queued" && job.status !== "running") return false;
  if (!job.pid) return false;
  return isPidAlive(job.pid);
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

// Job files carry their own updatedAt, so a reader can tell which of a job file and its
// state.json entry was written last.
export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify({ ...payload, updatedAt: nowIso() }, null, 2)}\n`);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

// The job file, or null when it is missing or unreadable.
export function readJobFileIfPresent(cwd, jobId) {
  try {
    return readJobFile(resolveJobFile(cwd, jobId));
  } catch {
    return null;
  }
}

function assertSafeJobId(jobId) {
  if (!isSafeJobId(jobId)) {
    throw new Error(`Invalid job id ${JSON.stringify(jobId)}: a job id names a file in the jobs directory.`);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  assertSafeJobId(jobId);
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  assertSafeJobId(jobId);
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
