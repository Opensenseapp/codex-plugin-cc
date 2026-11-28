import os from "node:os";
import path from "node:path";
import process from "node:process";

// Where Codex keeps its configuration and login: $CODEX_HOME, else ~/.codex.
export function resolveCodexHome(env = process.env) {
  return path.resolve(env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

// The file `codex login` writes. Codex can keep the login in the system keyring
// instead, and then this file may not exist.
export function resolveCodexAuthFile(env = process.env) {
  return path.join(resolveCodexHome(env), "auth.json");
}

// A relative CODEX_HOME means a folder relative to the directory it was set in, but the
// broker, its app-server and a job's own app-server start in the job's workspace. The
// companion therefore makes it absolute once, when it starts, against its own working
// directory; the login check and every child it starts then use that same path.
export function normalizeCodexHomeEnv(env = process.env, cwd = process.cwd()) {
  if (env.CODEX_HOME && !path.isAbsolute(env.CODEX_HOME)) {
    env.CODEX_HOME = path.resolve(cwd, env.CODEX_HOME);
  }
  return env.CODEX_HOME || null;
}
