// State-storage hardening for this fork (base security review findings CPC-01..03).
//
// Without CLAUDE_PLUGIN_DATA, upstream keeps state in os.tmpdir()/codex-companion, a folder
// another local user (on a shared /tmp) or a sandboxed Codex task (which may write to the temp
// directory) can create or fill first. These tests pin a private fallback root, atomic state
// writes, and teardown that never deletes outside a broker directory the plugin created.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = path.join(ROOT, "plugins", "codex", "scripts", "lib");

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
}

function childEnv(extra = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tempDir("cxf-tmp-") };
  return { ...env, ...extra };
}

// Runs an ES module snippet in a child with the given environment and returns parsed JSON output.
function probe(source, env) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], { env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const STATE = JSON.stringify(path.join(LIB, "state.mjs"));
const LIFECYCLE = JSON.stringify(path.join(LIB, "broker-lifecycle.mjs"));

test("without CLAUDE_PLUGIN_DATA, state lives in a private folder under the home directory", () => {
  const home = tempDir("cxf-home-");
  const workspace = tempDir("cxf-ws-");
  const env = childEnv({ HOME: home });
  const result = probe(
    `import { resolveStateDir, saveState, resolveStateFile } from ${STATE};
     const dir = resolveStateDir(${JSON.stringify(workspace)});
     saveState(${JSON.stringify(workspace)}, { version: 1, config: {}, jobs: [] });
     console.log(JSON.stringify({ dir, file: resolveStateFile(${JSON.stringify(workspace)}) }));`,
    env
  );
  assert.equal(result.status, 0, result.stderr);
  const { dir, file } = JSON.parse(result.stdout);

  const root = path.join(home, ".local", "state", "codex-companion");
  assert.ok(dir.startsWith(root + path.sep), `state dir ${dir} should be under ${root}`);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("XDG_STATE_HOME moves the fallback state root", () => {
  const xdg = tempDir("cxf-xdg-");
  const workspace = tempDir("cxf-ws-");
  const result = probe(
    `import { resolveStateDir } from ${STATE};
     console.log(resolveStateDir(${JSON.stringify(workspace)}));`,
    childEnv({ XDG_STATE_HOME: xdg })
  );
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.trim().startsWith(path.join(xdg, "codex-companion") + path.sep));
});

test("a state root that is a symlink is refused rather than written through", () => {
  const home = tempDir("cxf-home-");
  const elsewhere = tempDir("cxf-elsewhere-");
  fs.mkdirSync(path.join(home, ".local", "state"), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(home, ".local", "state", "codex-companion"));
  const workspace = tempDir("cxf-ws-");

  const result = probe(
    `import { saveState } from ${STATE};
     saveState(${JSON.stringify(workspace)}, { version: 1, config: {}, jobs: [] });`,
    childEnv({ HOME: home })
  );
  assert.notEqual(result.status, 0, "saving through a symlinked state root must fail");
  assert.match(result.stderr, /state root/i);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test("readers never see a partially written state file", async () => {
  const home = tempDir("cxf-home-");
  const workspace = tempDir("cxf-ws-");
  const env = childEnv({ HOME: home });
  const big = Array.from({ length: 200 }, (_, index) => ({ id: `job-${index}`, status: "completed", summary: "x".repeat(400) }));

  const init = probe(
    `import { saveState, resolveStateFile } from ${STATE};
     saveState(${JSON.stringify(workspace)}, { version: 1, config: {}, jobs: [] });
     console.log(resolveStateFile(${JSON.stringify(workspace)}));`,
    env
  );
  assert.equal(init.status, 0, init.stderr);
  const stateFile = init.stdout.trim();

  const writer = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import fs from "node:fs";
       import { saveState } from ${STATE};
       const jobs = ${JSON.stringify(big)};
       const deadline = Date.now() + 1500;
       while (Date.now() < deadline) {
         fs.writeFileSync(${JSON.stringify(path.join(workspace, "marker"))}, "1");
         saveState(${JSON.stringify(workspace)}, { version: 1, config: { n: Date.now() }, jobs });
       }`
    ],
    { env, stdio: "ignore" }
  );
  const done = new Promise((resolve) => writer.on("close", resolve));

  let reads = 0;
  let torn = 0;
  let finished = false;
  done.then(() => {
    finished = true;
  });
  while (!finished) {
    try {
      JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {
      torn += 1;
    }
    reads += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(reads > 50, `only ${reads} reads happened`);
  assert.equal(torn, 0, `${torn} of ${reads} reads saw a partially written state file`);
});

test("broker teardown never deletes files outside a broker directory the plugin created", () => {
  const victims = tempDir("cxf-victims-");
  const files = ["broker.pid", "broker.log", "broker.sock"].map((name) => path.join(victims, name));
  files.forEach((file) => fs.writeFileSync(file, "keep me\n"));

  const result = probe(
    `import { teardownBrokerSession } from ${LIFECYCLE};
     teardownBrokerSession({
       endpoint: "unix:" + ${JSON.stringify(files[2])},
       pidFile: ${JSON.stringify(files[0])},
       logFile: ${JSON.stringify(files[1])},
       sessionDir: ${JSON.stringify(victims)}
     });`,
    childEnv()
  );
  assert.equal(result.status, 0, result.stderr);
  for (const file of files) {
    assert.ok(fs.existsSync(file), `${path.basename(file)} outside a managed broker dir was deleted`);
  }
});

test("broker teardown still cleans up a broker directory the plugin created", () => {
  const tmp = tempDir("cxf-tmp-");
  const result = probe(
    `import fs from "node:fs";
     import path from "node:path";
     import { createBrokerSessionDir, teardownBrokerSession } from ${LIFECYCLE};
     const dir = createBrokerSessionDir();
     for (const name of ["broker.pid", "broker.log"]) fs.writeFileSync(path.join(dir, name), "x");
     teardownBrokerSession({
       endpoint: "unix:" + path.join(dir, "broker.sock"),
       pidFile: path.join(dir, "broker.pid"),
       logFile: path.join(dir, "broker.log"),
       sessionDir: dir
     });
     console.log(JSON.stringify({ dir, exists: fs.existsSync(dir) }));`,
    childEnv({ TMPDIR: tmp })
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).exists, false);
});
