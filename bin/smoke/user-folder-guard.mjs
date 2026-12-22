/**
 * The runtime guard that keeps smoke suites out of the real OS user's Cotal folder.
 *
 * `COTAL_HOME` moves the Cotal home but not the OS user's own folder (`userCotalDir()` in
 * `@cotal-ai/workspace`), which only `HOME`, `USERPROFILE` or `LOCALAPPDATA` move. The shard runner
 * hashes every entry there that `COTAL_HOME` does not move before and after each suite, and a
 * changed hash, a new entry or a removed one fails that suite by name.
 *
 * This guard is the acceptance: it watches the real folder, so it catches a write whatever path or
 * helper made it. `smoke:user-home-census` is the early warning: it reads source and catches a new
 * suite before it runs, and it can miss a writer reached through a helper it does not name.
 *
 * The real home is `os.userInfo().homedir`, which comes from the operating system's account record
 * and not from `HOME`, so a suite that moves `HOME` cannot move what this watches.
 * `SMOKE_USER_FOLDER_GUARD_HOME` replaces it for the runner's own smoke, which proves the guard
 * without writing into the real folder; the runner reads it once, from its own environment.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

/** The entries under the OS user's Cotal folder that `COTAL_HOME` does not move. */
export const USER_FOLDER_ENTRIES = ["telemetry.json", "conversation-device"];

/** The real OS user's Cotal folder: POSIX `~/.cotal`, Windows `<home>\AppData\Local\Cotal`. */
export function realUserCotalDir(env = process.env) {
  const home = env.SMOKE_USER_FOLDER_GUARD_HOME ?? userInfo().homedir;
  return process.platform === "win32" ? join(home, "AppData", "Local", "Cotal") : join(home, ".cotal");
}

/** Each path under the watched entries, mapped to its kind, mode and content digest. An absent entry adds nothing. */
export function snapshotUserFolder(dir) {
  const out = new Map();
  const walk = (path) => {
    let stat;
    try { stat = lstatSync(path); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    const mode = (stat.mode & 0o7777).toString(8);
    if (stat.isSymbolicLink()) out.set(path, `link ${readlinkSync(path)}`);
    else if (stat.isDirectory()) {
      out.set(path, `dir ${mode}`);
      for (const name of readdirSync(path).sort()) walk(join(path, name));
    } else if (stat.isFile()) out.set(path, `file ${mode} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`);
    else out.set(path, `special ${mode}`);
  };
  for (const entry of USER_FOLDER_ENTRIES) walk(join(dir, entry));
  return out;
}

/** What differs between two snapshots, one `new`, `changed` or `removed` line per path, sorted. */
export function userFolderChanges(before, after) {
  const lines = [];
  for (const [path, was] of before) {
    const now = after.get(path);
    if (now === undefined) lines.push(`removed ${path}`);
    else if (now !== was) lines.push(`changed ${path}`);
  }
  for (const path of after.keys()) if (!before.has(path)) lines.push(`new ${path}`);
  return lines.sort();
}
