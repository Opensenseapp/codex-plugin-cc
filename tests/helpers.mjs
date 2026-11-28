import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

// Inside a Claude Code session the shell exports the session's ids and its plugin data
// folder. The companion filters status and result by that session, and writes state
// under CLAUDE_PLUGIN_DATA, so tests run there saw other jobs and wrote into the live
// plugin's state. Clear them for this test process and every child it starts; a test
// that needs one sets it explicitly.
export const CALLER_SESSION_ENV_VARS = ["CODEX_COMPANION_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_COMPANION_TRANSCRIPT_PATH"];
for (const name of CALLER_SESSION_ENV_VARS) {
  delete process.env[name];
}
process.env.CLAUDE_PLUGIN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "codex-plugin-test-data-"));

export function makeTempDir(prefix = "codex-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    shell: options.shell ?? (process.platform === "win32" && !path.isAbsolute(command)),
    windowsHide: true
  });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
}
