---
name: codex-cli-runtime
description: Internal helper contract for calling the codex-companion runtime from Claude Code
user-invocable: false
---

# Codex Runtime

Use this skill only inside the `codex:codex-rescue` subagent, and for Claude-side callers that wait on a background job (see the last section).

Primary helper: launch the job in the background, with the prompt on stdin through a quoted heredoc.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task --background --json [OPTIONS] <<'CODEX_TASK_PROMPT_<random>'
<the task text, verbatim>
CODEX_TASK_PROMPT_<random>
```

- Replace `<random>` with a new random suffix for every call, such as 12 random hex digits, and use it on both lines.
- Before running the command, make sure no line of the task text is exactly the delimiter. If one is, pick another suffix. A line equal to the delimiter would end the heredoc early, and the shell would run the rest of the text as commands.
- Keep the delimiter quoted (`<<'...'`). The shell then expands nothing inside it, so `$(...)`, backticks, `$VARS`, quotes and newlines in the task text reach Codex unchanged and are never run.
- Never put the task text inside a double-quoted shell argument: repository content in it could then run as a command.
- `--prompt-file <path>` also works, but only for a file inside the working directory.
- `task --background --json` prints one JSON object. Its `jobId` field is the job id; `logFile` is the job's log, and `outputFile` echoes `--output`.

Waiting for the job, then fetching its result:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" status <job-id> --wait --timeout-ms 150000 --json
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" result <job-id>
```

