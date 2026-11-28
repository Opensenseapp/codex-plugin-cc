// The rescue forwarder's contract in this fork.
//
// Evidence from a week of use (188 jobs): Claude Code moves a Bash call into the
// background once it has run for about 180 s, whatever `timeout` it was given. The
// forwarder made one long foreground `task` call, so about 30 of its completion notices
// were an interim "Codex is still running" message followed by a second notice later,
// each costing the main session a turn and inviting duplicate dispatches. And the
// forwarder left out `--write` for reviews and diagnosis, so 22 jobs ran in Codex's
// read-only sandbox, which cannot write report files or run tests.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");

function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8");
}

const agent = read("agents/codex-rescue.md");
const rescue = read("commands/rescue.md");
const skill = read("skills/codex-cli-runtime/SKILL.md");

test("the rescue agent launches one background task and reads its job id from --json", () => {
  assert.match(agent, /Launch exactly once/i);
  assert.match(agent, /codex-companion\.mjs" task --background --json/);
  assert.match(agent, /take the job id from its `jobId` field/i);
  assert.match(agent, /<<'CODEX_TASK_PROMPT_<random>'/);
  assert.match(agent, /fresh random heredoc delimiter/i);
  // No single long foreground call any more.
  assert.doesNotMatch(agent, /timeout: 600000/);
  assert.doesNotMatch(agent, /Use exactly one `Bash` call/i);
});

test("the rescue agent waits in rounds of 150 s, each Bash call ending in under 180 s", () => {
  assert.match(agent, /status <job-id> --wait --timeout-ms 150000 --json/);
  assert.match(agent, /`timeout: 170000`/);
  assert.match(agent, /under 180 s/i);
  assert.match(agent, /keep doing so while `waitOutcome` is `timeout`/i);
  // A non-zero exit is the normal way a round ends.
  assert.match(agent, /exit code is non-zero for every outcome but `completed`/i);
});

test("a stalled job gets a bounded further wait, then a stalled notice with its id and log", () => {
  assert.match(agent, /add `--stall-ms 1800000` to this and every later status call/i);
  assert.match(agent, /reports `stalled` again, stop waiting and return the stalled notice/i);
  assert.match(agent, /Codex job <job-id> looks stalled/);
  assert.match(agent, /Log: <log path>/);
  assert.match(agent, /`job\.logFile`/);
});

test("the rescue agent returns `result` stdout verbatim and never relaunches, retries or cancels", () => {
  assert.match(agent, /codex-companion\.mjs" result <job-id>/);
  assert.match(agent, /return its stdout exactly as-is, whether the job completed, failed or was cancelled/i);
  assert.match(agent, /Never relaunch or retry the `task` launch, and never cancel/i);
  assert.match(agent, /`status --wait` and `result` only for the job you launched/i);
  assert.doesNotMatch(agent, /Do not call `review`, `adversarial-review`, `status`, `result`, or `cancel`/);
  // Every other rule stays.
  assert.match(agent, /Do not inspect the repository, read files, grep/i);
  assert.match(agent, /Do not add commentary before or after/i);
  assert.match(agent, /Strip `--background` and `--wait` from the task text/);
  assert.match(agent, /Leave `--effort` unset unless the user explicitly requests a specific reasoning effort/i);
  assert.match(agent, /If the user asks for `spark`, map that to `--model gpt-5\.3-codex-spark`/i);
});

test("the rescue agent gives every task write access, reviews and diagnosis included", () => {
  assert.match(agent, /Add `--write` to every task, reviews, diagnosis and research included/i);
  assert.match(agent, /read-only sandbox cannot write report files or run tests/i);
  assert.match(agent, /keep its "review only, do not modify files" instruction in the task text/i);
  assert.match(agent, /Leave `--write` off only when the request explicitly asks for a read-only run/i);
  assert.match(agent, /`--read-only`/);
  assert.doesNotMatch(agent, /or only wants review, diagnosis, or research without edits/);
  assert.doesNotMatch(skill, /or only wants review, diagnosis, or research without edits/);
  assert.match(skill, /Add `--write` to every task, reviews, diagnosis and research included/i);
});

test("the rescue command and the runtime skill describe the same launch-and-wait procedure", () => {
  assert.match(rescue, /task --background/);
  assert.match(rescue, /status <job-id> --wait --timeout-ms 150000 --json/);
  assert.match(rescue, /`result <job-id>`/);
  assert.match(rescue, /--read-only/);
  assert.doesNotMatch(rescue, /It should use one `Bash` call/i);
  assert.match(skill, /task --background --json/);
  assert.match(skill, /status <job-id> --wait --timeout-ms 150000 --json/);
  assert.match(skill, /`timeout: 170000`/);
  assert.match(skill, /--stall-ms 1800000/);
  assert.doesNotMatch(skill, /timeout: 600000/);
  assert.doesNotMatch(skill, /--timeout-ms 540000/);
  // --cwd and --output are documented runtime controls.
  assert.match(skill, /--cwd <dir>/);
  assert.match(skill, /--output <file>/);
  assert.match(agent, /`--cwd <dir>` and `--output <file>`/);
});

test("the forwarder's commands, run as the agent runs them, return Codex's output", () => {
  const tmp = (prefix) => fs.mkdtempSync(path.join("/tmp", prefix));
  const binDir = tmp("cxf-bin-");
  installFakeCodex(binDir, "interruptible-slow-task");
  const env = { ...buildEnv(binDir), TMPDIR: tmp("cxf-tmp-"), CLAUDE_PLUGIN_DATA: tmp("cxf-data-"), CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "1000" };
  for (const name of ["CODEX_COMPANION_APP_SERVER_ENDPOINT", "CODEX_COMPANION_SESSION_ID", "CODEX_TURN_TIMEOUT_MS", "CLAUDE_ENV_FILE"]) {
    delete env[name];
  }
  const repo = tmp("cxf-repo-");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  // Step 1, through a shell and a quoted heredoc, as the agent does it.
  const delimiter = "CODEX_TASK_PROMPT_0123456789ab";
  const launch = spawnSync(
    "/bin/sh",
    ["-c", `"${process.execPath}" "${SCRIPT}" task --background --json --write <<'${delimiter}'\nreview only, do not modify files: $(echo not run)\n${delimiter}\n`],
    { cwd: repo, env, encoding: "utf8" }
  );
  assert.equal(launch.status, 0, launch.stderr);
  const launched = JSON.parse(launch.stdout);
  assert.match(launched.jobId, /^task-[a-z0-9]+-[a-z0-9]+$/);

  // Step 2: rounds until the outcome is terminal. A short round shows the timeout exit.
  const status = (timeoutMs) =>
    spawnSync(process.execPath, [SCRIPT, "status", launched.jobId, "--wait", "--timeout-ms", String(timeoutMs), "--json"], { cwd: repo, env, encoding: "utf8" });
  const first = status(500);
  assert.equal(first.status, 2);
  assert.equal(JSON.parse(first.stdout).waitOutcome, "timeout");
  let outcome = "timeout";
  for (let round = 0; round < 10 && outcome === "timeout"; round += 1) {
    outcome = JSON.parse(status(150000).stdout).waitOutcome;
  }
  assert.equal(outcome, "completed");

  // Step 3.
  const result = spawnSync(process.execPath, [SCRIPT, "result", launched.jobId], { cwd: repo, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
  const codexState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.match(codexState.lastTurnStart.prompt, /\$\(echo not run\)/, "the heredoc must pass the text verbatim");
});

// An independent review found that the forwarder returned nothing after two status calls
// that printed no JSON, although the job it launched was still running: "No job" and an
// ambiguous id exit 1 with an error on stderr and no JSON, and an interrupted call prints
// nothing. And `/codex:rescue --cwd <dir>` looked for a thread to resume in the current
// workspace, not in <dir>.
test("the rescue agent tells a command error from a job outcome, retries status a bounded number of times, then reports the job", () => {
  assert.match(agent, /gives a \*\*job outcome\*\* only when its stdout is one JSON object with a `waitOutcome` field/i);
  assert.match(agent, /Anything else is a \*\*command error\*\*, not a job outcome/i);
  assert.match(agent, /`No job <id> in any Codex workspace`/);
  assert.match(agent, /`Job <id> is recorded in N workspaces`/);
  assert.match(agent, /at most 3 attempts/i);
  assert.match(agent, /return the wait-error notice/i);
  // The notice names the job and the exact commands to follow it up.
  assert.match(agent, /Codex job <job-id> was launched, but its outcome could not be read/);
  assert.match(agent, /codex-companion\.mjs" status <job-id> --json/);
  assert.match(agent, /codex-companion\.mjs" result <job-id>/);
  assert.match(agent, /Once a job is launched, never return an empty response/i);
  // "Never retry" is about the task launch only.
  assert.match(agent, /Re-running a `status` or `result` call for the job you launched, as the procedure allows, is not a retry/i);
  assert.doesNotMatch(agent, /Never launch a second task, retry, or cancel/i);
  assert.doesNotMatch(agent, /If that prints no JSON either, return nothing/i);

  assert.match(skill, /is a command error, not a job outcome/i);
  assert.match(skill, /at most 3 attempts/i);
  assert.match(skill, /never retry the launch/i);
  assert.match(rescue, /relaunch or retry the task/i);
  assert.doesNotMatch(rescue, /read the job log, retry, relaunch/);
});

test("the command errors the forwarder must not take for outcomes print no waitOutcome", () => {
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: fs.mkdtempSync(path.join("/tmp", "cxf-data-")) };
  const missing = spawnSync(process.execPath, [SCRIPT, "status", "task-mwzfxc11-none01", "--wait", "--timeout-ms", "0", "--json"], {
    cwd: fs.mkdtempSync(path.join("/tmp", "cxf-ws-")),
    env,
    encoding: "utf8"
  });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout.trim(), "", "an unknown job prints no JSON");
  assert.match(missing.stderr, /No job task-mwzfxc11-none01 in any Codex workspace/);
});

test("/codex:rescue --cwd looks for a thread to resume in that directory's workspace", () => {
  assert.match(rescue, /task-resume-candidate \[--cwd <dir>\] --json/);
  assert.match(rescue, /When the request has `--cwd <dir>`, add the same `--cwd <dir>`/);
  assert.doesNotMatch(rescue, /task-resume-candidate --json\n/);
});
