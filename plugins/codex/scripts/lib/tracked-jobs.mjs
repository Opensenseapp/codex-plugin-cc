import fs from "node:fs";
import process from "node:process";

import {
  isTerminalJobStatus,
  readJobFileIfPresent,
  resolveJobLogFile,
  upsertJob,
  withStateLock,
  writeJobFile
} from "./state.mjs";
import { classifyCodexError } from "./error-hints.mjs";
import { readProcessStartTime } from "./process.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, "utf8");
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, "utf8");
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", { encoding: "utf8", mode: 0o600 });
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };

    if (normalized.phase && normalized.phase !== lastPhase) {
      patch.phase = normalized.phase;
    }
    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      patch.threadId = normalized.threadId;
    }
    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      patch.turnId = normalized.turnId;
    }
    if (Object.keys(patch).length === 1) {
      return;
    }

    try {
      // The job file and its state.json entry change together, under the state lock, so
      // a progress update cannot undo a cancel written by another process.
      withStateLock(workspaceRoot, () => {
        const storedJob = readJobFileIfPresent(workspaceRoot, jobId);
        if (storedJob && isTerminalJobStatus(storedJob.status)) {
          return;
        }
        if (storedJob) {
          writeJobFile(workspaceRoot, jobId, { ...storedJob, ...patch });
        }
        upsertJob(workspaceRoot, patch);
      });
    } catch {
      // A progress note that cannot be written must not fail the Codex run; the next
      // event retries the same fields.
      return;
    }
    lastPhase = patch.phase ?? lastPhase;
    lastThreadId = patch.threadId ?? lastThreadId;
    lastTurnId = patch.turnId ?? lastTurnId;
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
    onEvent?.(event);
  };
}

// Raised when a job's record was already finished (most often cancelled) before its
// runner started; the job is then not run.
export class JobAlreadyFinishedError extends Error {
  constructor(job) {
    super(`Job ${job.id} was already ${job.status} before it started; not running it.`);
    this.name = "JobAlreadyFinishedError";
    this.job = job;
  }
}

// The error fields a failed job records: its error text, verbatim, and the hint for a
// known Codex failure (see error-hints.mjs).
export function describeJobFailure(errorMessage, texts = [errorMessage]) {
  const classified = classifyCodexError(texts);
  return {
    errorMessage: errorMessage ?? null,
    ...(classified ? { errorHint: classified.hint, errorKind: classified.kind } : {})
  };
}

// Write a finished record unless the job was cancelled meanwhile: a cancel wins.
function recordFinishedJob(workspaceRoot, jobId, buildRecord, statePatch) {
  withStateLock(workspaceRoot, () => {
    const existing = readJobFileIfPresent(workspaceRoot, jobId);
    if (existing?.status === "cancelled") {
      return;
    }
    writeJobFile(workspaceRoot, jobId, buildRecord(existing));
    upsertJob(workspaceRoot, { id: jobId, ...statePatch });
  });
}

export async function runTrackedJob(job, runner, options = {}) {
  const runningRecord = {
    ...job,
    status: "running",
    startedAt: nowIso(),
    phase: "starting",
    pid: process.pid,
    pidStartedAt: readProcessStartTime(process.pid),
    logFile: options.logFile ?? job.logFile ?? null
  };
  withStateLock(job.workspaceRoot, () => {
    const existing = readJobFileIfPresent(job.workspaceRoot, job.id);
    if (existing && isTerminalJobStatus(existing.status)) {
      throw new JobAlreadyFinishedError(existing);
    }
    writeJobFile(job.workspaceRoot, job.id, runningRecord);
    upsertJob(job.workspaceRoot, runningRecord);
  });

  try {
    const runnerExecution = await runner();
    const completionStatus = runnerExecution.exitStatus === 0 ? "completed" : "failed";
    const failure =
      completionStatus === "failed"
        ? describeJobFailure(runnerExecution.errorMessage ?? null, runnerExecution.errorTexts ?? [runnerExecution.errorMessage])
        : {};
    const execution = failure.errorHint
      ? { ...runnerExecution, ...failure, payload: { ...runnerExecution.payload, errorHint: failure.errorHint, errorKind: failure.errorKind } }
      : { ...runnerExecution, ...failure };
    delete execution.errorTexts;
    const completedAt = nowIso();
    recordFinishedJob(
      job.workspaceRoot,
      job.id,
      () => ({
        ...runningRecord,
        status: completionStatus,
        threadId: execution.threadId ?? null,
        turnId: execution.turnId ?? null,
        pid: null,
        phase: completionStatus === "completed" ? "done" : "failed",
        completedAt,
        ...failure,
        result: execution.payload,
        rendered: execution.rendered
      }),
      {
        status: completionStatus,
        threadId: execution.threadId ?? null,
        turnId: execution.turnId ?? null,
        summary: execution.summary,
        phase: completionStatus === "completed" ? "done" : "failed",
        pid: null,
        completedAt,
        ...failure
      }
    );
    appendLogBlock(options.logFile ?? job.logFile ?? null, "Final output", execution.rendered);
    return execution;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const failure = describeJobFailure(errorMessage);
    const completedAt = nowIso();
    recordFinishedJob(
      job.workspaceRoot,
      job.id,
      (existing) => ({
        ...(existing ?? runningRecord),
        status: "failed",
        phase: "failed",
        ...failure,
        pid: null,
        completedAt,
        logFile: options.logFile ?? job.logFile ?? existing?.logFile ?? null
      }),
      {
        status: "failed",
        phase: "failed",
        pid: null,
        ...failure,
        completedAt
      }
    );
    throw error;
  }
}
