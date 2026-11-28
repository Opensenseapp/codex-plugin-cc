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
