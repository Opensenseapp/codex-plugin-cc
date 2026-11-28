#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
    buildPersistentTaskThreadName,
    DEFAULT_CONTINUE_PROMPT,
    findLatestTaskThread,
    getCodexAuthStatus,
    getCodexAvailability,
    getSessionRuntimeStatus,
    importExternalAgentSession,
    interruptAppServerTurn,
    parseStructuredOutput,
    readOutputSchema,
    runAppServerReview,
    runAppServerTurn
  } from "./lib/codex.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { normalizeCodexHomeEnv } from "./lib/codex-home.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { readTaskPrompt } from "./lib/task-prompt.mjs";
import { resolveOutputFile } from "./lib/output-file.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable, isSameProcess, probeRecordedProcess, readProcessStartTime, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  findJobInOtherWorkspaces,
  findJobInStateDir,
  finishedJobRecord,
  generateJobId,
  getConfig,
  isActiveJobStatus,
  isFullJobId,
  listJobs,
  pinWorkspaceStateDir,
  readJobFileIfPresent,
  readJobRecords,
  resolveJobLogFile,
  resolveStateDir,
  setConfig,
  upsertJob,
  withStateLock,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  overlayStoredJob,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import { classifyCodexError } from "./lib/error-hints.mjs";
import {
  appendLogLine,
  createJobLogFile,
  describeJobFailure,
  createJobProgressUpdater,
  finishJob,
  createJobRecord,
  createProgressReporter,
  JobAlreadyFinishedError,
  nowIso,
  renderJobCancelOutput,
  renderJobFailureOutput,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  appendErrorHint,
  renderNativeReviewResult,
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const DEFAULT_STATUS_STALL_MS = 600000;
// How `status <job-id> --wait` ends, and the exit code for each outcome.
const WAIT_EXIT_CODES = { completed: 0, failed: 1, cancelled: 1, timeout: 2, stalled: 3 };
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/codex-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>]",
      "  node scripts/codex-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [focus text]",
      "  node scripts/codex-companion.mjs task [--background] [--write] [--json] [--cwd <dir>] [--output <file>] [--resume-last|--resume|--fresh] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [--prompt-file <path>] [prompt]",
      "  node scripts/codex-companion.mjs transfer [--source <claude-jsonl>] [--json]",
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--json] [--cwd <dir>]",
      "  node scripts/codex-companion.mjs status <job-id> --wait [--timeout-ms <ms>] [--poll-interval-ms <ms>] [--stall-ms <ms>] [--json] [--cwd <dir>]",
      "  node scripts/codex-companion.mjs result [job-id] [--json] [--cwd <dir>]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--json] [--cwd <dir>]",
      "",
      "task --cwd <dir> runs Codex in the git checkout that contains <dir>, or in <dir> itself outside a",
      "checkout. With --write that is where Codex can write (besides its temporary folders); it can",
      "still read other paths given by absolute path. The prompt comes from the arguments,",
      "--prompt-file, or stdin.",
      "task --output <file> saves the final output to <file> when the job ends, failed and cancelled jobs",
      "included (the file then holds the error or the cancel). It is written once, by whatever finishes",
      "the job, before the job reads as finished; a write that fails is shown as outputFileError. The",
      "path must be absolute and outside the plugin's state folder; missing folders are created, and",
      "the file is written atomically with mode 0600. task --background --json prints one JSON object",
      "whose jobId field is the job id.",
      "",
      "Jobs belong to the workspace (git checkout or worktree) they were started in; --cwd <dir> picks",
      "another workspace than the current directory's. status, result and cancel given a full job id",
      "(such as task-mwzfxc11-a1b2c3) also find it in any other workspace, and say so on stderr. When",
      "more than one other workspace has that id, they list them and ask for --cwd instead of choosing.",
      "",
      "status <job-id> --wait waits for one job to finish; use it instead of a polling loop. It checks",
      "every --poll-interval-ms (default 2000, at least 100) and gives up after --timeout-ms (default",
      "240000), which bounds the whole wait, lock waits and process checks included. --timeout-ms 0",
      "checks once without waiting. A job whose worker has died counts as failed at once. It stops",
      "early, without changing the job, when the job's log has not grown for --stall-ms (default",
      "600000; 0 turns this off). With --json the snapshot carries waitOutcome (completed, failed,",
      "cancelled, timeout or stalled) and waitedMs.",
      "Exit codes: 0 completed; 1 failed, cancelled or an error; 2 timed out, still running; 3 stalled.",
      "",
      "cancel records the job as cancelled first, then interrupts its Codex turn on the app-server that",
      "runs it and stops its runner. It exits 0 once the cancel is recorded, even if the job finishes",
      "meanwhile, and 1 when the job had already finished or cannot be found.",
      "",
      "CODEX_COMPANION_APP_SERVER_ENDPOINT, when set, names the app-server broker every command uses.",
      "It is an override: a broker named this way is used as it is, without the check that passes over",
      "a broker holding an out-of-date login or the check that it is still the process recorded."
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh, max, ultra.`
    );
  }
  return normalized;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  // Don't cut a surrogate pair in half.
  return `${normalized.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/, "")}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `!codex login`.");
    nextSteps.push("If browser login is blocked, retry with `!codex login --device-auth` or `!codex login --with-api-key`.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex:review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/codex:review` target is not supported by the built-in reviewer. Retry with `/codex:adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

function parseWaitMs(value, fallback, name) {
  if (value == null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a number of milliseconds, got "${value}".`);
  }
  return parsed;
}

// When the job last showed signs of work: its log's last write, else its last update.
function lastJobActivityMs(job) {
  if (job.logFile) {
    try {
      return fs.statSync(job.logFile).mtimeMs;
    } catch {
      // No log yet.
    }
  }
  const updated = Date.parse(job.updatedAt ?? job.startedAt ?? job.createdAt ?? "");
  return Number.isFinite(updated) ? updated : null;
}

function finishedWaitOutcome(status) {
  return status === "completed" || status === "cancelled" ? status : "failed";
}

// --timeout-ms bounds the whole wait: every snapshot gets the deadline, so its lock
// wait and process checks fit in what is left, and the repair it would write is skipped
// once the budget is spent. 0 checks once and returns.
async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const startedAt = options.startedAt ?? Date.now();
  const timeoutMs = parseWaitMs(options.timeoutMs, DEFAULT_STATUS_WAIT_TIMEOUT_MS, "--timeout-ms");
  const pollIntervalMs = Math.max(100, parseWaitMs(options.pollIntervalMs, DEFAULT_STATUS_POLL_INTERVAL_MS, "--poll-interval-ms"));
  const stallMs = parseWaitMs(options.stallMs, DEFAULT_STATUS_STALL_MS, "--stall-ms");
  const deadline = startedAt + timeoutMs;
  // Each snapshot overlays the job file and checks the worker, so a job whose worker
  // died is already failed here.
  let snapshot = buildSingleJobSnapshot(cwd, reference, { deadline });
  let waitOutcome;
  let logIdleMs = null;

  for (;;) {
    const { job } = snapshot;
    if (!isActiveJobStatus(job.status)) {
      waitOutcome = finishedWaitOutcome(job.status);
      break;
    }
    const lastActivity = lastJobActivityMs(job);
    logIdleMs = lastActivity == null ? null : Math.max(0, Date.now() - lastActivity);
    if (stallMs > 0 && logIdleMs != null && logIdleMs >= stallMs) {
      waitOutcome = "stalled";
      break;
    }
    if (Date.now() >= deadline) {
      waitOutcome = "timeout";
      break;
    }
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, job.id, { deadline });
  }

  return {
    ...snapshot,
    waitOutcome,
    waitTimedOut: waitOutcome === "timeout",
    timeoutMs,
    stallMs,
    waitedMs: Date.now() - startedAt,
    ...(waitOutcome === "stalled" ? { logIdleMs } : {})
  };
}

// A full job id that is not in this workspace is looked up in the other workspaces'
// state, and the command then runs against the workspace it belongs to. Without a job
// id, or with a partial one, only the current workspace is used, as before. The current
// (or --cwd) workspace wins when it has the id, by its index entry or its job file; an
// id found in several other workspaces is refused rather than one picked.
function resolveJobWorkspace(cwd, reference) {
  if (!isFullJobId(reference)) {
    return cwd;
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const ownStateDir = resolveStateDir(workspaceRoot);
  if (findJobInStateDir(ownStateDir, reference)) {
    return cwd;
  }
  const matches = findJobInOtherWorkspaces(reference, { excludeStateDir: ownStateDir });
  if (matches.length === 0) {
    throw new Error(`No job ${reference} in any Codex workspace.`);
  }
  if (matches.length > 1) {
    const places = matches.map((match) => `  ${match.workspaceRoot ?? `(state ${match.stateDir})`}`);
    throw new Error(
      [`Job ${reference} is recorded in ${matches.length} workspaces:`, ...places, "Pass --cwd <workspace> to choose one."].join("\n")
    );
  }
  const [found] = matches;
  const target = found.workspaceRoot ?? found.stateDir;
  if (resolveStateDir(target) !== found.stateDir) {
    // The workspace was moved or removed, so its path no longer leads to its state.
    pinWorkspaceStateDir(target, found.stateDir);
  }
  process.stderr.write(`Job ${reference} belongs to another workspace: ${target}\n`);
  return target;
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex:status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}

// The error a run ended with: the turn's own terminal error first. Codex can send other
// error notifications before it (one per reconnect attempt); those stay in
// result.errorMessages, which the hint table also reads, and in the job log.
function terminalErrorMessage(result) {
  for (const text of [result.turn?.error?.message, result.error?.message, result.stderr]) {
    if (typeof text === "string" && text.trim()) {
      return text;
    }
  }
  return "";
}

// For a run that did not complete: its error text, verbatim, and every text the hint
// table should look at (runTrackedJob classifies them).
function describeRunFailure(result, failureMessage) {
  if (result.status === 0) {
    return {};
  }
  const errorMessage = String(failureMessage ?? "").trim() || null;
  return {
    errorMessage,
    errorTexts: [...(result.errorMessages ?? []), errorMessage, result.stderr]
  };
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      onProgress: request.onProgress
    });
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: firstMeaningfulLine(result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label,
      ...describeRunFailure(result, terminalErrorMessage(result))
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    onProgress: request.onProgress
  });
  const failureMessage =
    terminalErrorMessage(result).trim() ||
    (result.status === 0
      ? ""
      : `Codex turn ended with status ${result.turn?.status ?? result.status} before returning a final review verdict.`);
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage
  });
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      error: failureMessage || null,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary: parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label,
    ...describeRunFailure(result, failureMessage)
  };
}


async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeThreadId = null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: request.write ? "workspace-write" : "read-only",
    onProgress: request.onProgress,
    persistThread: true,
    threadName: resumeThreadId ? null : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = terminalErrorMessage(result);
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered,
    summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write),
    ...describeRunFailure(result, failureMessage)
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const title = resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  const saved = payload.outputFile ? ` Its output will be saved to ${payload.outputFile}.` : "";
  return `${payload.title} started in the background as ${payload.jobId}. Check /codex:status ${payload.jobId} for progress.${saved}\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, outputFile = null }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write,
    ...(outputFile ? { outputFile } : {})
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write, outputFile = null) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write,
    outputFile
  });
}

