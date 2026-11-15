import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDir } from "./helpers.mjs";
import {
  clearBrokerSession,
  ensureBrokerSession,
  loadBrokerSession,
  reapBrokerSessions,
  saveBrokerSession,
  teardownBrokerSession,
  waitForBrokerEndpoint
} from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { getSessionRuntimeStatus } from "../plugins/codex/scripts/lib/codex.mjs";
import { readProcessStartTime } from "../plugins/codex/scripts/lib/process.mjs";
import net from "node:net";

function makeSessionDir(tmpDir, name, pidContents, { managed = true } = {}) {
  const sessionDir = path.join(tmpDir, name);
  fs.mkdirSync(sessionDir, { recursive: true });
  if (managed) {
    fs.writeFileSync(path.join(sessionDir, "broker.managed"), "test marker\n", "utf8");
  }
  if (pidContents !== undefined) {
    fs.writeFileSync(path.join(sessionDir, "broker.pid"), pidContents, "utf8");
  }
  return sessionDir;
}

function findDeadPid() {
  // Spawn-free approach: walk down from a high pid until one is not alive.
  for (let pid = 999_999; pid > 900_000; pid -= 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") {
        return pid;
      }
    }
  }
  throw new Error("could not find a dead pid to test with");
}

test("reapBrokerSessions removes only dirs whose recorded broker pid is dead", async () => {
  const tmpDir = makeTempDir();
  const deadPid = findDeadPid();

  const deadDir = makeSessionDir(tmpDir, "cxc-dead", `${deadPid}\n`);
  const liveDir = makeSessionDir(tmpDir, "cxc-live", `${process.pid}\n`);
  const pidlessDir = makeSessionDir(tmpDir, "cxc-pidless");
  const tornDir = makeSessionDir(tmpDir, "cxc-torn", "");
  const garbageDir = makeSessionDir(tmpDir, "cxc-garbage", "not-a-pid\n");
  const zeroDir = makeSessionDir(tmpDir, "cxc-zero", "0\n");
  const unrelatedDir = makeSessionDir(tmpDir, "other-prefix", `${deadPid}\n`);
  const unmarkedDir = makeSessionDir(tmpDir, "cxc-user-work", `${deadPid}\n`, { managed: false });
  fs.writeFileSync(path.join(unmarkedDir, "important.txt"), "user file", "utf8");

  await reapBrokerSessions({ tmpDir });

  assert.equal(fs.existsSync(deadDir), false, "dead-pid dir should be removed");
  assert.equal(
    fs.existsSync(path.join(unmarkedDir, "important.txt")),
    true,
    "a dir without the ownership marker is never deleted, dead pid or not"
  );
  assert.equal(fs.existsSync(liveDir), true, "live-pid dir must never be touched");
  assert.equal(fs.existsSync(pidlessDir), true, "dir without broker.pid is not a broker session");
  assert.equal(fs.existsSync(tornDir), true, "empty pid file may be a torn write; leave it");
  assert.equal(fs.existsSync(garbageDir), true, "unparseable pid file is left alone");
  assert.equal(fs.existsSync(zeroDir), true, "pid 0 is never treated as a signalable broker");
  assert.equal(fs.existsSync(unrelatedDir), true, "non cxc- prefixed dirs are ignored");
});

test("getSessionRuntimeStatus reports shared only while the recorded broker pid is alive", () => {
  const workspace = makeTempDir();
  const sessionDir = makeTempDir();
  const endpoint = `unix:${path.join(sessionDir, "broker.sock")}`;

  saveBrokerSession(workspace, { endpoint, pid: process.pid });
  assert.equal(getSessionRuntimeStatus({}, workspace).mode, "shared");

  saveBrokerSession(workspace, { endpoint, pid: findDeadPid() });
  assert.equal(getSessionRuntimeStatus({}, workspace).mode, "direct");

  clearBrokerSession(workspace);
  assert.equal(getSessionRuntimeStatus({}, workspace).mode, "direct");
});

test("getSessionRuntimeStatus falls back to socket presence for records without a pid", () => {
  const workspace = makeTempDir();
  const sessionDir = makeTempDir();
  const socketPath = path.join(sessionDir, "broker.sock");

  saveBrokerSession(workspace, { endpoint: `unix:${socketPath}` });
  assert.equal(getSessionRuntimeStatus({}, workspace).mode, "direct", "missing socket file means no runtime");

  fs.writeFileSync(socketPath, "", "utf8");
  assert.equal(getSessionRuntimeStatus({}, workspace).mode, "shared", "present socket is the best available signal");

  clearBrokerSession(workspace);
});

test("getSessionRuntimeStatus env override wins and an empty override masks the record", () => {
  const workspace = makeTempDir();
  const sessionDir = makeTempDir();
  const socketPath = path.join(sessionDir, "broker.sock");
  fs.writeFileSync(socketPath, "", "utf8");

  saveBrokerSession(workspace, { endpoint: `unix:${socketPath}`, pid: process.pid });

  const env = { CODEX_COMPANION_APP_SERVER_ENDPOINT: "" };
  assert.equal(getSessionRuntimeStatus(env, workspace).mode, "direct", "empty env override masks the record");

  env.CODEX_COMPANION_APP_SERVER_ENDPOINT = `unix:${socketPath}`;
  assert.equal(getSessionRuntimeStatus(env, workspace).mode, "shared");

  const missing = path.join(sessionDir, "gone.sock");
  env.CODEX_COMPANION_APP_SERVER_ENDPOINT = `unix:${missing}`;
  assert.equal(getSessionRuntimeStatus(env, workspace).mode, "direct", "stale env endpoint is not reported as live");

  clearBrokerSession(workspace);
});

