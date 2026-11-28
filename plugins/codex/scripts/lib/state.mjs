import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { writeFileAtomic } from "./fs.mjs";
import { isRecordedProcessGone, readProcessStartTime } from "./process.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const LOCK_FILE_NAME = "state.lock";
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

export function ensureStateDir(cwd) {
  ensurePrivateStateRoot();
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true, mode: 0o700 });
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

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function writeState(cwd, state) {
  const previousJobs = loadState(cwd).jobs;
  ensureStateDir(cwd);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeJobFile(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
  }

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  return nextState;
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => writeState(cwd, state));
}

// Every worker updates the one state.json of its workspace. An atomic rename keeps
// readers from seeing a torn file, but two unserialized read-modify-writes still lose
// one update: a worker's "completed" entry was put back to "running" by another
// worker's progress update. Writers therefore hold the workspace's state lock.
export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    mutate(state);
    return writeState(cwd, state);
  });
}

export function resolveStateLockFile(cwd) {
  return path.join(resolveStateDir(cwd), LOCK_FILE_NAME);
}

const heldLocks = new Map();
let ownStartTime;

function ownProcessStartTime() {
  if (ownStartTime === undefined) {
    ownStartTime = readProcessStartTime(process.pid);
  }
  return ownStartTime;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The lock file is created complete or not at all: write the holder record to a
// private temporary file, then hard-link it into place, which fails if the lock exists.
function tryCreateLock(lockFile, content) {
  const tmpFile = `${lockFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpFile, content, { encoding: "utf8", mode: 0o600 });
  try {
    fs.linkSync(tmpFile, lockFile);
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

function readLock(lockFile) {
  let fd;
  try {
    fd = fs.openSync(lockFile, "r");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  try {
    const raw = fs.readFileSync(fd, "utf8");
    let holder = null;
    try {
      holder = JSON.parse(raw);
    } catch {
      holder = null;
    }
    return { raw, holder, mtimeMs: fs.fstatSync(fd).mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

// A lock is stale once its holder is gone or its pid now names another process. A
// record that cannot be read is treated as stale only after a full lock timeout.
function isLockStale(observed, timeoutMs) {
  const holder = observed.holder;
  if (!holder || !Number.isInteger(holder.pid)) {
    return Date.now() - observed.mtimeMs > timeoutMs;
  }
  return isRecordedProcessGone(holder.pid, holder.pidStartedAt ?? null);
}

// Move the stale lock aside before deleting it, and put it back if what was moved is
// not the lock that was judged stale (another process took the lock in between).
function breakStaleLock(lockFile, observedRaw) {
  const aside = `${lockFile}.${process.pid}.${randomBytes(4).toString("hex")}.stale`;
  try {
    fs.renameSync(lockFile, aside);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }
  try {
    if (fs.readFileSync(aside, "utf8") !== observedRaw) {
      try {
        fs.linkSync(aside, lockFile);
      } catch {
        // Someone else holds the lock now; theirs stands.
      }
    }
  } finally {
    fs.rmSync(aside, { force: true });
  }
}

function releaseLock(lockFile, content) {
  try {
    if (fs.readFileSync(lockFile, "utf8") === content) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // Already gone, or unreadable: the next writer recovers it once this process exits.
  }
}

// Run fn while holding this workspace's state lock. The lock is re-entrant within a
// process, so a locked section may call updateState or upsertJob.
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

  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const content = JSON.stringify({
    pid: process.pid,
    pidStartedAt: ownProcessStartTime(),
    token: randomBytes(8).toString("hex"),
    acquiredAt: nowIso()
  });
  const deadline = Date.now() + timeoutMs;
  // Critical sections take milliseconds, so the holder's identity (a ps call) is
  // checked only once a wait has lasted a while.
  let nextHolderCheck = Date.now() + LOCK_HOLDER_CHECK_MS;
  while (!tryCreateLock(lockFile, content)) {
    const observed = readLock(lockFile);
    if (observed && Date.now() >= nextHolderCheck) {
      nextHolderCheck = Date.now() + LOCK_HOLDER_CHECK_MS;
      if (isLockStale(observed, timeoutMs)) {
        breakStaleLock(lockFile, observed.raw);
        continue;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs} ms waiting for the codex-companion state lock ${lockFile}` +
          (observed?.holder?.pid ? ` (held by pid ${observed.holder.pid}).` : ".")
      );
    }
    if (observed) {
      sleepSync(LOCK_POLL_MS + Math.floor(Math.random() * LOCK_POLL_MS));
    }
  }

  heldLocks.set(lockFile, 1);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockFile);
    releaseLock(lockFile, content);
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

function readJsonIfPresent(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

// State is kept per workspace, so a job started in another checkout or worktree is not
// in this one. Look for a full job id in every other workspace's state directory under
// the state root, by its job file or its state.json entry.
export function findJobInOtherWorkspaces(jobId, options = {}) {
  if (!isFullJobId(jobId)) {
    return null;
  }
  let entries;
  try {
    entries = fs.readdirSync(resolveStateRoot(), { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const stateDir = path.join(resolveStateRoot(), entry.name);
    if (stateDir === options.excludeStateDir) {
      continue;
    }
    const jobFile = readJsonIfPresent(path.join(stateDir, JOBS_DIR_NAME, `${jobId}.json`));
    const stateEntry = readJsonIfPresent(path.join(stateDir, STATE_FILE_NAME))?.jobs?.find?.((job) => job?.id === jobId) ?? null;
    if (stateEntry || jobFile?.id === jobId) {
      return { stateDir, workspaceRoot: stateEntry?.workspaceRoot ?? jobFile?.workspaceRoot ?? null };
    }
  }
  return null;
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
  const jobFile = resolveJobFile(cwd, jobId);
  try {
    return readJobFile(jobFile);
  } catch {
    return null;
  }
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