function buildTaskRequest({ cwd, model, effort, prompt, write, resumeLast, jobId }) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    resumeLast,
    jobId
  };
}

function renderTransferResult(payload) {
  const lines = [
    "Transferred the Claude session into a Codex thread with visible turn history.",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = resolveClaudeSessionPath(cwd, {
    source: options.source
  });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : appendErrorHint(execution.rendered, execution), options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  // A spawn failure is reported as an 'error' event; without a listener it would crash
  // this process after the launch was already reported.
  child.on("error", () => {});
  child.unref();
  return child;
}

// Mark a background job failed in its job file, state.json and log, unless it already
// finished. A worker that dies before running its job would otherwise leave it queued.
// Its --output file is written before the failure is published (finishJob).
function recordWorkerFailure(workspaceRoot, jobId, message) {
  const failed = finishJob(workspaceRoot, jobId, (records) => {
    if (finishedJobRecord(records)) {
      return null;
    }
    const existing = records.stored;
    const record = {
      ...(existing ?? { id: jobId, kind: "task", jobClass: "task", title: "Codex Task", workspaceRoot }),
      status: "failed",
      phase: "failed",
      pid: null,
      ...describeJobFailure(message),
      completedAt: nowIso(),
      logFile: existing?.logFile ?? resolveJobLogFile(workspaceRoot, jobId)
    };
    return { record, output: () => renderJobFailureOutput({ ...record, outputFile: null }) };
  });
  if (failed) {
    appendLogLine(failed.logFile, `Background worker failed: ${message}`);
  }
}

// The worker reads this record when it starts, so the record is written first and the
// worker spawned after. The record names this launcher (pid and start time): until a
// worker is on record, the launcher's life is the job's launch lease, so a slow worker
// is not taken for a dead one while its launcher still runs. The worker records its own
// pid when it starts the job; the pid recorded here (so cancel can stop a worker that
// has not got that far) is only added while the job is still queued without one, so it
// never overwrites what the worker wrote meanwhile.
function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: null,
    pidStartedAt: null,
    launcherPid: process.pid,
    launcherPidStartedAt: readProcessStartTime(process.pid),
    logFile,
    request
  };
  const { request: _request, ...queuedEntry } = queuedRecord;
  withStateLock(job.workspaceRoot, () => {
    writeJobFile(job.workspaceRoot, job.id, queuedRecord);
    upsertJob(job.workspaceRoot, queuedEntry);
  });

  const child = spawnDetachedTaskWorker(cwd, job.id);
  if (!child.pid) {
    recordWorkerFailure(job.workspaceRoot, job.id, "Could not start the background worker process.");
    throw new Error(`Could not start the background worker for ${job.id}.`);
  }

  const pidStartedAt = readProcessStartTime(child.pid);
  withStateLock(job.workspaceRoot, () => {
    const records = readJobRecords(job.workspaceRoot, job.id);
    const latest = records.stored;
    if (finishedJobRecord(records) || latest?.status !== "queued" || latest.pid) {
      return;
    }
    writeJobFile(job.workspaceRoot, job.id, { ...latest, pid: child.pid, pidStartedAt });
    upsertJob(job.workspaceRoot, { id: job.id, pid: child.pid, pidStartedAt });
  });

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile,
      ...(job.outputFile ? { outputFile: job.outputFile } : {})
    },
    logFile
  };
}

