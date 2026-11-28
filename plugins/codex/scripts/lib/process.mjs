import { spawnSync } from "node:child_process";
import process from "node:process";

// Git metadata can exceed Node's 1 MiB spawnSync default. Keep a generous explicit bound.
const DEFAULT_MAX_BUFFER = 256 * 1024 * 1024;

export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
    stdio: options.stdio ?? "pipe",
    shell: options.shell ?? (process.platform === "win32" ? process.env.SHELL || true : false),
    windowsHide: true,
    ...(options.timeout > 0 ? { timeout: options.timeout } : {})
  });

  return {
    command,
    args,
    // A process killed by a signal reports status === null. Treat that as a
    // failure (not success) so runCommandChecked/binaryAvailable don't silently
    // accept truncated output; the signal itself is preserved below.
    status: result.status ?? (result.signal ? 1 : 0),
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

// ps prints start times in the locale's format (4 words under ja_JP, 5 under en_US),
// and identities are compared word by word, so every ps call uses the C locale.
const PS_OPTIONS = { shell: false, env: { ...process.env, LC_ALL: "C" } };
// ps answers in milliseconds. A ps that hangs (a stalled process table, a sandbox, a
// slow stub) must not hang its caller, which may hold the state lock or a wait budget.
export const PS_TIMEOUT_MS = 2000;
const PS_LIST_TIMEOUT_MS = 5000;

// The time a ps call may take: PS_TIMEOUT_MS, or less when the caller passes a deadline
// (an absolute Date.now() value). 0 or less means there is no time left to ask.
function psBudgetMs(options = {}, cap = PS_TIMEOUT_MS) {
  if (options.deadline == null) {
    return cap;
  }
  return Math.min(cap, Math.floor(options.deadline - Date.now()));
}

// True only while pid still names the process that was recorded with startedAt. With no
// start-time source (Windows) a recorded pid is trusted, as before.
export function isSameProcess(pid, startedAt, options = {}) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  if ((options.platform ?? process.platform) === "win32") {
    return true;
  }
  return Boolean(startedAt) && readProcessStartTime(pid, options) === startedAt;
}

function startTimeMs(value) {
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

// What can be told about the process recorded as pid, started at startedAt:
//   "same":    pid exists and its start time, read now, is the recorded one.
//   "gone":    positively gone. kill(pid, 0) says ESRCH, or pid now names a process
//              started at another time (more than a second apart, since ps shows
//              whole seconds).
//   "unknown": anything else. The signal check failed for another reason, no start
//              time was recorded, or ps failed, was denied or timed out.
// Only "gone" may be acted on as a death: a live process is never declared gone on a
// guess, and a failing ps is no evidence.
export function probeRecordedProcess(pid, startedAt, options = {}) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return "unknown";
  }
  const killImpl = options.killImpl ?? process.kill.bind(process);
  try {
    killImpl(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") {
      return "gone";
    }
    if (error?.code !== "EPERM") {
      return "unknown";
    }
  }
  if (!startedAt) {
    return "unknown";
  }
  const current = readProcessStartTime(pid, options);
  if (current == null) {
    return "unknown";
  }
  if (current === startedAt) {
    return "same";
  }
  const recordedMs = startTimeMs(startedAt);
  const currentMs = startTimeMs(current);
  if (recordedMs != null && currentMs != null && Math.abs(recordedMs - currentMs) <= 1000) {
    return "unknown";
  }
  return "gone";
}

// True once pid positively no longer names the process recorded with startedAt (see
// probeRecordedProcess). Without that evidence a process is never declared gone.
export function isRecordedProcessGone(pid, startedAt, options = {}) {
  return probeRecordedProcess(pid, startedAt, options) === "gone";
}

function normalizeProcessStartTime(value) {
  return value.trim().split(/\s+/).slice(0, 5).join(" ");
}

// The process's start time as ps shows it, or null when ps cannot tell within its
// time budget (see psBudgetMs).
export function readProcessStartTime(pid, options = {}) {
  if ((options.platform ?? process.platform) === "win32") return null;
  const timeout = psBudgetMs(options);
  if (!(timeout > 0)) return null;
  const result = (options.runCommandImpl ?? runCommand)("ps", ["-p", String(pid), "-o", "lstart="], { ...PS_OPTIONS, timeout });
  if (result.error || result.status !== 0 || !result.stdout.trim()) return null;
  return normalizeProcessStartTime(result.stdout);
}

export function snapshotProcessTree(pid, options = {}) {
  if ((options.platform ?? process.platform) === "win32") return null;
  const run = options.runCommandImpl ?? runCommand;
  const result = run("ps", ["-axo", "pid=,ppid=,lstart=,comm="], { ...PS_OPTIONS, timeout: PS_LIST_TIMEOUT_MS });
  if (result.error || result.status !== 0) throw new Error("Cannot inspect app-server descendants for cleanup.");
  const rows = result.stdout.split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    return match ? [{ pid: Number(match[1]), parentPid: Number(match[2]), identity: match[3].trim() }] : [];
  });
  const descendants = rows.filter((entry) => entry.pid === pid);
  if (
    "expectedRootStartedAt" in options &&
    (!options.expectedRootStartedAt ||
      normalizeProcessStartTime(descendants[0]?.identity ?? "") !== options.expectedRootStartedAt)
  ) {
    return [];
  }
  for (let index = 0; index < descendants.length; index++) {
    descendants.push(...rows.filter((entry) => entry.parentPid === descendants[index].pid));
  }
  return descendants.reverse();
}

export function terminateProcessTree(pid, options = {}) {
  // pid 0 or 1 would become kill(0) / kill(-1): this process group, or every process
  // the user owns.
  if (!Number.isInteger(pid) || pid <= 1) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    if (!result.error && looksLikeMissingProcessMessage(combinedOutput)) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  if (options.snapshot) {
    const results = options.snapshot.map((entry) => {
      const current = runCommandImpl("ps", ["-p", String(entry.pid), "-o", "lstart=,comm="], { ...PS_OPTIONS, timeout: PS_TIMEOUT_MS });
      if (current.error || current.status !== 0 || current.stdout.trim() !== entry.identity) {
        return { attempted: false, delivered: false, method: "identity-check" };
      }
      return terminateProcessTree(entry.pid, { ...options, snapshot: null });
    });
    return {
      attempted: results.some((result) => result.attempted),
      delivered: results.some((result) => result.delivered),
      method: "descendant-snapshot"
    };
  }

  const signal = options.signal ?? "SIGTERM";
  try {
    killImpl(-pid, signal);
    return { attempted: true, delivered: true, method: "process-group" };
  } catch (error) {
    try {
      killImpl(pid, signal);
      return { attempted: true, delivered: true, method: "process" };
    } catch (innerError) {
      if (innerError?.code === "ESRCH") {
        return { attempted: true, delivered: false, method: "process" };
      }
      throw innerError;
    }
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
