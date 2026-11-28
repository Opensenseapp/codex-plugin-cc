// Actionable hints for Codex failures that sessions kept misreading.
//
// Evidence from a week of use: four failure messages were misdiagnosed or retried
// pointlessly. "model is not supported when using Codex with a ChatGPT account" fails the
// same way for every model (an account or plan problem); "access token could not be
// refreshed" came from a shared app-server that still held the login from before
// `codex login`; "flagged for possible cybersecurity risk" is a policy refusal that the
// same wording hits again; and "Reconnecting... 5/5" is a thread that never connected,
// which one retry usually fixes. A job that fails with one of them now carries an
// `errorHint` beside its verbatim error text.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, run } from "./helpers.mjs";
import * as errorHints from "../plugins/codex/scripts/lib/error-hints.mjs";
import { describeJobFailure } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

const { classifyCodexError, ERROR_HINTS } = errorHints;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

const MODEL_UNSUPPORTED = "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.";
const STALE_LOGIN =
  "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.";
const POLICY = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
const RECONNECTS = [1, 2, 3, 4, 5].map((attempt) => `Reconnecting... ${attempt}/5`);

function shortTempDir(prefix) {
  return fs.mkdtempSync(path.join("/tmp", prefix));
}

function fixture(behavior, errors, extra = {}) {
  const binDir = shortTempDir("cxh-bin-");
  installFakeCodex(binDir, behavior);
  const env = buildEnv(binDir);
  for (const name of ["CODEX_COMPANION_APP_SERVER_ENDPOINT", "CODEX_COMPANION_SESSION_ID", "CODEX_TURN_TIMEOUT_MS", "CLAUDE_ENV_FILE"]) {
    delete env[name];
  }
  return {
    ...env,
    TMPDIR: shortTempDir("cxh-tmp-"),
    CLAUDE_PLUGIN_DATA: shortTempDir("cxh-data-"),
    CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "1000",
    FAKE_CODEX_ERRORS: JSON.stringify(errors),
    ...extra
  };
}

function makeRepo() {
  const repo = shortTempDir("cxh-repo-");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function companion(args, { cwd, env }) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: "utf8" });
}

function companionJson(args, options) {
  const result = companion([...args, "--json"], options);
  return { ...result, payload: JSON.parse(result.stdout) };
}