// Apply an explicit --turn-timeout-ms for a foreground command (codex.mjs reads
// CODEX_TURN_TIMEOUT_MS at call time; its default is 10 minutes). The fork sets
// no shorter foreground default: rescue runs give their Bash call 10 minutes, and
// a 110 s cap would cut ordinary Codex tasks short. Only call this on a
// foreground path: a detached background worker inherits the parent env.
function applyTurnTimeoutOption(options) {
  const explicit = Number(options["turn-timeout-ms"]);
  if (Number.isFinite(explicit) && explicit > 0) {
    process.env.CODEX_TURN_TIMEOUT_MS = String(explicit);
  }
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "cwd", "turn-timeout-ms"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  if (!options.background) {
    applyTurnTimeoutOption(options);
  }
  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        base: options.base,
        scope: options.scope,
        model,
        focusText,
        reviewName: config.reviewName,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "turn-timeout-ms", "output"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background"],
    aliasMap: {
      m: "model"
    }
  });

  // Checked first, so a bad path is refused before any work starts.
  const outputFile = resolveOutputFile(options.output);
  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast
  });

  if (options.background) {
    ensureCodexAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);

    const job = buildTaskJob(workspaceRoot, taskMetadata, write, outputFile);
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      resumeLast,
      jobId: job.id
    });
    const { payload } = enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  // Foreground path only; the background branch returned above.
  applyTurnTimeoutOption(options);

  const job = buildTaskJob(workspaceRoot, taskMetadata, write, outputFile);
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        jobId: job.id,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source
  });
  outputCommandResult(payload, rendered, options.json);
}

