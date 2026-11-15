# About this fork

This is a maintained fork of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc), based on upstream **v1.0.6** (`db52e28`). Upstream has had no commits since 2026-07-08, and many good fixes are waiting as open pull requests.

The fork stays close to upstream. Every upstream pull request we take is merged as its own merge commit, with the contributor's commits and authorship kept. Changes we make ourselves are separate commits prefixed `fork:`. We read every merged diff before running any of its code. We also reviewed the v1.0.6 base for security issues.

This file records every upstream PR we considered and what we decided.

## Merged

| PR | Title | Author | Review note |
|---|---|---|---|
| [#660](https://github.com/openai/codex-plugin-cc/pull/660) | Reap leaked broker sessions across working directories | siimvene | The base of the broker fix. The broker exits by itself once idle, when its `codex app-server` child exits, or when a forwarded request wedges. SessionEnd no longer kills a broker that other sessions share. Stale broker directories are removed only when their broker is provably dead. Reviewed at `8f4eec4`. |
| [#814](https://github.com/openai/codex-plugin-cc/pull/814), in part | clean up abandoned app-server process trees | bretesq | Ported: `process.mjs` (`readProcessStartTime`, `snapshotProcessTree`, identity-checked `terminateProcessTree`), the app-server spawned in its own process group, and the broker stopping the whole app-server tree on shutdown. Not ported: its own idle loop, since #660 already has one, and its job-state idle blocker, because a stale "running" job record would keep a broker alive forever. Reviewed at `4ab2ee4`. |
| [#768](https://github.com/openai/codex-plugin-cc/pull/768) | stop tearing down a live broker that misses the readiness probe | mzl9039 | A 3-second readiness probe and a startup lock. The fork adds a check that a reused broker's recorded start time still matches. Reviewed at `707234c`. |
| [#773](https://github.com/openai/codex-plugin-cc/pull/773) | bound hung broker connects instead of waiting forever | kevin9327 | Bounds each connection attempt. Its `withAppServer` retry change is already covered by #660. Reviewed at `a88d7d5`. |
| [#749](https://github.com/openai/codex-plugin-cc/pull/749) | do not signal stale persisted pids | sylvesterkaczmarek | Teardown signals only a pid spawned in the same call. One test assertion was adjusted to fit #660's design, where the broker, not SessionEnd, retires its record. Reviewed at `1e29da7`. |

## Our own changes

- **Broker idle timeout.** It is set with `CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS` and defaults to 10 minutes; `0` or less disables it. #660's `CODEX_BROKER_IDLE_MS` is still accepted as an alias.
- **Process identity for reused brokers.** `broker.json` records `pidStartedAt`, so a pid reused by another process is never mistaken for a live broker.
- **Acceptance tests.** `tests/fork-broker-lifecycle.test.mjs` pins the broker behaviour we rely on, whichever upstream changes supply it.

## Considered and not taken

| PR | Why not |
|---|---|
| #381, #457 | Session-ownership tracking for brokers: a large change, and a session that crashes leaves stale ownership behind. #660's design makes it unnecessary. |
| #762, #566 | They kill the recorded broker pid when replacing it, which conflicts with #749. An unreachable broker now exits on its own once idle. |
| #680, #490, #836, #580, #652, #361 | Other idle-timeout implementations, all superseded by #660. |
| #453, #685 | Exit or recovery when the app-server dies, superseded by #660. |
| #300, #755, #619, #780, #829 | They bound the SessionEnd shutdown request or its hook timeout. SessionEnd no longer sends a shutdown request after #660, and the 3-second cap applies to the Codex CLI host, not Claude Code. |
| #707 | Unsubscribes finished threads so tools don't accumulate inside a long-lived broker. Deferred to a later release: it is careful work, but it overlaps heavily with #660. |
