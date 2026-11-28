import fs from "node:fs";

import { getSessionRuntimeStatus } from "./codex.mjs";
import {
  getConfig,
  isActiveJobStatus,
  isFullJobId,
  isTerminalJobStatus,
  listJobs,
  readJobFile,
  readJobFileIfPresent,
  resolveJobFile,
  updateState,
  withStateLock
} from "./state.mjs";
import { probeRecordedProcess } from "./process.mjs";
import { appendLogLine, finishJob, nowIso, renderJobFailureOutput, SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_MAX_STATUS_JOBS = 8;
export const DEFAULT_MAX_PROGRESS_LINES = 4;
export const QUEUED_GRACE_ENV = "CODEX_COMPANION_QUEUED_GRACE_MS";
const DEFAULT_QUEUED_GRACE_MS = 60000;

// Lifecycle fields a per-job file may carry newer values for than its state.json entry.
const STORED_LIFECYCLE_FIELDS = [
  "status",
  "phase",
  "pid",
  "pidStartedAt",
  "launcherPid",
  "launcherPidStartedAt",
  "appServer",
  "threadId",
  "turnId",
  "startedAt",
  "completedAt",
  "cancelledAt",
  "errorMessage",
  "errorHint",
  "errorKind",
  "outputFileError",
  "logFile",
  "updatedAt"
];

function lifecycleRank(status) {
  if (status === "queued") {
    return 0;
  }
  if (status === "running") {
    return 1;
  }
  return isTerminalJobStatus(status) ? 2 : -1;
}

function timestampOf(value) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

// The per-job file is written before state.json and holds the result, so it is the
// better record of where a job is: take its lifecycle fields when it is further along
// (queued < running < finished), or at the same stage but written later. A finished
// state.json entry is final and is left as it is.
export function overlayStoredJob(entry, stored) {
  if (!stored || typeof stored !== "object" || (stored.id && stored.id !== entry.id)) {
    return entry;
  }
  if (isTerminalJobStatus(entry.status)) {
    return entry;
  }
  const entryRank = lifecycleRank(entry.status);
  const storedRank = lifecycleRank(stored.status);
  if (storedRank < 0) {
    return entry;
  }
  const newer =
    storedRank > entryRank || (storedRank === entryRank && timestampOf(stored.updatedAt) > timestampOf(entry.updatedAt));
  if (!newer) {
    return entry;
  }
  const merged = { ...entry };
  let changed = false;
  for (const key of STORED_LIFECYCLE_FIELDS) {
    if (!(key in stored) || (key === "updatedAt" && !stored.updatedAt)) {
      continue;
    }
    changed ||= key !== "updatedAt" && JSON.stringify(stored[key]) !== JSON.stringify(entry[key]);
    merged[key] = stored[key];
  }
  return changed ? merged : entry;
}

function queuedGraceMs(env = process.env) {
  const raw = env[QUEUED_GRACE_ENV];
  const value = raw == null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_QUEUED_GRACE_MS;
}

function isGone(pid, startedAt, options) {
  return probeRecordedProcess(pid, startedAt ?? null, { deadline: options.deadline }) === "gone";
}

// Why an unfinished job can no longer finish, or null while it still can. Only positive
// evidence counts: the recorded worker is gone, or, before any worker was recorded, the
// process that launched it is gone. A live process, or one whose state cannot be told
// (ps failing or denied, an unexpected kill error), is never taken for a dead one, and
// a job's age alone never fails it while a worker or launcher is on record.
function assessJobLiveness(job, options) {
  if (job.status === "queued") {
    if (job.pid) {
      return isGone(job.pid, job.pidStartedAt, options)
        ? `Background worker never started: its process (pid ${job.pid}) exited before it began the job.`
        : null;
    }
    if (job.launcherPid) {
      // The launcher records the worker before it exits, and the worker records itself
      // when it starts, under the same lock this decision is made under. A launcher gone
      // with no worker on record means no worker will take the job; one that starts
      // later finds it failed and does not run it.
      return isGone(job.launcherPid, job.launcherPidStartedAt, options)
        ? `Background worker never started: the process that launched it (pid ${job.launcherPid}) exited without recording a worker.`
        : null;
    }
    // A queued record that names no process at all (1.1.0 wrote one when its spawn
    // failed): nothing can take it, and its age is the only evidence.
    const graceMs = queuedGraceMs(options.env);
    const queuedAt = timestampOf(job.createdAt ?? job.updatedAt);
    return Number.isFinite(queuedAt) && Date.now() - queuedAt > graceMs
      ? `Background worker never started: no worker took the job within ${Math.round(graceMs / 1000)} s of queueing.`
      : null;
  }
  if (job.status === "running" && job.pid) {
    return isGone(job.pid, job.pidStartedAt, options)
      ? `Worker exited without finishing: its process (pid ${job.pid}) is gone.`
      : null;
  }
  return null;
}

function currentJobView(workspaceRoot, entry, options) {
  const stored = readJobFileIfPresent(workspaceRoot, entry.id);
  const job = overlayStoredJob(entry, stored);
  if (!options.reconcile || !isActiveJobStatus(job.status)) {
    return { job, stored };
  }
  const reason = assessJobLiveness(job, options);
  if (!reason) {
    return { job, stored };
  }
  return {
    job: { ...job, status: "failed", phase: "failed", pid: null, errorMessage: reason, completedAt: nowIso(), updatedAt: nowIso() },
    stored,
    reconciled: reason
  };
}

function repairStateEntry(workspaceRoot, job) {
  updateState(workspaceRoot, (state) => {
    const index = state.jobs.findIndex((candidate) => candidate.id === job.id);
    if (index === -1) {
      // A job known only by its job file: the file was repaired, and reads carry it.
      return;
    }
    const next = { ...state.jobs[index] };
    for (const key of STORED_LIFECYCLE_FIELDS) {
      if (key in job) {
        next[key] = job[key];
      }
    }
    state.jobs[index] = next;
  });
}

// Write a changed view back, and return the job as it now reads. A job found dead is
// finished through finishJob: the worker died before it could write the job's --output
// file, so that is written first, and a write error is kept on the job.
function persistJobView(workspaceRoot, view) {
  if (!view.reconciled) {
    repairStateEntry(workspaceRoot, view.job);
    return view.job;
  }
  const { job, stored } = view;
  let saved = {};
  const record = {
    ...(stored ?? job),
    status: job.status,
    phase: job.phase,
    pid: null,
    errorMessage: job.errorMessage,
    completedAt: job.completedAt
  };
  finishJob(workspaceRoot, job.id, () => ({
    record: { ...record, outputFile: stored?.outputFile ?? job.outputFile },
    output: () => renderJobFailureOutput({ ...(stored ?? {}), ...job, outputFile: null }),
    entry: (_record, fields) => {
      saved = fields;
      repairStateEntry(workspaceRoot, { ...job, ...fields });
    }
  }));
  appendLogLine(job.logFile, `Marked failed: ${view.reconciled}`);
  return { ...job, ...saved };
}

// A job file read as an index entry: what state.json would hold for it.
function entryFromJobFile(stored) {
  const { request: _request, result: _result, rendered: _rendered, ...entry } = stored;
  return entry;
}

// The index entry of a job, or, for a job known only by its job file (its entry was
// lost, or pruned while the file stayed), the job file read as one.
function findJobEntry(workspaceRoot, jobId) {
  const entry = listJobs(workspaceRoot).find((candidate) => candidate.id === jobId);
  if (entry) {
    return entry;
  }
  const stored = readJobFileIfPresent(workspaceRoot, jobId);
  return stored?.id === jobId ? entryFromJobFile(stored) : null;
}

// The index entries a reference is matched against. A full job id with no entry is
// looked up by its job file too, so a job the lookup found is also the job selected.
function listJobEntries(workspaceRoot, reference) {
  const jobs = listJobs(workspaceRoot);
  if (isFullJobId(reference) && !jobs.some((job) => job.id === reference)) {
    const fileOnly = findJobEntry(workspaceRoot, reference);
    if (fileOnly) {
      jobs.push(fileOnly);
    }
  }
  return jobs;
}

// An unfinished state.json entry is checked against its job file and, when reconciling,
// against its recorded process. A change is recomputed under the state lock from what
// is on disk then, and written back: a worker writes its finished record before it
// exits and needs the same lock to do so, so a worker found gone here cannot finish later.
// With options.deadline (an absolute Date.now() value), the process checks and the lock
// wait fit in what is left of it, and the write-back, which only saves later readers the
// same work, is skipped once it is spent; the view returned is the same either way.
function refreshJob(workspaceRoot, entry, options) {
  if (!isActiveJobStatus(entry.status)) {
    return entry;
  }
  const view = currentJobView(workspaceRoot, entry, options);
  if (view.job === entry) {
    return entry;
  }
  const lockTimeoutMs = options.deadline == null ? undefined : Math.floor(options.deadline - Date.now());
  if (lockTimeoutMs != null && lockTimeoutMs <= 0) {
    return view.job;
  }
  try {
    return withStateLock(
      workspaceRoot,
      () => {
        const latest = findJobEntry(workspaceRoot, entry.id);
        if (!latest) {
          return view.job;
        }
        if (!isActiveJobStatus(latest.status)) {
          return latest;
        }
        const next = currentJobView(workspaceRoot, latest, options);
        return next.job !== latest ? persistJobView(workspaceRoot, next) : next.job;
      },
      { timeoutMs: lockTimeoutMs }
    );
  } catch {
    // Reading must still work when the repair cannot be written.
    return view.job;
  }
}

// The jobs of a workspace as status, result, cancel and wait should see them. With
// reconcile, a queued or running job whose worker is gone is marked failed.
export function loadTrackedJobs(workspaceRoot, options = {}) {
  return listJobs(workspaceRoot).map((entry) => refreshJob(workspaceRoot, entry, options));
}

// One job, by reference, as loadTrackedJobs would show it. Only the job selected is
// checked and repaired, never the rest of the index.
function loadTrackedJob(workspaceRoot, reference, options = {}) {
  const selected = matchJobReference(sortJobsNewestFirst(listJobEntries(workspaceRoot, reference)), reference);
  return selected ? refreshJob(workspaceRoot, selected, options) : null;
}

export function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

function getCurrentSessionId(options = {}) {
  return options.env?.[SESSION_ID_ENV] ?? process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentSession(jobs, options = {}) {
  const sessionId = getCurrentSessionId(options);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function getJobTypeLabel(job) {
  if (typeof job.kindLabel === "string" && job.kindLabel) {
    return job.kindLabel;
  }
  if (job.kind === "adversarial-review") {
    return "adversarial-review";
  }
  if (job.jobClass === "review") {
    return "review";
  }
  if (job.jobClass === "task") {
    return "rescue";
  }
  if (job.kind === "review") {
    return "review";
  }
  if (job.kind === "task") {
    return "rescue";
  }
  return "job";
}

function stripLogPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "").trim();
}

function isProgressBlockTitle(line) {
  return (
    ["Final output", "Assistant message", "Reasoning summary", "Review output"].includes(line) ||
    /^Subagent .+ message$/.test(line) ||
    /^Subagent .+ reasoning summary$/.test(line)
  );
}

export function readJobProgressPreview(logFile, maxLines = DEFAULT_MAX_PROGRESS_LINES) {
  if (!logFile || !fs.existsSync(logFile)) {
    return [];
  }

  const lines = fs
    .readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => line.startsWith("["))
    .map(stripLogPrefix)
    .filter((line) => line && !isProgressBlockTitle(line));

  return lines.slice(-maxLines);
}

