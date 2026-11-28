# About this fork

This is a maintained fork of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc), based on upstream **v1.0.6** (`db52e28`). Upstream has had no commits since 2026-07-08, and many good fixes are waiting as open pull requests.

The fork stays close to upstream. Every upstream pull request we take is merged as its own merge commit, with the contributor's commits and authorship kept. Changes we make ourselves are separate commits prefixed `fork:`. We read every merged diff before running any of its code. We also reviewed the v1.0.6 base for security issues.

This file records every upstream PR we considered and what we decided.

## Merged

### Broker leak

| PR | Title | Author | Review note |
|---|---|---|---|
| [#660](https://github.com/openai/codex-plugin-cc/pull/660) | Reap leaked broker sessions across working directories | siimvene | The base of the broker fix. The broker exits by itself once idle, when its `codex app-server` child exits, or when a forwarded request wedges. SessionEnd no longer kills a broker that other sessions share. Stale broker directories are removed only when their broker is provably dead. Reviewed at `8f4eec4`. |
| [#814](https://github.com/openai/codex-plugin-cc/pull/814), in part | clean up abandoned app-server process trees | bretesq | Ported: `process.mjs` (`readProcessStartTime`, `snapshotProcessTree`, identity-checked `terminateProcessTree`), the app-server spawned in its own process group, and the broker stopping the whole app-server tree on shutdown. Not ported: its own idle loop, since #660 already has one, and its job-state idle blocker, because a stale "running" job record would keep a broker alive forever. Reviewed at `4ab2ee4`. |
| [#768](https://github.com/openai/codex-plugin-cc/pull/768) | stop tearing down a live broker that misses the readiness probe | mzl9039 | A 3-second readiness probe and a startup lock. The fork adds a check that a reused broker's recorded start time still matches. Reviewed at `707234c`. |
| [#773](https://github.com/openai/codex-plugin-cc/pull/773) | bound hung broker connects instead of waiting forever | kevin9327 | Bounds each connection attempt. Its `withAppServer` retry change is already covered by #660. Reviewed at `a88d7d5`. |
| [#749](https://github.com/openai/codex-plugin-cc/pull/749) | do not signal stale persisted pids | sylvesterkaczmarek | Teardown signals only a pid spawned in the same call. One test assertion was adjusted to fit #660's design, where the broker, not SessionEnd, retires its record. Reviewed at `1e29da7`. |

### Other fixes

| PR | Title | Author | Review note |
|---|---|---|---|
| [#290](https://github.com/openai/codex-plugin-cc/pull/290) | Use `--end-of-options` before user-controlled refs in git invocations | lohengrin332 | Security: `--end-of-options` before refs we pass to git, so a ref can't be read as an option. Reviewed at `7798180`. |
| [#834](https://github.com/openai/codex-plugin-cc/pull/834) | fix: never inline the target of an untracked symlink in review context | nobrainer-tech | Security: an untracked symlink is never followed into the review prompt. Reviewed at `43fbe1d`. |
| [#461](https://github.com/openai/codex-plugin-cc/pull/461) | fix: cap aggregate untracked content in review context (#405) | ayobamiseun | Caps the total untracked-file content placed in the review context. Reviewed at `671138b`. |
| [#817](https://github.com/openai/codex-plugin-cc/pull/817) | fix: keep the status column and non-ASCII file names in review context | azixxxxx | Keeps the status column and non-ASCII file names. In the merge, `-z` is placed before `--end-of-options` so it works alongside #290. Reviewed at `7f99244`. |
| [#165](https://github.com/openai/codex-plugin-cc/pull/165) | fix: handle EAGAIN in hook scripts when stdin is non-blocking | ikbear | Hooks read stdin in chunks and retry EAGAIN on a non-blocking pipe. Reviewed at `b51bc28`. |
| [#657](https://github.com/openai/codex-plugin-cc/pull/657) | fix: rewrite session env exports instead of appending them | lukehutch | SessionStart rewrites its own `CLAUDE_ENV_FILE` exports instead of appending them on every start. Reviewed at `22a79e9`. |
| [#429](https://github.com/openai/codex-plugin-cc/pull/429) | fix: treat signal-terminated subprocesses as failures in runCommand | SEPURI-SAI-KRISHNA | A child process killed by a signal counts as a failure, not success. Reviewed at `64e3db2`. |
| [#747](https://github.com/openai/codex-plugin-cc/pull/747) | fix: make runCommand maxBuffer explicit | sylvesterkaczmarek | An explicit 256 MiB `maxBuffer`, so big diffs don't hit ENOBUFS. Reviewed at `26e52ab`. |
| [#297](https://github.com/openai/codex-plugin-cc/pull/297) | fix(stop-review-gate): treat job as inactive when its pid is dead | yoshitarof | The stop gate treats a running job whose pid is dead as inactive. One upstream test was given a live pid. Reviewed at `42c3797`. |
| [#396](https://github.com/openai/codex-plugin-cc/pull/396) | Add optional CODEX_REVIEW_GATE_MAX_ROUNDS cap to the stop review gate | dxcmb | Adds a round cap for the stop review gate. **The fork defaults it to 3** (upstream: opt-in). Reviewed at `d71889c`. |
| [#289](https://github.com/openai/codex-plugin-cc/pull/289) | Harden `--prompt-file` against paths outside the working directory | lohengrin332 | `--prompt-file` must point inside the working directory. Reviewed at `64d3ce3`. |
| [#399](https://github.com/openai/codex-plugin-cc/pull/399) | [Night Shift] Document --prompt-file for shell-safe prompt passing | Pgarciapg | Documents prompt passing for the rescue agent. **The fork instead uses a quoted heredoc on stdin** (see below). Reviewed at `49da37d`. |
| [#319](https://github.com/openai/codex-plugin-cc/pull/319) | fix(codex-rescue): require Bash call unconditionally to stop fabricated forwarder output | mrlitong | The rescue agent must always call Codex, never answer itself. Reviewed at `5c1170c`. |
| [#249](https://github.com/openai/codex-plugin-cc/pull/249) | fix: stop codex-rescue agent from swallowing task_ids | Shui-Zhou | The rescue agent treats incoming text as the task for Codex, not as instructions to itself. Its "pass `--background` through" line was replaced; see below. Reviewed at `87070c7`. |
| [#325](https://github.com/openai/codex-plugin-cc/pull/325) | fix(rescue): pass timeout: 600000 on the inner task Bash call | ultsaza | The rescue Bash call gets the 10-minute maximum timeout. Reviewed at `367ed2f`. Superseded (unreleased): the rescue agent now waits in rounds that end in under 180 s. |
| [#608](https://github.com/openai/codex-plugin-cc/pull/608) | fix(rescue): await the delegated Codex result instead of returning a placeholder | petersimmons1972 | The rescue Bash call runs in the foreground and returns Codex's real result. Reviewed at `aa70e6d`. The agent still returns the real result; it now gets it from a background job it waits on (unreleased). |
| [#637](https://github.com/openai/codex-plugin-cc/pull/637) | Accept the max and ultra reasoning tiers | Yinkai-Dong | Accepts the `max` and `ultra` reasoning efforts. Reviewed at `938ecee`. |
| [#581](https://github.com/openai/codex-plugin-cc/pull/581) | fix: replay buffered thread lifecycle events before turn filtering | axisrow | Thread lifecycle events are no longer dropped by the turn filter. Reviewed at `3f6c345`. |
| [#696](https://github.com/openai/codex-plugin-cc/pull/696) | Keep the inferred-completion timer referenced | stevebooks | The inferred-completion timer stays referenced, so the companion doesn't exit with no output. Reviewed at `90b2271`. |
| [#809](https://github.com/openai/codex-plugin-cc/pull/809) | fix(runtime): process notifications when turn/start omits an ID | sylvesterkaczmarek | A turn whose `turn/start` response lacks an id no longer hangs. Reviewed at `80fe237`. |
| [#843](https://github.com/openai/codex-plugin-cc/pull/843) | fix: ignore async messages when inferring turn completion | Hughhhhcoder | An async `final_answer` no longer ends the turn early. Reviewed at `5049beb`. |
| [#775](https://github.com/openai/codex-plugin-cc/pull/775) | fix: do not crash when a fileChange start event omits changes | kevin9327 | A `fileChange` start event without changes no longer crashes the turn. Reviewed at `24f9fd1`. |
| [#583](https://github.com/openai/codex-plugin-cc/pull/583) | fix: parse structured output wrapped in a markdown code fence | andyli953 | Structured output wrapped in a code fence is parsed. Reviewed at `9b4929d`. |
| [#465](https://github.com/openai/codex-plugin-cc/pull/465) | Fix false approvals when adversarial review turns fail | CapCap | An adversarial review whose turn fails no longer reports "approve". Reviewed at `ab9a971`. |
| [#376](https://github.com/openai/codex-plugin-cc/pull/376) | Bound the Codex turn await: fix unbounded hang on stalled/dead app-server + make turn budget configurable | russjhammond | A turn fails as soon as the app-server exits. **The fork keeps no default turn deadline** (see below). Reviewed at `b8b46ee`. |
| [#504](https://github.com/openai/codex-plugin-cc/pull/504) | fix: report active jobs from explicit result lookups | NgoQuocViet2001 | `result <id>` reports a running job as running, not missing. Reviewed at `d436d10`. |
| [#599](https://github.com/openai/codex-plugin-cc/pull/599) | fix: render status actions without raw HTML in the table cell | Wintersta7e | The status table no longer prints a literal `<br>`. Reviewed at `d8cabac`. |
| [#831](https://github.com/openai/codex-plugin-cc/pull/831) | fix: preserve escaped pipes in status table cells | Linxiushen | Escaped pipes no longer break status table columns. Reviewed at `640e604`. |
| [#688](https://github.com/openai/codex-plugin-cc/pull/688) | fix: resolve model aliases on review and adversarial-review | drewyd | Model aliases are resolved on review commands. Reviewed at `9da0b2c`. |
| [#816](https://github.com/openai/codex-plugin-cc/pull/816) | fix: keep apostrophes and inline = values when parsing arguments | azixxxxx | Argument parsing keeps apostrophes and inline `=` values. Reviewed at `0d4845f`. |
| [#800](https://github.com/openai/codex-plugin-cc/pull/800) | fix: don't split a surrogate pair when shortening the task thread name | SammyTourani | Shortened thread names no longer split a surrogate pair. Reviewed at `c71b647`. |
| [#311](https://github.com/openai/codex-plugin-cc/pull/311) | fix: drop non-JSONL garbage on codex app-server stdout | lask3802 | Non-JSON noise on the app-server's stdout is skipped instead of failing the connection. Reviewed at `2dc20bf`. |

## Our own changes

- **Broker idle timeout.** It is set with `CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS` and defaults to 10 minutes; `0` or less disables it. #660's `CODEX_BROKER_IDLE_MS` is still accepted as an alias.
- **Process identity for reused brokers.** `broker.json` records `pidStartedAt`, so a pid reused by another process is never mistaken for a live broker.
- **Acceptance tests.** `tests/fork-broker-lifecycle.test.mjs` pins the broker behaviour we rely on, whichever upstream changes supply it.
- **Private, atomic state.** Without `CLAUDE_PLUGIN_DATA`, state moves from `os.tmpdir()/codex-companion` to `$XDG_STATE_HOME/codex-companion`, or `~/.local/state/codex-companion` when that is unset.
  - The folder is created 0700 and refused if it is a symlink or belongs to another user. Files are written 0600.
  - Another local user (on a shared `/tmp`) or a sandboxed Codex task could otherwise create or fill the old folder first.
  - `state.json`, job files and `broker.json` are written atomically, so readers never see a half-written file.
  - State kept in the old fallback location is not migrated.
- **Guarded broker teardown.** Files named in `broker.json` are deleted only inside a `cxc-*` directory, directly under the temp directory, that carries the plugin's ownership marker.
- **Rescue prompts go through a quoted heredoc on stdin**, with a fresh random delimiter on every call, so nothing in the task text is expanded or run by the shell. This replaces #399's `/tmp` prompt-file advice, which #289 would reject. The rescue agent strips the user's `--background` and `--wait`, which belong to the outer command (#608); since the unreleased changes below it launches its own `task --background` and waits for it.
- **The stop review gate is capped at 3 consecutive rounds by default.** Set `CODEX_REVIEW_GATE_MAX_ROUNDS`, or `0` for no cap.
- **No default turn deadline.** #376 added a 10-minute default and a 110 s cap for foreground runs, which would cut off long background tasks. A deadline now applies only with `--turn-timeout-ms` or `CODEX_TURN_TIMEOUT_MS`, and when it fires the turn is interrupted. #376's "fail when the app-server exits" stays.
- **Job runners are signalled only while their recorded start time matches.** `terminateProcessTree` refuses pid 0 and 1, and every `ps` call runs with `LC_ALL=C`, so process identities compare correctly under any locale.
- **Job tracking you can trust** (unreleased). From a week of real use: jobs stuck in "queued", a finished job shown as running for 7 hours, hand-written polling loops, and "No job found" from another checkout.
  - A background job's record is written before its worker is spawned. The worker waits briefly for it and records any failure to start as failed. The launcher adds the worker's pid only while the job is still queued without one, so it never overwrites the worker's own record. A worker does not run a job already finished in either its job file or its `state.json` entry.
  - `state.json` updates hold a lock file beside it (`state.lock`), and job files and their `state.json` entries change together under it.
    - The lock is taken from its holder only on positive evidence that the holder is gone: `ESRCH`, or a start time that differs. It is never taken by age, nor when `ps` fails.
    - A stale lock is unlinked only under the guard `state.lock.breaking`, and only while it is the same file (inode and content). A dead guard is broken under `state.lock.breaking.breaking`, which is never broken automatically.
    - Unresolvable contention ends in a bounded error naming the file in the way. The lock records its acquisition time, and a write never deletes a job it did not read.
  - Readers prefer a job file that is further along than its `state.json` entry, and repair the entry.
  - status, result and `status --wait` mark a job failed only on positive evidence. A queued record names its launcher (pid and start time), so a live launcher keeps a slow worker's job alive. The worker it records, or the launcher before any worker is recorded, must be positively gone. `CODEX_COMPANION_QUEUED_GRACE_MS` (60 s) applies only to a queued record that names no process.
  - `status <job-id> --wait` reports `waitOutcome` and `waitedMs` and exits 0 completed, 1 failed or cancelled, 2 timed out, 3 stalled (`--stall-ms`, default 10 minutes). `--timeout-ms` bounds every lock wait and `ps` call in it, and `0` checks once.
  - cancel records the job as cancelled under the lock before it interrupts or signals anything. It exits 0 once that is recorded. It interrupts through the broker recorded for the job, since after a stale-login swap a newer broker does not know the turn.
  - One function, `finishJob` in `tracked-jobs.mjs`, finishes a job, for the runner, the worker, cancel and reconciliation alike. Under the state lock it decides which outcome wins, writes the `--output` file, keeps a write error as `outputFileError`, and only then publishes the finished record, so the winner is the file's only writer.
  - A full job id is found in any workspace's state, by its entry or its job file. An id in several other workspaces is refused, naming them. Symlinks in the state tree are never followed.
  - Test helpers clear the caller's Claude session variables and use a temporary `CLAUDE_PLUGIN_DATA`. Race tests force their interleavings with barriers (`tests/race-preload.mjs`), not timing windows.
- **The rescue agent waits on one background job** (unreleased). Claude Code moves a Bash call into the background after about 180 s, whatever its timeout, so the single long `task` call ended in an interim "still running" notice and a second one later.
  - The agent launches once with `task --background --json`, then waits with `status <job-id> --wait --timeout-ms 150000 --json` on Bash calls with `timeout: 170000`.
  - After one `stalled` it waits on with `--stall-ms 1800000`, and a second returns a fixed notice with the job id and log path.
  - It returns `result <job-id>` verbatim. It may call `status --wait` and `result` for its own job only, and never relaunches or retries the launch, or cancels.
  - A status call without a JSON `waitOutcome` is a command error, not an outcome. It is repeated at most 3 times; then the agent returns a notice with the job id and the `status` and `result` commands, never nothing.
  - `/codex:rescue --cwd <dir>` passes the same `--cwd` to `task-resume-candidate`.
- **Rescue tasks get write access by default** (unreleased), reviews and diagnosis included: Codex's read-only sandbox cannot write report files or run tests. A "review only, do not modify files" instruction stays in the prompt; `--read-only` asks for a read-only run.
- **`task --output <file>`** (unreleased), for sessions that used `codex exec -o` instead of the companion.
  - The final output is written when the job ends, before it is recorded as finished, by whichever outcome finishes it; a failed job writes its error and hint, a cancelled one the cancel.
  - The path must be absolute and outside the state folder, through symlinks too, and is checked at launch and at write time. Folders are created, and the file is written atomically, 0600.
  - `task --cwd <dir>` is documented as the way to choose Codex's working, and writable, directory.
- **Failure hints** (unreleased). One table, `scripts/lib/error-hints.mjs`, classifies four Codex messages that sessions misread or retried pointlessly: an account or plan problem, a shared app-server holding an old login, a policy refusal, and a thread that never connected. A failed job stores `errorHint` and `errorKind` beside its `errorMessage`, and every place a failure is shown adds the hint.
  - `errorMessage` is the turn's terminal error, which also picks the hint first; an earlier error notification (a reconnect attempt) no longer replaces it. Foreground `task --json` carries it too.
  - Patterns match the known message forms only, after transport prefixes, so a quoted or negated message gets no hint. Broker retirement asks separately whether any error is the stale-login message, so hint order cannot hide it.
- **No broker with an out-of-date login** (unreleased). After `codex login`, the shared broker's app-server kept the old tokens and failed every job, while `codex exec` worked.
  - `broker.json` records `startedAt` and an `authFingerprint` of `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) taken as the broker starts: path, modification time, size and inode. A broker whose auth file no longer matches it, or whose turn failed with the stale-login message, gets no new work: the next job starts a fresh broker. Comparing with the snapshot, not the clock, means an auth file dated in the future causes no churn.
  - A relative `CODEX_HOME` is made absolute once, at the companion's entry point, so the login check, the broker and its app-servers read the same file.
  - The old one is never signalled. Only its record goes, and it exits by itself once idle, under the same rules as any broker. A token refresh that rewrites the file also counts, at the cost of one fresh broker.

## Known limits

These are accepted for now, and documented rather than fixed:

- **`--output` containment is a guard against mistakes.** The path is checked to be outside the plugin's state folder, through symlinks, at launch and again just before the write. A local process that replaces a parent folder with a symlink between that check and the write can still redirect it; containment is not a defence against an adversarial process on the same machine.
- **An explicit app-server endpoint is an override.** An endpoint given by option or by `CODEX_COMPANION_APP_SERVER_ENDPOINT` is used as it is: it bypasses stale-login avoidance and the check that a broker is still the process recorded. `--help` says so.
- **`status --wait` bounds lock waits and process checks, not everything.** Its `--timeout-ms` does not bound `git rev-parse` (workspace resolution) or the scan of other workspaces for a full job id.
- **The top lock guard is never broken automatically.** A `state.lock.breaking.breaking` left by two crashes in a row must be removed by hand; the error names it and says to remove it only if no companion process is running.

## Considered and not taken

| PR | Why not |
|---|---|
| #381, #457 | Session-ownership tracking for brokers: a large change, and a session that crashes leaves stale ownership behind. #660's design makes it unnecessary. |
| #762, #566 | They kill the recorded broker pid when replacing it, which conflicts with #749. An unreachable broker now exits on its own once idle. |
| #680, #490, #836, #580, #652, #361 | Other idle-timeout implementations, all superseded by #660. |
| #453, #685 | Exit or recovery when the app-server dies, superseded by #660. |
| #300, #755, #619, #780, #829 | They bound the SessionEnd shutdown request or its hook timeout. SessionEnd no longer sends a shutdown request after #660, and the 3-second cap applies to the Codex CLI host, not Claude Code. |
| #226, #613, #742 | They loosen the Codex sandbox. Not taken without a specific need. |
| #501, #641 | They auto-accept MCP consent prompts. |
| #692 | It requires inline prompts and forbids heredocs, which conflicts with our prompt-passing fix. |
| #707 | Unsubscribes finished threads so tools don't accumulate inside a long-lived broker. Deferred to a later release: it is careful work, but it overlaps heavily with #660. |

The remaining open upstream PRs were triaged by title, description and files changed, and were not taken. They are large features or new providers, Windows-only changes, duplicates of a merged PR, or docs and test-only changes. Nothing was dropped silently: ask in an issue if you think one should be reconsidered.
