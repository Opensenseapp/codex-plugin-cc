import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { resolveCodexAuthFile } from "./codex-home.mjs";
import { readProcessStartTime } from "./process.mjs";
import { writeFileAtomic } from "./fs.mjs";
import { ensureStateDir, resolveStateDir } from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";

const MANAGED_MARKER_FILE = "broker.managed";

export function createBrokerSessionDir(prefix = "cxc-") {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  // Persisted ownership record: only directories this plugin created carry the
  // marker, and only marked directories are ever removed recursively (by the
  // reaper below; the broker's own shutdown gets the equivalent signal via
  // --managed-session-dir). A caller-selected directory that merely looks like
  // ours never gains the marker, so it is never deleted.
  fs.writeFileSync(
    path.join(sessionDir, MANAGED_MARKER_FILE),
    "Created by the codex plugin (createBrokerSessionDir); safe to remove recursively.\n",
    "utf8"
  );
  return sessionDir;
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const remainingMs = timeoutMs - (Date.now() - start);
    if (remainingMs <= 0) {
      break;
    }
    const ready = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };

      const socket = connectToEndpoint(endpoint);
      const attemptTimeoutMs = Math.max(1, Math.min(100, remainingMs));
      const timer = setTimeout(() => {
        socket.destroy();
        finish(false);
      }, attemptTimeoutMs);

      const onDone = (value) => {
        clearTimeout(timer);
        if (value) {
          socket.end();
        } else {
          socket.destroy();
        }
        finish(value);
      };

      socket.setTimeout(attemptTimeoutMs, () => onDone(false));
      socket.on("connect", () => onDone(true));
      socket.on("error", () => onDone(false));
    });
    if (ready) {
      return true;
    }
    const waitMs = Math.min(50, Math.max(0, timeoutMs - (Date.now() - start)));
    if (waitMs <= 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return false;
}

export async function sendBrokerShutdown(endpoint) {
  await new Promise((resolve) => {
    const socket = connectToEndpoint(endpoint);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", () => {
      socket.end();
      resolve();
    });
    socket.on("error", resolve);
    socket.on("close", resolve);
  });
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const logFd = fs.openSync(logFile, "a");
  // --managed-session-dir: this spawner created the session directory
  // (createBrokerSessionDir's mkdtemp), so the broker may remove the whole
  // directory on clean exit. Manual invocations lack the flag and keep theirs.
  const child = spawn(process.execPath, [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile, "--managed-session-dir"], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd]
  });
  child.unref();
  fs.closeSync(logFd);
  return child;
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  const stateFile = resolveBrokerStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session) {
  ensureStateDir(cwd);
  writeFileAtomic(resolveBrokerStateFile(cwd), `${JSON.stringify(session, null, 2)}\n`);
}

export function clearBrokerSession(cwd) {
  const stateFile = resolveBrokerStateFile(cwd);
  if (fs.existsSync(stateFile)) {
    fs.unlinkSync(stateFile);
  }
}

// A broker that is mid-turn keeps its event loop busy, so 150 ms is not enough
// budget for it to accept a probe connection. Failing the probe used to be treated
// as "the broker is gone", which then tore down a perfectly healthy broker.
const BROKER_READY_PROBE_TIMEOUT_MS = 3000;

// Stale-lock timeout for the broker creation lock below.
const BROKER_LOCK_STALE_MS = 30000;
const BROKER_LOCK_WAIT_MS = 15000;

async function isBrokerEndpointReady(endpoint) {
  if (!endpoint) {
    return false;
  }
  try {
    return await waitForBrokerEndpoint(endpoint, BROKER_READY_PROBE_TIMEOUT_MS);
  } catch {
    return false;
  }
}

// A failed probe only proves the broker did not answer in time; it does not prove
// the process is gone. Never tear down a broker whose process is still alive.
function isBrokerProcessAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH is the only code that proves the process is gone. EPERM (and anything
    // else) means we cannot tell, so assume it is alive and leave it alone.
    return error?.code !== "ESRCH";
  }
}

// A pid alone can be reused by an unrelated process after a broker dies uncleanly,
// so reusing a slow broker (#768) also requires its recorded start time to match.
// A record without one cannot be trusted and is replaced (nothing is signalled).
// Windows has no start-time source here, so it keeps the pid check.
function isRecordedBrokerAlive(session) {
  if (!isBrokerProcessAlive(session.pid)) {
    return false;
  }
  if (process.platform === "win32") {
    return true;
  }
  return Boolean(session.pidStartedAt) && readProcessStartTime(session.pid) === session.pidStartedAt;
}

function brokerLockPath(cwd) {
  return path.join(resolveStateDir(cwd), "broker.lock");
}

// Concurrent clients can all observe `loadBrokerSession() === null` and each spawn a
// broker; the last writer wins and the other brokers are orphaned together with the
// app-servers (and in-flight turns) they own. Serialize the check-then-create window.
async function withBrokerLock(cwd, fn) {
  const lockFile = brokerLockPath(cwd);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });

  const deadline = Date.now() + BROKER_LOCK_WAIT_MS;
  let held = false;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      held = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > BROKER_LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        // The holder released it between statSync and now; retry.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  try {
    // Falling through without the lock keeps the previous (racy) behaviour rather
    // than failing the caller outright.
    return await fn();
  } finally {
    if (held) {
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // Already removed by a stale-lock sweep.
      }
    }
  }
}

