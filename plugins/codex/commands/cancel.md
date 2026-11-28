---
description: Cancel an active background Codex job in this repository
argument-hint: '[job-id]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" cancel "$ARGUMENTS"`

The job is recorded as cancelled first, then its Codex turn is interrupted and its runner stopped. The command exits 0 once the cancel is recorded, and 1 when the job had already finished or cannot be found. A full job id recorded in more than one other workspace is refused with the list; pass `--cwd` to choose one.