function formatElapsedDuration(startValue, endValue = null) {
  const start = Date.parse(startValue ?? "");
  if (!Number.isFinite(start)) {
    return null;
  }

  const end = endValue ? Date.parse(endValue) : Date.now();
  if (!Number.isFinite(end) || end < start) {
    return null;
  }

  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function looksLikeVerificationCommand(line) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    line
  );
}

function inferLegacyJobPhase(job, progressPreview = []) {
  switch (job.status) {
    case "queued":
      return "queued";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    case "completed":
      return "done";
    default:
      break;
  }

  for (let index = progressPreview.length - 1; index >= 0; index -= 1) {
    const line = progressPreview[index].toLowerCase();
    if (line.startsWith("starting codex") || line.startsWith("thread ready") || line.startsWith("turn started")) {
      return "starting";
    }
    if (line.startsWith("reviewer started") || line.includes("review mode")) {
      return "reviewing";
    }
    if (line.startsWith("searching:") || line.startsWith("calling ") || line.startsWith("running tool:")) {
      return "investigating";
    }
    if (line.startsWith("starting collaboration tool:")) {
      return "investigating";
    }
    if (line.startsWith("running command:")) {
      return looksLikeVerificationCommand(line)
        ? "verifying"
        : job.jobClass === "review"
          ? "reviewing"
          : "investigating";
    }
    if (line.startsWith("command completed:")) {
      return looksLikeVerificationCommand(line) ? "verifying" : "running";
    }
    if (line.startsWith("applying ") || line.startsWith("file changes ")) {
      return "editing";
    }
    if (line.startsWith("turn completed")) {
      return "finalizing";
    }
    if (line.startsWith("codex error:") || line.startsWith("failed:")) {
      return "failed";
    }
  }

  return job.jobClass === "review" ? "reviewing" : "running";
}

