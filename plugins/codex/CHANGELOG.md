# Changelog

## 1.1.0 (Opensense fork)

First release of the Opensense-maintained fork, based on upstream v1.0.6 (`db52e28`). See FORK.md for every upstream PR merged or declined, with review notes.

- **Broker leak fixed.** It merges #660, #768, #773 and #749, plus part of #814.
  - Idle self-shutdown (`CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS`, default 10 minutes).
  - Exit when the app-server dies, and the app-server's whole process tree stopped on shutdown.
  - SessionEnd leaves shared brokers alone.
  - Dead-only cleanup of broker directories, and a reused broker's start time checked.
- **State hardening.**
  - The private fallback state root is `~/.local/state/codex-companion`, or `$XDG_STATE_HOME`. State in the old temp-directory fallback is not migrated.
  - Atomic writes of `state.json`, job files and `broker.json`.
  - Broker teardown deletes only inside directories the plugin created.
- **Stop review gate.** A round cap (#396) defaulting to 3; dead job pids are ignored (#297).
- **Rescue agent.**
  - Prompts go to Codex through a quoted heredoc.
  - The agent always calls Codex and waits for the result (#319, #249, #608), with a 10-minute timeout (#325).
- **Security.** #290 (`--end-of-options`), #834 (no symlink following in review context), #289 (`--prompt-file` confined to the working directory).
- **Fixes.** #165, #657, #429, #747, #461, #817, #465, #583, #581, #696, #809, #843, #775, #376 (10-minute turn deadline), #504, #599, #831, #688, #637, #816, #800, #311.
- **Changed files:**
  - `scripts/app-server-broker.mjs`, `scripts/codex-companion.mjs`, `scripts/session-lifecycle-hook.mjs` and `scripts/stop-review-gate-hook.mjs`;
  - `scripts/lib/` `app-server.mjs`, `app-server-protocol.d.ts`, `args.mjs`, `broker-lifecycle.mjs`, `codex.mjs`, `fs.mjs`, `git.mjs`, `job-control.mjs`, `jsonl.mjs` (new), `process.mjs`, `render.mjs`, `state.mjs`, `task-prompt.mjs` (new) and `tracked-jobs.mjs`;
  - `agents/codex-rescue.md`, `commands/rescue.md` and `skills/codex-cli-runtime/SKILL.md`.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
