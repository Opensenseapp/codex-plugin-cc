import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { writeFileAtomic } from "./fs.mjs";
import { resolveStateRoot } from "./state.mjs";

const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

// The real path of a file that may not exist yet: its nearest existing folder with
// symlinks resolved, and the missing rest appended.
function realPathAllowingMissing(target) {
  const missing = [];
  let current = target;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing.reverse());
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return target;
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// The companion's own state (state.json, job files, broker records) must never be
// overwritten by a report, whether the path names it directly or through a symlink.
function assertOutsideStateFolders(filePath, env) {
  const realPath = realPathAllowingMissing(filePath);
  const folders = [resolveStateRoot(), env[PLUGIN_DATA_ENV]].filter(Boolean).map((folder) => path.resolve(folder));
  for (const folder of folders) {
    if (isInside(filePath, folder) || isInside(realPath, realPathAllowingMissing(folder))) {
      throw new Error(`--output must not point into the Codex plugin's state folder (${folder}).`);
    }
  }
}

// Checks a `task --output` value when the task is launched, so a bad path is refused
// before any work starts. Returns the normalized absolute path, or null without one.
export function resolveOutputFile(value, env = process.env) {
  if (value == null) {
    return null;
  }
  const raw = String(value);
  if (!raw || !path.isAbsolute(raw)) {
    throw new Error(`--output needs an absolute path; got "${raw}".`);
  }
  const filePath = path.resolve(raw);
  assertOutsideStateFolders(filePath, env);
  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  if (stat?.isDirectory()) {
    throw new Error(`--output names a folder, not a file: ${filePath}.`);
  }
  return filePath;
}

// Writes a job's output file: missing folders are created, and the file is written
// atomically, mode 0600. The path is checked again here, because a folder on it may
// have changed since launch. Returns null, or the reason the file was not written; a
// file that cannot be written never fails the job itself.
export function writeOutputFile(filePath, content, env = process.env) {
  if (!filePath) {
    return null;
  }
  try {
    assertOutsideStateFolders(filePath, env);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    assertOutsideStateFolders(filePath, env);
    writeFileAtomic(filePath, content);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