export async function ensureBrokerSession(cwd, options = {}) {
  return withBrokerLock(cwd, () => ensureBrokerSessionLocked(cwd, options));
}

function brokerStartedAtMs(session) {
  const startedAt = Date.parse(session?.startedAt ?? "");
  if (Number.isFinite(startedAt)) {
    return startedAt;
  }
  // A record from before startedAt was kept: ps's start time, to the second.
  const pidStartedAt = Date.parse(session?.pidStartedAt ?? "");
  return Number.isFinite(pidStartedAt) ? pidStartedAt : null;
}

// Codex's auth file as it is now: its path, modification time, size and inode, or null
// when there is none (a keyring login, say). A broker records this when it starts.
export function readAuthFingerprint(env = process.env) {
  const authFile = resolveCodexAuthFile(env);
  try {
    const stat = fs.statSync(authFile);
    return { path: authFile, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
  } catch {
    return null;
  }
}

function sameAuthFingerprint(left, right) {
  if (!left || !right) {
    return !left && !right;
  }
  return left.path === right.path && left.mtimeMs === right.mtimeMs && left.size === right.size && left.ino === right.ino;
}

// Why a recorded broker must not take new work because of its login, or null. Its
// app-server read Codex's login when it started and keeps those tokens; once
// `codex login` has run again (or another account signed in), refreshing them fails
// with "Your access token could not be refreshed ...". So a broker is out of date once
// Codex's auth file is no longer the file it started with (by path, modification time,
// size and inode), and so is one whose turn already failed that way
// (markBrokerSessionStale). The comparison is with that snapshot, never with the clock,
// so a modification time in the future does not make every new broker stale. A token
// refresh that rewrites the file also counts; the cost is one fresh broker. A record
// from before the snapshot was kept falls back to comparing the file's modification
// time with the broker's start time; without the file or a start time, nothing can be
// told and the broker stays usable.
export function brokerStaleReason(session, env = process.env) {
  if (!session) {
    return null;
  }
  if (session.staleReason) {
    return String(session.staleReason);
  }
  if (Object.hasOwn(session, "authFingerprint")) {
    const current = readAuthFingerprint(env);
    if (sameAuthFingerprint(session.authFingerprint, current)) {
      return null;
    }
    const authFile = current?.path ?? session.authFingerprint?.path ?? resolveCodexAuthFile(env);
    return `Codex's login (${authFile}) changed after the shared app-server started.`;
  }
  const startedAtMs = brokerStartedAtMs(session);
  if (startedAtMs == null) {
    return null;
  }
  const authFile = resolveCodexAuthFile(env);
  let authChangedMs;
  try {
    authChangedMs = fs.statSync(authFile).mtimeMs;
  } catch {
    return null;
  }
  return authChangedMs > startedAtMs ? `Codex's login (${authFile}) changed after the shared app-server started.` : null;
}

// Record that a broker's login is out of date, so the next job starts a fresh one. Only
// the record that still names this broker's endpoint is changed.
export async function markBrokerSessionStale(cwd, endpoint, reason) {
  if (!endpoint) {
    return false;
  }
  return withBrokerLock(cwd, () => {
    const session = loadBrokerSession(cwd);
    if (!session || session.endpoint !== endpoint || session.staleReason) {
      return false;
    }
    saveBrokerSession(cwd, { ...session, staleReason: String(reason), staleAt: new Date().toISOString() });
    return true;
  });
}

async function ensureBrokerSessionLocked(cwd, options = {}) {
  const existing = loadBrokerSession(cwd);
  const staleReason = brokerStaleReason(existing, options.env ?? process.env);
  if (existing && !staleReason && (await isBrokerEndpointReady(existing.endpoint))) {
    return existing;
  }

  if (existing && !staleReason && isRecordedBrokerAlive(existing)) {
    // Alive but slow to answer: it is busy, not dead. Reuse it.
    return existing;
  }

  if (existing && staleReason && isBrokerProcessAlive(existing.pid)) {
    // An out-of-date login is no reason to stop a broker: it may still be running a turn
    // for another job. Only its record goes. Nothing new connects to it after that, so
    // it exits by itself once idle and removes its own directory; its shutdown clears
    // only a record that still names it, never the one written below.
    clearBrokerSession(cwd);
  } else if (existing) {
    teardownBrokerSession({
      endpoint: existing.endpoint ?? null,
      pidFile: existing.pidFile ?? null,
      logFile: existing.logFile ?? null,
      sessionDir: existing.sessionDir ?? null,
      killProcess: options.killProcess ?? null
    });
    clearBrokerSession(cwd);
  }

  const sessionDir = createBrokerSessionDir();
  const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
  const endpoint = endpointFactory(sessionDir, options.platform);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const scriptPath =
    options.scriptPath ??
    fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));

  // Taken before the spawn: a login written after this moment is newer than whatever
  // the broker's app-server reads, and so differs from this snapshot.
  const startedAt = new Date().toISOString();
  const authFingerprint = readAuthFingerprint(options.env ?? process.env);
  const child = spawnBrokerProcess({
    scriptPath,
    cwd,
    endpoint,
    pidFile,
    logFile,
    env: options.env ?? process.env
  });

  const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? 2000);
  if (!ready) {
    teardownBrokerSession({
      endpoint,
      pidFile,
      logFile,
      sessionDir,
      ownedPid: child.pid ?? null,
      killProcess: options.killProcess ?? null
    });
    return null;
  }

  const session = {
    endpoint,
    pidFile,
    logFile,
    sessionDir,
    pid: child.pid ?? null,
    pidStartedAt: child.pid ? readProcessStartTime(child.pid) : null,
    startedAt,
    authFingerprint
  };
  saveBrokerSession(cwd, session);
  return staleReason ? { ...session, replacedStaleBroker: staleReason } : session;
}

