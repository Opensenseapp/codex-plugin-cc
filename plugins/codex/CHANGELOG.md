# Changelog

## Unreleased (Opensense fork)

Job tracking and rescue fixes, from a week of real use (188 jobs).

- **No launch race.** A background job's record, with its request, is written before its worker starts. The worker waits up to 5 seconds for it. It does not run a job that is already finished in either its job file or its `state.json` entry (cancelled before it started, say). It records any failure to start as failed in the job file, `state.json` and the log. The launcher adds the worker's pid only while the job is still queued without one.
- **No lost updates.** `state.json` updates are serialized by a lock file beside it, `state.lock`. A job file and its `state.json` entry change together under that lock, so a progress update or a finishing runner never undoes a cancel.
  - The lock is taken from its holder only when the holder is positively gone: its pid does not exist, or it now names a process started at another time. A live holder, or one that cannot be checked (`ps` failing or denied, an unreadable record), is waited for, however old the lock is.
  - A stale lock is broken only under a short-lived guard, `state.lock.breaking`, and only while the lock is still the same file, by inode and content. A guard left by a dead process is broken in turn under `state.lock.breaking.breaking`, which is never broken automatically.
  - Waits are bounded (10 seconds by default). The error names the lock or guard file in the way, and says to remove it only if no companion process is running.
  - The lock records when it was acquired. A write deletes the files only of jobs it read and then dropped, never of a job added since it read the state.
- **The job file wins.** status, result, cancel and `status --wait` take a job's lifecycle from its `jobs/<id>.json` when that is further along than its `state.json` entry, and repair the entry. A finished job is never shown as running again.
- **Dead workers.** A job is marked failed only on positive evidence. A running job, foreground runs included, fails with "Worker exited without finishing" when its recorded pid is gone or reused.
  - A queued job records the process that launched it. While no worker is on record, that launcher's life is the job's launch lease: the job fails with "Background worker never started" only once the launcher, or the worker it recorded, is positively gone.
  - A slow worker is never failed by age while its launcher or worker is alive or cannot be checked. A `kill(pid, 0)` error other than `ESRCH` counts as "cannot be checked". The 60-second `CODEX_COMPANION_QUEUED_GRACE_MS` applies only to a queued record that names no process at all.
  - Every `ps` call is bounded, 2 seconds for one process.
- **A real waiter.** `status <job-id> --wait` ends as soon as the job finishes. It stops with `stalled` (leaving the job alone) when its log has not grown for `--stall-ms` (default 10 minutes), and reports `waitOutcome` and `waitedMs` in `--json`.
  - Exit codes: 0 completed, 1 failed or cancelled, 2 timed out, 3 stalled. A timeout used to exit 0.
  - `--timeout-ms` bounds the whole wait, lock waits and process checks included, and checks only the job asked for. A repair it cannot fit in the budget is skipped. `--timeout-ms 0` checks once and returns.
  - `--help`, the status and result commands, the README and the runtime skill document it, and `--cwd`.