function latestJob(repo, env) {
  const status = companionJson(["status", "--all"], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  return status.payload.latestFinished;
}

test("one table holds the four known failures, and classification picks the matching hint", () => {
  assert.deepEqual(
    ERROR_HINTS.map((entry) => entry.kind),
    ["account-plan", "stale-login", "policy-refusal", "never-connected"]
  );
  for (const entry of ERROR_HINTS) {
    assert.ok(entry.pattern instanceof RegExp, `${entry.kind} needs a pattern`);
    assert.ok(entry.hint.length > 20, `${entry.kind} needs a hint`);
  }
  assert.equal(classifyCodexError([MODEL_UNSUPPORTED]).kind, "account-plan");
  assert.match(classifyCodexError([MODEL_UNSUPPORTED]).hint, /switching models won't help.*codex login.*plan/i);
  assert.equal(classifyCodexError([STALE_LOGIN]).kind, "stale-login");
  assert.match(classifyCodexError([STALE_LOGIN]).hint, /old login.*next job starts a fresh one/i);
  assert.equal(classifyCodexError([POLICY]).kind, "policy-refusal");
  assert.match(classifyCodexError([POLICY]).hint, /same wording fails again.*correctness or completeness/i);
  assert.equal(classifyCodexError(["noise", "Reconnecting... 5/5", "stream disconnected"]).kind, "never-connected");
  assert.match(classifyCodexError(["Reconnecting... 5/5"]).hint, /never connected.*retry once/i);
  // Fewer than five reconnects is Codex recovering, not a thread that never connected.
  assert.equal(classifyCodexError(["Reconnecting... 2/5"]), null);
  assert.equal(classifyCodexError(["Something else broke."]), null);
  assert.equal(classifyCodexError([null, undefined, ""]), null);
});

test("a foreground task that fails with a known error prints the error verbatim with its hint, and stores both", () => {
  const env = fixture("turn-error", [MODEL_UNSUPPORTED]);
  const repo = makeRepo();

  const result = companion(["task", "fix the flaky test"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  assert.ok(result.stdout.includes(MODEL_UNSUPPORTED), result.stdout);
  assert.match(result.stdout, /^Hint: Account or subscription problem/m);

  const job = latestJob(repo, env);
  assert.equal(job.status, "failed");
  assert.equal(job.errorKind, "account-plan");
  assert.match(job.errorHint, /switching models won't help/);
  assert.equal(job.errorMessage, MODEL_UNSUPPORTED);

  const status = companion(["status", job.id], { cwd: repo, env });
  assert.ok(status.stdout.includes(`Error: ${MODEL_UNSUPPORTED}`), status.stdout);
  assert.match(status.stdout, /Hint: Account or subscription problem/);

  const stored = companion(["result", job.id], { cwd: repo, env });
  assert.equal(stored.status, 0, stored.stderr);
  assert.ok(stored.stdout.includes(MODEL_UNSUPPORTED), stored.stdout);
  assert.match(stored.stdout, /Hint: Account or subscription problem/);
});

test("a background job's hint shows in the --wait output, its JSON, and result", () => {
  const env = fixture("turn-error", [POLICY]);
  const repo = makeRepo();

  const launched = companionJson(["task", "--background", "audit the parser"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = launched.payload;

  const waited = companionJson(["status", jobId, "--wait", "--timeout-ms", "20000"], { cwd: repo, env });
  assert.equal(waited.status, 1, waited.stderr);
  assert.equal(waited.payload.waitOutcome, "failed");
  assert.equal(waited.payload.job.errorKind, "policy-refusal");
  assert.match(waited.payload.job.errorHint, /rephrase/i);
  assert.equal(waited.payload.job.errorMessage, POLICY);

  const waitedText = companion(["status", jobId, "--wait", "--timeout-ms", "1000"], { cwd: repo, env });
  assert.ok(waitedText.stdout.includes(`Error: ${POLICY}`), waitedText.stdout);
  assert.match(waitedText.stdout, /Hint: Policy refusal/);

  const stored = companion(["result", jobId], { cwd: repo, env });
  assert.ok(stored.stdout.includes(POLICY), stored.stdout);
  assert.match(stored.stdout, /Hint: Policy refusal/);
});

test("the hint looks at every error a turn reported, and the stored error is the final one, verbatim", () => {
  const finalError = "stream disconnected before completion: error sending request for url";
  const env = fixture("turn-error", [...RECONNECTS, finalError]);
  const repo = makeRepo();

  const result = companion(["task", "investigate the outage"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /^Hint: The Codex thread never connected/m);

  const job = latestJob(repo, env);
  assert.equal(job.errorKind, "never-connected");
  assert.equal(job.errorMessage, finalError);
});

test("a Codex request that fails outright gets the same hint, in foreground output and the job", () => {
  const env = fixture("thread-start-error", [STALE_LOGIN]);
  const repo = makeRepo();

  const result = companion(["task", "fix the flaky test"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(STALE_LOGIN), result.stderr);
  assert.match(result.stderr, /^Hint: The shared Codex app-server still holds an old login/m);

  const job = latestJob(repo, env);
  assert.equal(job.status, "failed");
  assert.equal(job.errorKind, "stale-login");
  assert.ok(job.errorMessage.includes(STALE_LOGIN));
});

test("a failure that matches no known message gets no hint", () => {
  const env = fixture("turn-error", ["Something else broke."]);
  const repo = makeRepo();

  const result = companion(["task", "fix the flaky test"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Something else broke\./);
  assert.doesNotMatch(result.stdout, /Hint:/);
  const job = latestJob(repo, env);
  assert.equal(job.errorHint ?? null, null);
  assert.equal(job.errorMessage, "Something else broke.");
});

// An independent review found that a turn's terminal error was lost when Codex had sent
// a different error notification first (a retry): the job stored and showed the
// notification, and the hint came from it. The fixture below fails the turn with an
// error no notification carried.
test("a failed turn's terminal error is the stored, shown and saved error, and decides the hint", () => {
  const env = fixture("turn-error", RECONNECTS, { FAKE_CODEX_FINAL_ERROR: POLICY });
  const repo = makeRepo();

  const result = companion(["task", "audit the parser"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  assert.ok(result.stdout.includes(POLICY), result.stdout);
  assert.match(result.stdout, /^Hint: Policy refusal/m);

  const job = latestJob(repo, env);
  assert.equal(job.errorMessage, POLICY);
  assert.equal(job.errorKind, "policy-refusal");
  const stored = companion(["result", job.id], { cwd: repo, env });
  assert.ok(stored.stdout.includes(POLICY), stored.stdout);
});

test("foreground task --json gives a failed run's terminal error beside its hint", () => {
  const env = fixture("turn-error", RECONNECTS, { FAKE_CODEX_FINAL_ERROR: POLICY });
  const repo = makeRepo();

  const result = companion(["task", "--json", "audit the parser"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.errorMessage, POLICY);
  assert.equal(payload.errorKind, "policy-refusal");
  assert.match(payload.errorHint, /rephrase/i);

  const plain = companion(["task", "--json", "audit the parser"], { cwd: repo, env: fixture("turn-error", ["Something else broke."]) });
  assert.equal(JSON.parse(plain.stdout).errorMessage, "Something else broke.", "a failure with no hint still carries its error");
});

test("the hint is taken from the terminal error first, and from earlier notifications only when it matches nothing", () => {
  // The stale-login text came in an earlier notification; the turn failed with the policy refusal.
  assert.equal(describeJobFailure(POLICY, [STALE_LOGIN, POLICY]).errorKind, "policy-refusal");
  assert.equal(describeJobFailure("stream disconnected", [...RECONNECTS, "stream disconnected"]).errorKind, "never-connected");
  assert.equal(describeJobFailure("Something else broke.", ["Something else broke."]).errorKind, undefined);
});

// The same review found the patterns matched anywhere in a text, so a message quoted
// inside an unrelated failure, or negated, got a hint.
test("only the known message forms are recognized, after the usual prefixes, never a quote or a negation", () => {
  const recognized = [
    [`unexpected status 400 Bad Request: {"detail":"${MODEL_UNSUPPORTED}"}`, "account-plan"],
    [`unexpected status 401 Unauthorized: ${STALE_LOGIN}`, "stale-login"],
    [`{"error":{"message":"${STALE_LOGIN}","type":"invalid_request_error"}}`, "stale-login"],
    [`2026-11-20T10:00:00.123Z ERROR codex_core::auth: ${STALE_LOGIN}`, "stale-login"],
    [`stream error: ${POLICY}`, "policy-refusal"],
    [`some earlier log line\nCodex error: ${POLICY}`, "policy-refusal"],
    ["Reconnecting... 5/5 (stream disconnected before completion)", "never-connected"]
  ];
  for (const [text, kind] of recognized) {
    assert.equal(classifyCodexError([text])?.kind, kind, text);
  }
  const unrelated = [
    'Unit test failed: expected literal "flagged for possible cybersecurity risk" was missing',
    `AssertionError: expected "${POLICY}" not to be shown`,
    "This content was not flagged for possible cybersecurity risk.",
    'assert.equal(message, "access token could not be refreshed because you have since logged out or signed in to another account")',
    `Test failed: the 'gpt-5.5' model should not say it "is not supported when using Codex with a ChatGPT account"`,
    'expected output to contain "Reconnecting... 5/5"'
  ];
  for (const text of unrelated) {
    assert.equal(classifyCodexError([text]), null, text);
  }
});

test("whether any text is a given failure is told apart from which hint wins", () => {
  // account-plan comes first in the table, so it is the hint for these texts; the
  // stale-login text among them still counts as a stale login.
  assert.equal(classifyCodexError([MODEL_UNSUPPORTED, STALE_LOGIN]).kind, "account-plan");
  assert.equal(typeof errorHints.matchesCodexError, "function");
  assert.equal(errorHints.matchesCodexError([MODEL_UNSUPPORTED, STALE_LOGIN], "stale-login"), true);
  assert.equal(errorHints.matchesCodexError([MODEL_UNSUPPORTED], "stale-login"), false);
  assert.equal(errorHints.matchesCodexError([`quoted: "${STALE_LOGIN}"`], "stale-login"), false);
});