test("loadBrokerSession round-trips and clearBrokerSession removes the record", () => {
  const workspace = makeTempDir();
  const session = { endpoint: "unix:/tmp/nowhere.sock", pid: 12345 };
  saveBrokerSession(workspace, session);
  assert.deepEqual(loadBrokerSession(workspace), session);
  clearBrokerSession(workspace);
  assert.equal(loadBrokerSession(workspace), null);
});

test("ensureBrokerSession reuses a live broker whose endpoint does not answer the probe", async () => {
  const workspace = makeTempDir();
  // Use this test process as the "broker": it is unquestionably alive and it is not
  // listening on the endpoint, so the readiness probe must fail. A broker that is
  // mid-turn behaves the same way — its event loop is busy and it misses the probe
  // window. Failing the probe must not be treated as "the broker is gone".
  // Keep the broker's own session dir separate from the workspace: the buggy path
  // unlinks sessionDir, and we still need the workspace to exist afterwards.
  const sessionDir = path.join(workspace, "broker-session");
  fs.mkdirSync(sessionDir, { recursive: true });
  const session = {
    endpoint: "unix:/tmp/codex-plugin-test-not-listening/broker.sock",
    pidFile: path.join(sessionDir, "broker.pid"),
    logFile: path.join(sessionDir, "broker.log"),
    sessionDir,
    pid: process.pid,
    // The fork reuses a slow broker only when its recorded start time matches too.
    pidStartedAt: readProcessStartTime(process.pid)
  };
  fs.writeFileSync(session.pidFile, String(process.pid));
  fs.writeFileSync(session.logFile, "");
  saveBrokerSession(workspace, session);

  let killed = false;
  const result = await ensureBrokerSession(workspace, {
    killProcess: () => {
      killed = true;
    }
  });

  assert.equal(killed, false, "a live broker must never be killed after a failed probe");
  assert.equal(result?.pid, process.pid, "the live broker session must be reused");
  assert.equal(loadBrokerSession(workspace)?.pid, process.pid, "its state must be kept");
  assert.equal(fs.existsSync(session.logFile), true, "its log must not be unlinked");
});

test("ensureBrokerSession serializes concurrent callers so only one broker is created", async () => {
  const workspace = makeTempDir();
  const created = [];
  let counter = 0;

  // Both callers start with no persisted session. Without the lock they each spawn a
  // broker and the last writer wins, orphaning the other broker and its app-server.
  const options = {
    createBrokerEndpoint: (sessionDir) => `unix:${sessionDir}/broker.sock`,
    scriptPath: path.join(workspace, "fake-broker.mjs"),
    timeoutMs: 1000
  };
  fs.writeFileSync(
    options.scriptPath,
    [
      'import net from "node:net";',
      'const endpointIndex = process.argv.indexOf("--endpoint");',
      'const target = process.argv[endpointIndex + 1].replace(/^unix:/, "");',
      "net.createServer(() => {}).listen(target);",
      "setTimeout(() => {}, 60000);"
    ].join("\n")
  );

  const spy = { ...options, onSpawn: () => created.push(++counter) };
  const [a, b] = await Promise.all([
    ensureBrokerSession(workspace, spy),
    ensureBrokerSession(workspace, spy)
  ]);

  assert.ok(a, "first caller must get a session");
  assert.ok(b, "second caller must get a session");
  assert.equal(a.endpoint, b.endpoint, "concurrent callers must share one broker");

  for (const session of [a, b]) {
    try {
      if (session?.pid) process.kill(session.pid);
    } catch {
      // Already gone.
    }
  }
});

function hangingConnection() {
  return {
    setTimeout() {},
    on() {
      return this;
    },
    removeAllListeners() {},
    end() {},
    destroy() {}
  };
}

test("waitForBrokerEndpoint returns false when connect hangs past the timeout", { timeout: 2000 }, async (t) => {
  const originalCreateConnection = net.createConnection;
  net.createConnection = hangingConnection;
  t.after(() => {
    net.createConnection = originalCreateConnection;
  });

  const started = Date.now();
  const ready = await waitForBrokerEndpoint("unix:/tmp/codex-hung-broker.sock", 150);

  assert.equal(ready, false);
  assert.equal(Date.now() - started < 1000, true);
});

test("teardownBrokerSession does not treat persisted pid metadata as process ownership", () => {
  const killed = [];

  teardownBrokerSession({
    pid: 1234,
    killProcess(pid) {
      killed.push(pid);
    }
  });

  assert.deepEqual(killed, []);
});

test("teardownBrokerSession may terminate a process explicitly owned by the caller", () => {
  const killed = [];

  teardownBrokerSession({
    ownedPid: 1234,
    killProcess(pid) {
      killed.push(pid);
    }
  });

  assert.deepEqual(killed, [1234]);
});