// Teardown takes its paths from broker.json, so it deletes only inside a broker
// directory this plugin created: a cxc-* directory directly under the temp directory
// that carries the ownership marker. A record pointing anywhere else is left alone.
function isManagedBrokerDir(dir) {
  if (!dir) {
    return false;
  }
  try {
    const real = fs.realpathSync(dir);
    return (
      path.basename(real).startsWith("cxc-") &&
      path.dirname(real) === fs.realpathSync(os.tmpdir()) &&
      fs.existsSync(path.join(real, MANAGED_MARKER_FILE))
    );
  } catch {
    return false;
  }
}

function unlinkInsideManagedDir(file) {
  if (file && isManagedBrokerDir(path.dirname(file)) && fs.existsSync(file)) {
    fs.unlinkSync(file);
  }
}

export function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null, ownedPid = null, killProcess = null }) {
  if (Number.isFinite(ownedPid) && killProcess) {
    try {
      killProcess(ownedPid);
    } catch {
      // Ignore missing or already-exited broker processes.
    }
  }

  unlinkInsideManagedDir(pidFile);
  unlinkInsideManagedDir(logFile);

  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix") {
        unlinkInsideManagedDir(target.path);
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && isManagedBrokerDir(resolvedSessionDir)) {
    try {
      const marker = path.join(resolvedSessionDir, MANAGED_MARKER_FILE);
      if (fs.existsSync(marker)) {
        fs.unlinkSync(marker);
      }
      fs.rmdirSync(resolvedSessionDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
}

function readBrokerPid(sessionDir) {
  try {
    const pid = Number.parseInt(fs.readFileSync(path.join(sessionDir, "broker.pid"), "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 1 ? pid : null; // reject 0/negative/NaN
  } catch {
    return null;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0); // signal 0 only checks existence
    return true;
  } catch (error) {
    // Only ESRCH proves the process is gone. EPERM (owned by another user) and any
    // other error say nothing, so the broker is taken to be alive and left alone.
    return error?.code !== "ESRCH";
  }
}

// GC leaked broker session directories. A broker is spawned per working
// directory and reused across sessions, and it now exits itself once idle,
// removing its own directory (see app-server-broker.mjs). This only cleans up
// after a broker that died WITHOUT that clean exit (e.g. it was killed): its
// directory is left behind with a now-dead PID. Deletion requires the
// persisted ownership marker createBrokerSessionDir writes, so a directory
// this plugin did not create (a manual --pid-file location, however named) is
// never removed regardless of what its pid file says. A live PID is never
// inspected or signalled, so this can neither interrupt a session sharing a
// broker nor signal an unrelated process that reused a stale PID. And a
// marked directory whose broker.pid is missing, empty, or unparseable
// (possibly a torn write from a broker still starting up) is left alone
// rather than racing the writer; the cost is that a permanently corrupt pid
// file leaks its (tiny) directory, where the alternative was deleting a live
// broker's socket out from under it.
export async function reapBrokerSessions({ tmpDir = os.tmpdir() } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(tmpDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("cxc-")) {
      continue;
    }
    const sessionDir = path.join(tmpDir, entry.name);
    if (!fs.existsSync(path.join(sessionDir, MANAGED_MARKER_FILE))) {
      continue; // no ownership marker: not created by this plugin, never delete
    }
    if (!fs.existsSync(path.join(sessionDir, "broker.pid"))) {
      continue; // a broker removes its own dir on clean exit; nothing to do
    }

    const pid = readBrokerPid(sessionDir);
    if (pid === null) {
      continue; // empty/unparseable pid file: possibly mid-write, leave it alone
    }
    if (isPidAlive(pid)) {
      continue; // live broker: leave it entirely alone (it self-exits when idle)
    }

    // The broker process is gone but left its directory behind (killed, not a
    // clean exit). Remove the leftover; the PID is dead so nothing is signalled.
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      // Ignore already-removed directories.
    }
  }
}