- **Cancel is recorded before anything is stopped.** cancel writes the job as cancelled under the state lock, then interrupts its turn and stops its runner, so a status read that sees the runner die finds it cancelled, not failed.
  - It exits 0 once the cancel is recorded, even if the job finishes meanwhile, and 1 when the job had already finished or cannot be found.
  - Each job records the app-server its turn runs on (`appServer`: a broker's endpoint, pid and start time, or its own app-server). cancel and SessionEnd interrupt the turn through that broker while it is still that process. A newer broker, recorded after a login change, does not know the turn.
- **Jobs from other checkouts.** status, result and cancel given a full job id also find it in another workspace's state, and otherwise say "No job <id> in any Codex workspace".
  - An id in more than one other workspace is refused with the list of workspaces and a request for `--cwd`.
  - A job known only by its job file is found and selected.
  - Symlinked state directories and job folders are never followed, and a workspace whose state or jobs folder is a symlink is refused.
  - Ids read back from state are checked before a path is built from them, and a recorded log outside the jobs folder is never deleted.
- **Tests.** They no longer inherit the caller's Claude session variables or plugin data folder, so `npm test` passes inside a Claude Code session and leaves the live plugin's state alone.
- **The rescue forwarder waits in short rounds.** Claude Code moves a Bash call into the background after about 180 s, whatever its timeout, so one long foreground `task` call produced an interim "still running" notice and then a second one (about 30 times last week).
  - The agent launches once with `task --background --json` and reads `jobId`.
  - It waits with `status <job-id> --wait --timeout-ms 150000 --json` on Bash calls with `timeout: 170000`, again while the outcome is `timeout`.
  - On `stalled` it waits on with `--stall-ms 1800000`; a second stall returns a notice with the job id and log path.
  - It then returns `result <job-id>` verbatim. It never relaunches, retries or cancels, and calls `status` and `result` only for its own job.
- **Write access for every rescue task.** Reviews and diagnosis get `--write` too, since Codex's read-only sandbox cannot write report files or run tests (22 jobs last week). A "review only, do not modify files" instruction stays in the task text; `--read-only` asks for a read-only run.
- **`task --output <file>`** saves the final output when a job ends, foreground or background, before the job is recorded as finished.
  - Failed jobs write their error and hint, including a worker that could not start and one that died.
  - The path must be absolute and outside the plugin's state folder, through symlinks too. Folders are created, and the file is written atomically with mode 0600.
  - The path is on the job, in `task --background --json`, and in status and result; a write failure is recorded as `outputFileError` and never fails the job.
  - `--help` and the runtime skill document it and `task --cwd <dir>`, which picks the directory Codex works, and under `--write` can write, in.
- **Failure hints.** One table in `scripts/lib/error-hints.mjs` classifies four messages that sessions misread:
  - a model "not supported when using Codex with a ChatGPT account" (an account or plan problem);
  - an access token that "could not be refreshed" (a shared app-server holding an old login);
  - content "flagged for possible cybersecurity risk" (a policy refusal; rephrase);
  - `Reconnecting... 5/5` (the thread never connected; retry once).

  A failed job stores `errorMessage`, verbatim, with `errorHint` and `errorKind`. status, result, the `--wait` output and foreground output show `Hint:` beside the error. A turn now keeps every error it reports, and a failed turn records its error text.
- **No broker with an out-of-date login.** `broker.json` records `startedAt`.
  - A broker that started before the latest change to `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) is not reused, nor is one whose turn failed with the stale-login message. The next job starts a fresh broker.
  - The old broker is never stopped: it may still be running a turn, and it exits by itself once idle.
  - setup's login check passes over it too.
- **Changed files:**
  - `scripts/codex-companion.mjs` and `scripts/session-lifecycle-hook.mjs`;
  - `scripts/lib/` `app-server.mjs`, `app-server-protocol.d.ts`, `broker-lifecycle.mjs`, `codex.mjs`, `codex-home.mjs` (new), `error-hints.mjs` (new), `job-control.mjs`, `output-file.mjs` (new), `process.mjs`, `render.mjs`, `state.mjs` and `tracked-jobs.mjs`;
  - `agents/codex-rescue.md`, `commands/cancel.md`, `commands/rescue.md`, `commands/status.md`, `commands/result.md` and `skills/codex-cli-runtime/SKILL.md`.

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
- **Process safety.** Job runners are signalled only while their recorded start time matches. pid 0 and 1 are never signalled. Every `ps` call runs under `LC_ALL=C`.
- **Rescue agent.**
  - Prompts go to Codex through a quoted heredoc with a random delimiter.
  - The agent always calls Codex and waits for the result (#319, #249, #608), with a 10-minute timeout (#325).
- **Security.** #290 (`--end-of-options`), #834 (no symlink following in review context), #289 (`--prompt-file` confined to the working directory).
- **Fixes.** #165, #657, #429, #747, #461, #817, #465, #583, #581, #696, #809, #843, #775, #376 (a turn fails when the app-server exits; turn deadlines only when configured, and they interrupt the turn), #504, #599, #831, #688, #637, #816, #800, #311.
- **Changed files:**
  - `scripts/app-server-broker.mjs`, `scripts/codex-companion.mjs`, `scripts/session-lifecycle-hook.mjs` and `scripts/stop-review-gate-hook.mjs`;
  - `scripts/lib/` `app-server.mjs`, `app-server-protocol.d.ts`, `args.mjs`, `broker-lifecycle.mjs`, `codex.mjs`, `fs.mjs`, `git.mjs`, `job-control.mjs`, `jsonl.mjs` (new), `process.mjs`, `render.mjs`, `state.mjs`, `task-prompt.mjs` (new) and `tracked-jobs.mjs`;
  - `agents/codex-rescue.md`, `commands/rescue.md` and `skills/codex-cli-runtime/SKILL.md`.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
