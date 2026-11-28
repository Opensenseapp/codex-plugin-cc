---
name: codex-cli-runtime
description: Internal helper contract for calling the codex-companion runtime from Claude Code
user-invocable: false
---

# Codex Runtime

Use this skill only inside the `codex:codex-rescue` subagent.

Primary helper: pass the prompt on stdin through a quoted heredoc.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task [OPTIONS] <<'CODEX_TASK_PROMPT_<random>'
<the task text, verbatim>
CODEX_TASK_PROMPT_<random>
```

- Replace `<random>` with a new random suffix for every call, such as 12 random hex digits, and use it on both lines.
- Before running the command, make sure no line of the task text is exactly the delimiter. If one is, pick another suffix. A line equal to the delimiter would end the heredoc early, and the shell would run the rest of the text as commands.
- Keep the delimiter quoted (`<<'...'`). The shell then expands nothing inside it, so `$(...)`, backticks, `$VARS`, quotes and newlines in the task text reach Codex unchanged and are never run.
- Never put the task text inside a double-quoted shell argument: repository content in it could then run as a command.
- `--prompt-file <path>` also works, but only for a file inside the working directory.

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its only job is to invoke `task` once and return that stdout unchanged.
- Prefer the helper over hand-rolled `git`, direct Codex CLI strings, or any other Bash activity.
- Do not call `setup`, `review`, `adversarial-review`, `status`, `result`, or `cancel` from `codex:codex-rescue`.
- Use `task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- You may use the `gpt-5-4-prompting` skill to rewrite the user's request into a tighter Codex prompt before the single `task` call.
- That prompt drafting is the only Claude-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `--effort` unset unless the user explicitly requests a specific effort.
- Leave model unset by default. Add `--model` only when the user explicitly asks for one.
- Map `spark` to `--model gpt-5.3-codex-spark`.
- Default to a write-capable Codex run by adding `--write` unless the user explicitly asks for read-only behavior or only wants review, diagnosis, or research without edits.

Command selection:
- Use exactly one `task` invocation per rescue handoff.
- Pass `timeout: 600000` (the 10-minute Bash maximum) on the `Bash` call that invokes `task`. The default 2-minute Bash timeout kills Codex mid-turn on large-diff rescues.
- Always run that Bash call in the foreground. The outer rescue command owns backgrounding the
  whole subagent; the subagent must wait for `task` and return its completed stdout.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only. Strip it before calling `task`, and do not treat it as part of the natural-language task text.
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
- Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own.
- Return the stdout of the `task` command exactly as-is.
- If the Bash call fails or Codex cannot be invoked, return nothing.

Waiting on a background job (for Claude-side callers, never the rescue subagent):
- Use `status <job-id> --wait` instead of a hand-written polling loop:
  `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" status <job-id> --wait --timeout-ms 540000 --json`, on a Bash call with `timeout: 600000`.
- It ends as soon as the job finishes. A job whose worker has died counts as failed straight away.
- `--timeout-ms` (default 240000) bounds the wait. `--poll-interval-ms` (default 2000) sets how often it checks. `--stall-ms` (default 600000; `0` turns it off) stops the wait, without changing the job, when the job's log has not grown for that long.
- Exit codes: 0 completed; 1 failed, cancelled, or an error such as an unknown job; 2 timed out with the job still running (run it again to keep waiting); 3 stalled. With `--json` the snapshot has `waitOutcome`: `completed`, `failed`, `cancelled`, `timeout` or `stalled`.
- Jobs belong to the workspace (checkout or worktree) they started in. Pass `--cwd <dir>` to `status` or `result` to read another workspace. A full job id is also found in any other workspace; "No job <id> in any Codex workspace" means it was never recorded or has been removed (a workspace keeps its latest 50 jobs, and a job is removed when the Claude session that started it ends), not that it is still starting.
- Fetch the output afterwards with `result <job-id>`.