const WORKER_JOB_FILE_WAIT_MS = 5000;

// The launcher writes the job file before spawning the worker; the short wait only covers
// a launcher from an older version, or a slow file system.
async function waitForStoredJob(workspaceRoot, jobId) {
  const deadline = Date.now() + WORKER_JOB_FILE_WAIT_MS;
  for (;;) {
    const storedJob = readJobFileIfPresent(workspaceRoot, jobId);
    if (storedJob || Date.now() >= deadline) {
      return storedJob;
    }
    await sleep(100);
  }
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  const jobId = options["job-id"];
  if (!jobId) {
    throw new Error("Missing required --job-id for task-worker.");
  }
  if (!isFullJobId(jobId)) {
    throw new Error(`Invalid job id for task-worker: ${jobId}.`);
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  // Nobody sees this process's stderr (it is detached with stdio ignored), so any
  // failure is written to the job itself.
  try {
    const storedJob = await waitForStoredJob(workspaceRoot, jobId);
    if (!storedJob) {
      throw new Error(`No stored job found for ${jobId}.`);
    }

    const request = storedJob.request;
    if (!request || typeof request !== "object") {
      throw new Error(`Stored job ${jobId} is missing its task request payload.`);
    }

    const { logFile, progress } = createTrackedProgress(
      {
        ...storedJob,
        workspaceRoot
      },
      {
        logFile: storedJob.logFile ?? null
      }
    );
    await runTrackedJob(
      {
        ...storedJob,
        workspaceRoot,
        logFile
      },
      () =>
        executeTaskRun({
          ...request,
          onProgress: progress
        }),
      { logFile }
    );
  } catch (error) {
    if (error instanceof JobAlreadyFinishedError) {
      appendLogLine(error.job.logFile, error.message);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    try {
      recordWorkerFailure(workspaceRoot, jobId, message);
    } catch {
      // Keep the original error.
    }
    throw error;
  }
}

async function handleStatus(argv) {
  const startedAt = Date.now();
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms", "stall-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const reference = positionals[0] ?? "";
  const cwd = resolveJobWorkspace(resolveCommandCwd(options), reference);
  if (reference) {
    if (!options.wait) {
      const snapshot = buildSingleJobSnapshot(cwd, reference);
      outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
      return;
    }
    const snapshot = await waitForSingleJobSnapshot(cwd, reference, {
      startedAt,
      timeoutMs: options["timeout-ms"],
      pollIntervalMs: options["poll-interval-ms"],
      stallMs: options["stall-ms"]
    });
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job, { wait: snapshot }), options.json);
    process.exitCode = WAIT_EXIT_CODES[snapshot.waitOutcome] ?? 1;
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const reference = positionals[0] ?? "";
  const cwd = resolveJobWorkspace(resolveCommandCwd(options), reference);
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob,
    workspaceRoot
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

// Interrupt a cancelled job's Codex turn where it runs. A job records the app-server its
// turn started on: a broker is asked only while it is still the process recorded, since
// a newer broker (after a login change replaced it) does not know the turn; a job's own
// app-server stops with its runner. A job from before this was recorded keeps the old
// behaviour, the broker recorded now.
async function interruptCancelledTurn(cwd, job) {
  const threadId = job.threadId ?? null;
  const turnId = job.turnId ?? null;
  const appServer = job.appServer ?? null;
  if (!threadId || !turnId) {
    return { attempted: false, interrupted: false, detail: "missing threadId or turnId" };
  }
  if (appServer?.transport === "direct") {
    return { attempted: false, interrupted: false, detail: "the turn runs in the job's own app-server, which stops with its runner" };
  }
  if (appServer?.transport === "broker" && appServer.endpoint) {
    if (appServer.pid && probeRecordedProcess(appServer.pid, appServer.pidStartedAt ?? null) === "gone") {
      return { attempted: false, interrupted: false, detail: "the shared app-server that ran the turn has exited" };
    }
    return interruptAppServerTurn(cwd, { threadId, turnId, brokerEndpoint: appServer.endpoint, skipAvailabilityCheck: true });
  }
  return interruptAppServerTurn(cwd, { threadId, turnId });
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const reference = positionals[0] ?? "";
  const cwd = resolveJobWorkspace(resolveCommandCwd(options), reference);
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });

  // The cancel is decided and recorded first, under the state lock, from what is on
  // disk then, before anything is interrupted or signalled. A reader that then sees the
  // runner die finds the job cancelled, never failed, and a runner that finishes
  // meanwhile leaves the cancel in place. Its --output file gets the cancelled outcome,
  // written before the cancel is published (finishJob), and the runner leaves it alone.
  const decision = {};
  const cancelledRecord = finishJob(workspaceRoot, job.id, (records) => {
    const finished = finishedJobRecord(records);
    if (finished) {
      decision.finished = finished;
      return null;
    }
    const current = overlayStoredJob(records.entry ?? job, records.stored);
    const completedAt = nowIso();
    const cancelled = {
      status: "cancelled",
      phase: "cancelled",
      pid: null,
      errorMessage: "Cancelled by user.",
      completedAt,
      cancelledAt: completedAt
    };
    decision.target = current;
    decision.cancelled = cancelled;
    const record = { ...(records.stored ?? current), ...cancelled };
    return {
      record,
      output: () => renderJobCancelOutput({ ...record, outputFile: null }),
      // Without an entry, the record read as one is added.
      entry: records.entry ? cancelled : undefined
    };
  });
  if (decision.finished) {
    throw new Error(`Job ${job.id} is already ${decision.finished.status}; there is nothing to cancel.`);
  }

  // Outside the lock: an interrupt can take seconds, and nothing below changes the record.
  const target = decision.target;
  appendLogLine(target.logFile, "Cancelled by user.");
  const interrupt = await interruptCancelledTurn(cwd, target);
  if (interrupt.attempted) {
    appendLogLine(
      target.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${target.turnId} on ${target.threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  // Signal the runner only while its pid still names the process that was recorded. The
  // cancel is already recorded, so a runner that cannot be signalled is reported, and the
  // command still succeeds: whatever the runner finishes with, the job stays cancelled.
  let runnerSignalError = null;
  try {
    if (isSameProcess(target.pid, target.pidStartedAt)) {
      terminateProcessTree(target.pid);
    }
  } catch (error) {
    runnerSignalError = error instanceof Error ? error.message : String(error);
    appendLogLine(target.logFile, `Could not stop the runner (pid ${target.pid}): ${runnerSignalError}`);
    process.stderr.write(`Job ${job.id} is cancelled, but its runner (pid ${target.pid}) could not be stopped: ${runnerSignalError}\n`);
  }

  const nextJob = { ...target, ...decision.cancelled };
  const payload = {
    jobId: job.id,
    status: "cancelled",
    workspaceRoot,
    title: target.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted,
    ...(runnerSignalError ? { runnerSignalError } : {}),
    ...(cancelledRecord?.outputFile ? { outputFile: cancelledRecord.outputFile } : {}),
    ...(cancelledRecord?.outputFileError ? { outputFileError: cancelledRecord.outputFileError } : {})
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
}

async function main() {
  // Before anything reads it or starts a child: see normalizeCodexHomeEnv.
  normalizeCodexHomeEnv();
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  const classified = classifyCodexError([message]);
  if (classified) {
    process.stderr.write(`Hint: ${classified.hint}\n`);
  }
  process.exitCode = 1;
});