export function enrichJob(job, options = {}) {
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const enriched = {
    ...job,
    kindLabel: getJobTypeLabel(job),
    progressPreview:
      job.status === "queued" || job.status === "running" || job.status === "failed"
        ? readJobProgressPreview(job.logFile, maxProgressLines)
        : [],
    elapsed: formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? null),
    duration:
      job.status === "completed" || job.status === "failed" || job.status === "cancelled"
        ? formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? job.updatedAt)
        : null
  };

  return {
    ...enriched,
    phase: enriched.phase ?? inferLegacyJobPhase(enriched, enriched.progressPreview)
  };
}

export function readStoredJob(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

function matchJobReference(jobs, reference, predicate = () => true) {
  const filtered = jobs.filter(predicate);
  if (!reference) {
    return filtered[0] ?? null;
  }

  const exact = filtered.find((job) => job.id === reference);
  if (exact) {
    return exact;
  }

  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }
  if (prefixMatches.length > 1) {
    throw new Error(`Job reference "${reference}" is ambiguous. Use a longer job id.`);
  }

  throw new Error(`No job found for "${reference}". Run /codex:status to list known jobs.`);
}

export function buildStatusSnapshot(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(loadTrackedJobs(workspaceRoot, { reconcile: true, env: options.env }), options));
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_STATUS_JOBS;
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;

  const running = jobs
    .filter((job) => job.status === "queued" || job.status === "running")
    .map((job) => enrichJob(job, { maxProgressLines }));

  const latestFinishedRaw = jobs.find((job) => job.status !== "queued" && job.status !== "running") ?? null;
  const latestFinished = latestFinishedRaw ? enrichJob(latestFinishedRaw, { maxProgressLines }) : null;

  const recent = (options.all ? jobs : jobs.slice(0, maxJobs))
    .filter((job) => job.status !== "queued" && job.status !== "running" && job.id !== latestFinished?.id)
    .map((job) => enrichJob(job, { maxProgressLines }));

  return {
    workspaceRoot,
    config,
    sessionRuntime: getSessionRuntimeStatus(options.env, workspaceRoot),
    running,
    latestFinished,
    recent,
    needsReview: Boolean(config.stopReviewGate)
  };
}

