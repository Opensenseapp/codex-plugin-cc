import fs from "node:fs";
import process from "node:process";

import {
  finishedJobRecord,
  readJobRecords,
  resolveJobLogFile,
  upsertJob,
  withStateLock,
  writeJobFile
} from "./state.mjs";
import { classifyCodexError } from "./error-hints.mjs";
import { writeOutputFile } from "./output-file.mjs";
import { readProcessStartTime } from "./process.mjs";
import { appendErrorHint, renderStoredJobResult } from "./render.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

// Where a job's turn runs: { transport: "broker", endpoint, pid, pidStartedAt } for a
// shared app-server broker, or { transport: "direct" } for the job's own app-server.
function normalizeAppServer(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (value.transport === "direct") {
    return { transport: "direct" };
  }
  if (value.transport === "broker" && typeof value.endpoint === "string" && value.endpoint) {
    return {
      transport: "broker",
      endpoint: value.endpoint,
      pid: Number.isInteger(value.pid) ? value.pid : null,
      pidStartedAt: typeof value.pidStartedAt === "string" ? value.pidStartedAt : null
    };
  }
  return null;
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      appServer: normalizeAppServer(value.appServer),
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
    appServer: null,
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
  let lastAppServer = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };

    if (normalized.appServer && JSON.stringify(normalized.appServer) !== lastAppServer) {
      patch.appServer = normalized.appServer;
    }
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
        const records = readJobRecords(workspaceRoot, jobId);
        if (finishedJobRecord(records)) {
          return;
        }
        if (records.stored) {
          writeJobFile(workspaceRoot, jobId, { ...records.stored, ...patch });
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
    lastAppServer = patch.appServer ? JSON.stringify(patch.appServer) : lastAppServer;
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
// known Codex failure (see error-hints.mjs). The terminal error decides the hint; the
// other texts (earlier error notifications, stderr) only when it matches nothing.
export function describeJobFailure(errorMessage, texts = [errorMessage]) {
  const classified = classifyCodexError([errorMessage]) ?? classifyCodexError(texts);
  return {
    errorMessage: errorMessage ?? null,
    ...(classified ? { errorHint: classified.hint, errorKind: classified.kind } : {})
  };
}

// What a failed job's output file holds when Codex gave no output of its own: the same
// report `result` prints for it.
export function renderJobFailureOutput(job) {
  return renderStoredJobResult({ ...job, status: "failed" }, null, { showOutputFile: false });
}

// What a cancelled job's output file holds: the same report `result` prints for it.
export function renderJobCancelOutput(job) {
  return renderStoredJobResult({ ...job, status: "cancelled" }, null, { showOutputFile: false });
}

// Save a finished job's output to its --output file, if it has one. Returns the fields
// to record: the reason, when the file could not be written.
function saveJobOutput(job, content) {
  if (!job.outputFile) {
    return {};
  }
  const outputFileError = writeOutputFile(job.outputFile, typeof content === "function" ? content() : content);
  if (outputFileError) {
    appendLogLine(job.logFile, `Could not write the output file ${job.outputFile}: ${outputFileError}`);
    return { outputFileError };
  }
  return {};
}

function entryFromRecord(record) {
  const { request: _request, result: _result, rendered: _rendered, ...entry } = record;
  return entry;
}

// The one way a job is finished, by its runner, its worker, cancel or a status read
// that finds its worker gone. Under the state lock, decide(records) returns what to
// publish, or null to leave the job alone (most often: it has already finished). Its
// --output file is written first, still under the lock, and a write that fails is kept
// on the record as outputFileError; then the job file and its state.json entry are
// written. So whichever outcome wins is the only one that writes the file, and anyone
// who sees the job finished finds the file in place, or the reason it is missing.
//
// decide returns { record, output, entry }: record is the job file to write; output is
// the file's content (or a function giving it); entry is the state.json patch, a
// function that writes the entry itself, or omitted for the record read as an entry.
export function finishJob(workspaceRoot, jobId, decide) {
  return withStateLock(workspaceRoot, () => {
    const decision = decide(readJobRecords(workspaceRoot, jobId));
    if (!decision) {
      return null;
    }
    const saved = saveJobOutput(decision.record, decision.output);
    const record = { ...decision.record, ...saved };
    writeJobFile(workspaceRoot, jobId, record);
    if (typeof decision.entry === "function") {
      decision.entry(record, saved);
    } else {
      upsertJob(workspaceRoot, { ...(decision.entry ?? entryFromRecord(record)), ...saved, id: jobId });
    }
    return record;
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
  // Starting is decided under the state lock: a job finished in either of its records
  // (most often cancelled, or failed because its launcher died) is not run.
  withStateLock(job.workspaceRoot, () => {
    const finished = finishedJobRecord(readJobRecords(job.workspaceRoot, job.id));
    if (finished) {
      throw new JobAlreadyFinishedError({ ...finished, logFile: finished.logFile ?? runningRecord.logFile });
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
    // A failed run's JSON carries its error text beside the hint fields.
    const execution =
      completionStatus === "failed"
        ? { ...runnerExecution, ...failure, payload: { ...runnerExecution.payload, ...failure } }
        : { ...runnerExecution };
    delete execution.errorTexts;
    const completedAt = nowIso();
    const phase = completionStatus === "completed" ? "done" : "failed";
    // A job finished meanwhile (cancelled, most often) keeps that outcome and its file.
    finishJob(job.workspaceRoot, job.id, (records) =>
      finishedJobRecord(records)
        ? null
        : {
            record: {
              ...runningRecord,
              status: completionStatus,
              threadId: execution.threadId ?? null,
              turnId: execution.turnId ?? null,
              pid: null,
              phase,
              completedAt,
              ...failure,
              result: execution.payload,
              rendered: execution.rendered
            },
            output: () => appendErrorHint(execution.rendered, failure),
            entry: {
              status: completionStatus,
              threadId: execution.threadId ?? null,
              turnId: execution.turnId ?? null,
              summary: execution.summary,
              phase,
              pid: null,
              completedAt,
              ...failure
            }
          }
    );
    appendLogBlock(options.logFile ?? job.logFile ?? null, "Final output", execution.rendered);
    return execution;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const failure = describeJobFailure(errorMessage);
    const completedAt = nowIso();
    finishJob(job.workspaceRoot, job.id, (records) => {
      if (finishedJobRecord(records)) {
        return null;
      }
      const existing = records.stored;
      const record = {
        ...(existing ?? runningRecord),
        status: "failed",
        phase: "failed",
        ...failure,
        pid: null,
        completedAt,
        logFile: options.logFile ?? job.logFile ?? existing?.logFile ?? null
      };
      return {
        record,
        output: () => renderJobFailureOutput({ ...runningRecord, ...failure }),
        entry: { status: "failed", phase: "failed", pid: null, ...failure, completedAt }
      };
    });
    throw error;
  }
}
