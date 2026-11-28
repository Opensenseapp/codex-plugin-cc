---
description: Show active and recent Codex jobs for this repository, including review-gate status
argument-hint: '[job-id] [--wait] [--timeout-ms <ms>] [--stall-ms <ms>] [--all] [--cwd <dir>]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" status "$ARGUMENTS"`

If the user did not pass a job ID:
- Render the command output as a single Markdown table for the current and past runs in this session.
- Keep it compact. Do not include progress blocks or extra prose outside the table.
- Preserve the actionable fields from the command output, including job ID, kind, status, phase, elapsed or duration, summary, and follow-up commands.

If the user did pass a job ID:
- Present the full command output to the user.
- Do not summarize or condense it.

With `--wait` the command waits for that job to finish (at most `--timeout-ms`, default 4 minutes; `0` checks once without waiting) and exits 0 when it completed, 1 when it failed or was cancelled, 2 when the wait timed out with the job still running, and 3 when the job's log has not grown for `--stall-ms` (default 10 minutes). A stalled job is left as it is.