export function buildSingleJobSnapshot(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const selected = loadTrackedJob(workspaceRoot, reference, { reconcile: true, env: options.env, deadline: options.deadline });
  if (!selected) {
    throw new Error(`No job found for "${reference}". Run /codex:status to inspect known jobs.`);
  }

  return {
    workspaceRoot,
    job: enrichJob(selected, { maxProgressLines: options.maxProgressLines })
  };
}

export function resolveResultJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);

  if (reference) {
    const selected = loadTrackedJob(workspaceRoot, reference, { reconcile: true, env: options.env });
    if (selected.status === "queued" || selected.status === "running") {
      throw new Error(`Job ${selected.id} is still ${selected.status}. Check /codex:status and try again once it finishes.`);
    }
    return { workspaceRoot, job: selected };
  }

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(loadTrackedJobs(workspaceRoot, { reconcile: true, env: options.env })));
  const selected = matchJobReference(
    jobs,
    reference,
    (job) => job.status === "completed" || job.status === "failed" || job.status === "cancelled"
  );

  if (selected) {
    return { workspaceRoot, job: selected };
  }

  const active = matchJobReference(jobs, reference, (job) => job.status === "queued" || job.status === "running");
  if (active) {
    throw new Error(`Job ${active.id} is still ${active.status}. Check /codex:status and try again once it finishes.`);
  }

  throw new Error("No finished Codex jobs found for this repository yet.");
}

export function resolveCancelableJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);

  if (reference) {
    const entries = sortJobsNewestFirst(listJobEntries(workspaceRoot, reference));
    const finished = entries.find((job) => job.id === reference && !isActiveJobStatus(job.status));
    if (finished) {
      throw new Error(`Job ${finished.id} is already ${finished.status}; there is nothing to cancel.`);
    }
    const candidate = matchJobReference(
      entries.filter((job) => isActiveJobStatus(job.status)),
      reference
    );
    // The job file can be further along than the entry; the cancel itself decides
    // under the state lock.
    return { workspaceRoot, job: refreshJob(workspaceRoot, candidate, {}) };
  }

  const jobs = sortJobsNewestFirst(loadTrackedJobs(workspaceRoot));
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");

  const sessionScopedActiveJobs = filterJobsForCurrentSession(activeJobs, options);

  if (sessionScopedActiveJobs.length === 1) {
    return { workspaceRoot, job: sessionScopedActiveJobs[0] };
  }
  if (sessionScopedActiveJobs.length > 1) {
    throw new Error("Multiple Codex jobs are active. Pass a job id to /codex:cancel.");
  }

  if (getCurrentSessionId(options)) {
    throw new Error("No active Codex jobs to cancel for this session.");
  }

  throw new Error("No active Codex jobs to cancel.");
}
