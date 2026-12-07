/** The Windows writer check against real folders, read through the shipped native binding. Run only on
 *  a Windows runner. icacls, addressed by SID so its output language does not matter, sets up each
 *  case; the check itself never runs it. */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { win32ProcessBinding } from "../src/win32-process.js";
import { localWriterGapWin32 } from "../src/windows-writer-check.js";

assert.equal(process.platform, "win32", "this suite requires a native Windows runner");
const USERS = "*S-1-5-32-545";
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (!condition) console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail));
  assert.ok(condition, name);
  console.log(`PASS ${name}`);
};
const icacls = (...args: string[]) => execFileSync("icacls", args, { stdio: "pipe" });
const root = mkdtempSync(join(tmpdir(), "win32-writer-"));
const fresh = (name: string) => {
  const folder = join(root, name);
  mkdirSync(join(folder, "bin"), { recursive: true });
  const exe = join(folder, "bin", "agent.exe");
  writeFileSync(exe, "MZ");
  return { folder, bin: join(folder, "bin"), exe };
};
try {
  const binding = win32ProcessBinding();
  const self = binding.userSid();

  // N1: an install this account just made in its own profile reads clean, through C:\ and C:\Users.
  const clean = fresh("clean");
  const started = performance.now();
  const gap = localWriterGapWin32(clean.exe);
  console.log(JSON.stringify({ readMs: Math.round(performance.now() - started) }));
  check("N1 a fresh install in this account's profile has no gap", gap === undefined, gap);

  // N2: the reader reports the entry's kind, owner and inherited ACEs as Windows stores them.
  const file = binding.securityInfo(clean.exe);
  const folder = binding.securityInfo(clean.bin);
  check("N2 the reader reports a file and a folder, neither a link", !file.directory && folder.directory && !file.reparse && !folder.reparse, { file, folder });
  check("N2 the reader reports inherited ACEs with their SIDs", file.dacl !== null && file.dacl.some((ace) => (ace.flags & 0x10) !== 0 && ace.sid === self), file);

  // N3: Users granted modify on the entry is a gap at the entry.
  const writable = fresh("writable");
  icacls(writable.exe, "/grant", `${USERS}:(M)`);
  const n3 = localWriterGapWin32(writable.exe);
  check("N3 Users with modify on the entry is a gap there", n3?.path === writable.exe && /write/.test(n3.reason), n3);

  // N4: Users granted delete-child on the folder above is a gap at that folder.
  const parent = fresh("parent");
  icacls(parent.bin, "/grant", `${USERS}:(DC)`);
  const n4 = localWriterGapWin32(parent.exe);
  check("N4 Users with delete-child on the parent is a gap at the parent", n4?.path === parent.bin && /delete its contents/.test(n4.reason), n4);

  // N5: Users granted change-permissions on a folder further up is a gap at that folder.
  const ancestor = fresh("ancestor");
  icacls(ancestor.folder, "/grant", `${USERS}:(WDAC)`);
  const n5 = localWriterGapWin32(ancestor.exe);
  check("N5 Users with change-permissions on an ancestor is a gap at that ancestor", n5?.path === ancestor.folder && /permissions/.test(n5.reason), n5);

  // N6: Users granted add-file on a folder above is not a gap; nothing existing is replaced.
  const additive = fresh("additive");
  icacls(additive.folder, "/grant", `${USERS}:(WD,AD)`);
  const n6 = localWriterGapWin32(additive.exe);
  check("N6 Users with add-file and add-subfolder on an ancestor is not a gap", n6 === undefined, n6);

  // N7: a junction in the path is read as itself, not followed, and refused.
  const target = fresh("target");
  const junction = join(root, "junction");
  symlinkSync(target.folder, junction, "junction");
  const n7 = localWriterGapWin32(join(junction, "bin", "agent.exe"));
  check("N7 a junction above the entry is a gap at the junction", n7?.path === junction && n7.reason === "is a link, junction or other reparse point", n7);

  // N8: a missing entry cannot be read, so it is a gap, not a pass.
  const missing = join(root, "missing", "agent.exe");
  const n8 = localWriterGapWin32(missing);
  check("N8 a missing entry is a gap", n8?.path === missing && n8.reason === "could not be read", n8);
  console.log("win32-writer-native: all checks passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
