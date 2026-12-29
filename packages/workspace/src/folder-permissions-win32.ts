import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, toNamespacedPath } from "node:path";
import { globalConfigDir, mkSecretDir } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";
import { assertWindowsHomeWriters, exactlyPrivateDir, windowsAclCommand, windowsAclQuote, windowsHomeAcl } from "./private-dir.js";
import { win32ProcessBinding } from "./win32-process.js";
import { localWriterGapWin32 } from "./windows-writer-check.js";
import { windowsHomeWriter } from "./windows-writer-gap.js";

const ADMINISTRATORS = "S-1-5-32-544";
const UNCONFIRMED = "Cotal couldn't confirm the folder's permissions. Check again.";

function backupRoot(): string {
  const config = resolve(globalConfigDir()), home = resolve(homeCotalDir());
  return privateOutsideHome(config, home);
}

function privateOutsideHome(folder: string, home: string): string {
  const fromHome = relative(home, folder);
  const outsideHome = fromHome === ".." || fromHome.startsWith("..\\") || /^[a-z]:\\/i.test(fromHome);
  if (!/^[a-z]:\\.+/i.test(folder) || /[\p{C}*?:]/u.test(folder.slice(3)) || !outsideHome || localWriterGapWin32(folder, true))
    throw new Error("No private directory outside the Cotal home");
  return folder;
}

/** Local review and lock, outside the folder whose ACL they authorize changing. */
export function windowsFolderReviewFile(): string {
  const home = resolve(homeCotalDir());
  const runtime = privateOutsideHome(resolve(tmpdir()), home);
  const name = createHash("sha256").update(home.toLowerCase()).digest("hex");
  const file = join(runtime, `cotal-folder-permissions-${name}.json`);
  for (const entry of [file, `${file}.lock`]) {
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || localWriterGapWin32(entry, true))) throw new Error("Folder permissions review is not private");
  }
  return file;
}

function pinPath(path: string) {
  return win32ProcessBinding().pinDirectory(toNamespacedPath(path));
}

function inspect(path: string, identity: string, lookupNames = false) {
  const native = win32ProcessBinding(), self = native.userSid(), target = toNamespacedPath(path);
  const security = native.securityInfo(target, true);
  if (!security.directory || security.reparse || security.canChangePermissions !== true || security.daclControl === undefined ||
      ![self, ADMINISTRATORS].includes(security.owner) || localWriterGapWin32(dirname(path), true)) return;
  const writer = windowsHomeWriter(security, self);
  // The reader cannot describe an unfamiliar ACE or compare its full contents.
  if (!writer || !security.dacl || security.dacl.some(ace => ace.type !== 0 && ace.type !== 1)) return;
  const key = createHash("sha256").update(JSON.stringify([path, self, identity, security])).digest("hex");
  const named = lookupNames ? native.securityInfo(target, false, true) : security;
  const reasons = security.dacl.flatMap(ace => {
    const accountName = named.dacl?.find(entry => entry.sid === ace.sid)?.accountName;
    return windowsHomeWriter({ ...security, dacl: [{ ...ace, accountName }] }, self) ?? [];
  });
  return { key, self, found: `The Cotal folder ${path} ${[...new Set(reasons)].join(" and ")}.` };
}

/** A read-only local offer. Applying it repeats the inspection while the path is pinned. */
export function windowsFolderPermissions() {
  if (process.platform !== "win32") return;
  const path = resolve(homeCotalDir());
  if (!/^[a-z]:\\.+/i.test(path) || /[\p{C}*?:]/u.test(path.slice(3)) || path.slice(3).split("\\").some(part => /[ .]$/.test(part))) return;
  try {
    const pinned = pinPath(path);
    try {
      const checked = inspect(path, pinned.identity, true);
      if (!checked) return;
      return {
        key: checked.key, found: checked.found,
        change: `${checked.found} Afterwards only this account, Windows itself and administrators will have access to this folder and what inherits its permissions. Other accounts lose read and write access there, except where a file or folder has its own entry. Cotal does not check what is already in the folder. Fix the folder's permissions?`,
        finish: <T extends { step: string; outcome: string; found: string }>(review: string, step: T, stale: () => Error, signal: AbortSignal) =>
          finish(path, checked.key, review, step, stale, signal),
      };
    } finally { pinned.close(); }
  } catch { return; }
}

function finish<T extends { step: string; outcome: string; found: string }>(path: string, key: string, review: string, step: T, stale: () => Error, signal: AbortSignal) {
  let home: ReturnType<typeof pinPath> | undefined;
  try {
    let current;
    try {
      home = pinPath(path);
      current = inspect(path, home.identity);
      if (current?.key !== key || resolve(homeCotalDir()) !== path) throw stale();
    } catch { throw stale(); }
    signal.throwIfAborted();
    unlinkSync(review);
    let restore: string;
    try {
      restore = saveHomeAcl(path);
    } catch {
      return { steps: [{ ...step, failed: "Cotal couldn't save the old folder permissions. Nothing was changed." }], repaired: false, remaining: [] };
    }
    try { if (inspect(path, home.identity)?.key !== key) throw stale(); } catch { throw stale(); }
    signal.throwIfAborted();
    try {
      const native = win32ProcessBinding();
      native.replaceAccessList(toNamespacedPath(path), windowsHomeAcl(current.self));
      const security = native.securityInfo(toNamespacedPath(path));
      assertWindowsHomeWriters(path, () => ({ security, self: current.self }));
      if (!exactlyPrivateDir(security, current.self)) throw new Error("The repaired access list is not private");
      const changed = `Only this account, Windows itself and administrators now have access to ${path} and what inherits its permissions. Items with their own access entries keep those entries. Cotal did not check the folder's contents. ${restore}`;
      return { steps: [{ ...step, changed }], repaired: true };
    } catch {
      return { steps: [{ ...step, failed: UNCONFIRMED, changed: restore }], repaired: false };
    }
  } finally { home?.close(); }
}

function saveHomeAcl(path: string): string {
  const config = backupRoot(), root = pinPath(config);
  try {
    if (backupRoot() !== config) throw new Error("The backup directory changed");
    const folder = mkdtempSync(join(config, "folder-permissions-"));
    mkSecretDir(folder);
    const saved = join(folder, "home.acl"), destination = pinPath(folder);
    try {
      const native = win32ProcessBinding();
      if (!exactlyPrivateDir(native.securityInfo(toNamespacedPath(folder)), native.userSid())) throw new Error("The backup directory is not private");
      execFileSync(join(native.systemDirectory(), "icacls.exe"), [path, "/save", saved], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
      const backup = lstatSync(saved);
      if (!backup.isFile() || backup.size === 0) throw new Error("The backup is empty");
    } finally { destination.close(); }
    // The file holds the folder's name on its first line and its list on the second.
    return `To restore the saved access list, run in PowerShell:\n${windowsAclCommand(path, `([System.IO.File]::ReadAllLines(${windowsAclQuote(saved)}, [System.Text.Encoding]::Unicode))[1]`)}`;
  } finally { root.close(); }
}