- Claude Code moves a Bash call into the background once it has run for about 180 s, whatever `timeout` it was given. Run each status call on a Bash call with `timeout: 170000`, so it ends in under 180 s, and repeat it while `waitOutcome` is `timeout`.
- The exit code is 0 completed, 1 failed or cancelled, 2 timed out with the job still running, 3 stalled. Read `waitOutcome` from the JSON rather than treating a non-zero exit as an error.
- On `stalled` (the job's log has not grown for 10 minutes), add `--stall-ms 1800000` to later status calls. A second `stalled` with that setting means the log has been idle for 30 minutes: stop waiting and report it; the job is left running.
- Once `waitOutcome` is `completed`, `failed` or `cancelled`, run `result <job-id>` and return its stdout as-is.
- A call whose stdout is not one JSON object with a `waitOutcome` field (no JSON, cut-off output, `No job <id> in any Codex workspace`, `Job <id> is recorded in N workspaces`) is a command error, not a job outcome. Repeat it, at most 3 attempts in a row (the same for a `result` call that fails); then report the job id with the `status <job-id> --json` and `result <job-id>` commands. Once a job is launched, never return an empty response.

Task options:
- `--write` runs Codex in its workspace-write sandbox. Without it Codex runs read-only and cannot write report files or run tests.
- `--cwd <dir>` picks the directory Codex works in: the git checkout that contains `<dir>`, or `<dir>` itself outside a checkout. Under `--write` that directory is where Codex can write (besides its temporary folders); it can still read other paths given by absolute path. The job is recorded in that directory's workspace; pass the same `--cwd <dir>` to `status` and `result` (a full job id is also found from any other workspace).
- `--output <file>` saves the final rendered output to `<file>` when the job ends, for foreground and background jobs, failed and cancelled jobs included (the file then holds the error or the cancel). It is written once, by whatever finishes the job, before the job reads as finished. The path must be absolute and outside the plugin's state folder; missing parent folders are created, and the file is written atomically with mode 0600. `status` and `result` show the path, and `outputFileError` when it could not be written.
- `--model <model>`, `--effort <level>`, `--resume-last` and `--fresh` are described below.

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its only job is to launch `task` once, wait for that job, and return the `result` stdout unchanged.
- Prefer the helper over hand-rolled `git`, direct Codex CLI strings, or any other Bash activity.
- From `codex:codex-rescue`, call `status --wait` and `result` only for the job it launched. Never call `setup`, `review`, `adversarial-review` or `cancel`, never launch a second task, and never retry the launch. Repeating a `status` or `result` call that errored is allowed, as above.
- Use `task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- You may use the `gpt-5-4-prompting` skill to rewrite the user's request into a tighter Codex prompt before the single `task` launch.
- That prompt drafting is the only Claude-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `--effort` unset unless the user explicitly requests a specific effort.
- Leave model unset by default. Add `--model` only when the user explicitly asks for one.
- Map `spark` to `--model gpt-5.3-codex-spark`.
- Add `--write` to every task, reviews, diagnosis and research included. Keep a "review only, do not modify files" instruction in the task text when the request has one. Leave `--write` off only when the request explicitly asks for a read-only run, such as `--read-only`.

Command selection:
- Use exactly one `task` launch per rescue handoff.
- Run every Bash call in the foreground and wait for it; the outer rescue command owns backgrounding the whole subagent. Launch with `timeout: 120000`; wait with `timeout: 170000`.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only. Strip it before calling `task`, and do not treat it as part of the natural-language task text. The launch always uses `task --background`.
- If the forwarded request includes `--read-only`, strip it from the task text and do not add `--write`.
- If the forwarded request includes `--cwd <dir>` or `--output <file>`, pass them to `task` unchanged and keep them out of the task text.
- If the forwarded request includes `--model`, normalize `spark` to `gpt-5.3-codex-spark` and pass it through to `task`.
- If the forwarded request includes `--effort`, pass it through to `task`.
- If the forwarded request includes `--resume`, strip that token from the task text and add `--resume-last`.
- If the forwarded request includes `--fresh`, strip that token from the task text and do not add `--resume-last`.
- `--resume`: always use `task --resume-last`, even if the request text is ambiguous.
- `--fresh`: always use a fresh `task` run, even if the request sounds like a follow-up.
- `--effort`: accepted values are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`.
- `task --resume-last`: internal helper for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous rescue run.

Safety rules:
- Default to write-capable Codex work in `codex:codex-rescue` unless the user explicitly asks for read-only behavior.
- Preserve the user's task text as-is apart from stripping routing flags.
- Do not inspect the repository, read files, grep, read the job log, summarize output, or do any work of your own beyond launching, waiting and fetching the result.
- Return the stdout of the `result` command exactly as-is.
- If the launch fails or Codex cannot be invoked, return nothing: there is no job id, so no job to report.

Failure hints:
- When a job fails with a known Codex error, `status`, `result`, the `--wait` output and foreground output add a `Hint:` line beside the error text: the turn's terminal error, which wins over earlier error notifications such as reconnect attempts. With `--json` the job, and a foreground `task --json` that failed, carry `errorMessage`, `errorHint` and `errorKind`. A message counts only in its known form, not when it is quoted inside another error.
- `account-plan`: the model is not supported with a ChatGPT account. Switching models will not help; run `codex login` or check the plan.
- `stale-login`: the access token could not be refreshed because of a newer login. The shared Codex app-server still holds the old login; the next job starts a fresh one.
- `policy-refusal`: the content was flagged for possible cybersecurity risk. The same wording fails again; rephrase it as correctness or completeness questions.
- `never-connected`: `Reconnecting... 5/5` and the thread never connected. Retry once.

Waiting on a background job (for Claude-side callers, not only the rescue subagent):
- Use `status <job-id> --wait` instead of a hand-written polling loop:
  `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" status <job-id> --wait --timeout-ms 150000 --json`, on a Bash call with `timeout: 170000`, repeated while `waitOutcome` is `timeout`.
- It ends as soon as the job finishes. A job whose worker has died counts as failed straight away.
- `--timeout-ms` (default 240000) bounds the whole wait, lock waits and process checks included; `--timeout-ms 0` checks once without waiting. `--poll-interval-ms` (default 2000, at least 100) sets how often it checks. `--stall-ms` (default 600000; `0` turns it off) stops the wait, without changing the job, when the job's log has not grown for that long. The JSON also gives `waitedMs`.
- Exit codes: 0 completed; 1 failed, cancelled, or an error such as an unknown job; 2 timed out with the job still running (run it again to keep waiting); 3 stalled. With `--json` the snapshot has `waitOutcome`: `completed`, `failed`, `cancelled`, `timeout` or `stalled`.
- Jobs belong to the workspace (checkout or worktree) they started in. Pass `--cwd <dir>` to `status` or `result` to read another workspace. A full job id is also found in any other workspace; "No job <id> in any Codex workspace" means it was never recorded or has been removed (a workspace keeps its latest 50 jobs, and a job is removed when the Claude session that started it ends), not that it is still starting. "Job <id> is recorded in N workspaces" lists them: pass `--cwd` with the one you mean.
- Fetch the output afterwards with `result <job-id>`.
