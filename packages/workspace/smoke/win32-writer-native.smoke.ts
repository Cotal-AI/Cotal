/** The Windows writer check against real folders, read through the shipped native binding. Run only on
 *  a Windows runner. icacls, addressed by SID so its output language does not matter, sets up each
 *  case; the check itself never runs it. */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { win32ProcessBinding } from "../src/win32-process.js";
import { localWriterGapWin32 } from "../src/windows-writer-check.js";
import { hardenPrivate } from "@cotal-ai/core";
import { exactlyPrivateDir, exactlyPrivateFile, keepPrivateDir, keepSecretFile, lookBeforeHardening } from "../src/private-dir.js";
import { assertCotalHomeWriteProtection, prepareCotalHomeForWrite } from "../src/protected-records.js";
import { CommandFailure } from "../src/output.js";
import { windowsFolderPermissions, windowsFolderReviewFile } from "../src/folder-permissions-win32.js";

assert.equal(process.platform, "win32", "this suite requires a native Windows runner");
const USERS = "*S-1-5-32-545";
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (!condition) console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail));
  assert.ok(condition, name);
  console.log(`PASS ${name}`);
};
const icacls = (...args: string[]) => execFileSync("icacls", args, { stdio: "pipe" });

function cotalHomeRemedy(reason = /lets Users \(S-1-5-32-545\) write, delete; nothing was written/): string {
  try { prepareCotalHomeForWrite(); }
  catch (error) {
    assert.ok(error instanceof CommandFailure);
    assert.equal(error.code, "PERMISSION_DENIED");
    assert.match(error.message, reason);
    assert.ok(error.remedy);
    assert.match(error.remedy, /SetSecurityDescriptorSddlForm.*SetAccessControl/);
    return error.remedy;
  }
  return assert.fail("expected Cotal home write refusal");
}

function powershell(script: string, executable = "powershell.exe"): string {
  return execFileSync(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8", stdio: "pipe", windowsHide: true, timeout: 15_000 });
}

function runRemedy(remedy: string, executable?: string): void {
  powershell(`${remedy}\nif (-not $?) { exit 1 }`, executable);
}

function clearDacl(path: string): void {
  powershell(`
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class FixtureAcl {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    public static extern uint SetNamedSecurityInfo(string path, int kind, uint flags, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
}
'@
$zero = [IntPtr]::Zero
$errorCode = [FixtureAcl]::SetNamedSecurityInfo('${path.replace(/['‘’‚‛]/g, "$&$&")}', 1, [uint32]2147483652, $zero, $zero, $zero, $zero)
if ($errorCode -ne 0) { throw "Setting the fixture's null DACL failed: $errorCode" }
`);
}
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
  const checkChangePermissions = (home: string, expected: boolean): void => {
    const { canChangePermissions, changePermissionsError } = binding.securityInfo(home, true);
    check(`Cotal home: WRITE_DAC permission is ${expected}`, canChangePermissions === expected && changePermissionsError === (expected ? undefined : 5), {
      canChangePermissions: canChangePermissions ?? null, windowsError: changePermissionsError ?? null,
    });
  };
  {
    const call = binding.securityInfo as (...given: unknown[]) => ReturnType<typeof binding.securityInfo>;
    assert.deepEqual(call(root, undefined), call(root), "a switch that is undefined is off");
    assert.equal(call(root, true).canChangePermissions, true);
    assert.throws(() => call(root, "true"), /boolean/);
    assert.throws(() => call(root, true, true, true), /at most/);
    check("the security read takes only the switches it knows", true);
  }
  const elevated = (): boolean => powershell("([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)").trim() === "True";
  function checkRepairOwners(): void {
    if (!elevated()) { console.log("SKIP setting Administrators and SYSTEM owners requires elevation"); return; }
    const shells = ["powershell.exe"];
    try { powershell("$PSVersionTable.PSVersion.Major", "pwsh.exe"); shells.push("pwsh.exe"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const executable of shells) for (const owner of ["S-1-5-32-544", "S-1-5-19", "S-1-5-18"]) {
      const home = join(root, `home owned by ${owner} for ${executable}`);
      mkdirSync(home);
      hardenPrivate(home, "dir");
      icacls(home, "/grant:r", `*${self}:(OI)(CI)(M)`, `${USERS}:(M)`);
      // A folder that only the system may change: administrators have no entry in its list.
      const system = owner === "S-1-5-18";
      icacls(home, "/setowner", `*${owner}`);
      if (system) icacls(home, "/remove:g", "*S-1-5-32-544");
      assert.equal(binding.securityInfo(home).owner, owner);
      if (system) checkChangePermissions(home, false);
      process.env.COTAL_HOME = home;
      const group = () => powershell(`[System.IO.DirectoryInfo]::new('${home.replaceAll("'", "''")}').GetAccessControl('Group').GetGroup([Security.Principal.SecurityIdentifier]).Value`).trim();
      const before = group();
      const remedy = owner === "S-1-5-32-544" ? cotalHomeRemedy() : cotalHomeRemedy(system ? /lets Users .*An administrator/ : /owned by another account.*An administrator/);
      runRemedy(remedy, executable);
      const after = binding.securityInfo(home);
      assert.equal(after.owner, "S-1-5-32-544");
      assert.equal(group(), before);
      check(`Cotal home: ${executable} repairs the list for ${owner} without changing its group`, exactlyPrivateDir(after, self));
    }
  }
  function checkFolderButton() {
    // Its folders get lists of their own, so they stay out of the root that the cells below build on.
    const root = mkdtempSync(join(tmpdir(), "win32-button-"));
    const config = join(root, "config", "cotal"), parent = join(root, "button homes"), reviewDir = join(root, "reviews");
    const keys = ["COTAL_HOME", "XDG_CONFIG_HOME", "TEMP", "TMP"] as const;
    const prior = keys.map(key => process.env[key]);
    try {
      for (const dir of [root, config, parent, reviewDir]) { mkdirSync(dir, { recursive: true }); hardenPrivate(dir, "dir"); }
      process.env.XDG_CONFIG_HOME = join(root, "config");
      process.env.TEMP = process.env.TMP = reviewDir;
      icacls(parent, "/grant", `${USERS}:(OI)(CI)(IO)(M)`);
      const step = { step: "folder-permissions", outcome: "fix", found: "The home can be written by another account." };
      const stale = () => new Error("changed, check again");
      const signal = new AbortController().signal;
      for (const name of ["explicit", "inherited", "both", "new items"]) {
        const home = join(parent, name);
        mkdirSync(home);
        if (name === "explicit" || name === "new items") hardenPrivate(home, "dir");
        if (name !== "inherited") icacls(home, "/grant", `${USERS}:${name === "new items" ? "(OI)(CI)(IO)" : ""}(M)`);
        process.env.COTAL_HOME = home;
        const before = binding.securityInfo(home);
        const offer = windowsFolderPermissions();
        assert.ok(offer, `Windows folder repair offer for ${name}`);
        assert.match(offer.change, /Users .*lose read and write access/);
        const review = windowsFolderReviewFile();
        writeFileSync(review, "fixture review");
        icacls(home, "/grant", "*S-1-5-11:(RX)");
        assert.throws(() => offer.finish(review, step, stale, signal), /changed, check again/);
        const changed = binding.securityInfo(home);
        assert.notDeepEqual(changed, before);
        const fresh = windowsFolderPermissions()!;
        const result = fresh.finish(review, step, stale, signal);
        assert.equal(result.repaired, true, JSON.stringify(result));
        assert.throws(() => fresh.finish(review, step, stale, signal), /changed, check again/);
        assert.equal(windowsFolderPermissions(), undefined);
        assert.ok(exactlyPrivateDir(binding.securityInfo(home), self));
        assert.equal(binding.securityInfo(home).owner, changed.owner, `the owner stays for ${name}`);
        const applied = result.steps[0] as typeof step & { changed: string };
        assert.match(applied.changed, /Items with their own access entries keep those entries/);
        runRemedy(applied.changed.split("\n")[1]!);
        // .NET puts the entries of a list in its own order; every entry is back.
        const entries = (dacl: typeof changed.dacl) => dacl?.map(ace => JSON.stringify(ace)).sort();
        assert.deepEqual(entries(binding.securityInfo(home).dacl), entries(changed.dacl), `restores the access list for ${name}`);
      }
      icacls(parent, "/grant", `${USERS}:(M)`);
      process.env.COTAL_HOME = join(parent, "explicit");
      assert.equal(windowsFolderPermissions(), undefined, "a writable parent leaves the repair manual");
      hardenPrivate(parent, "dir");
      icacls(parent, "/grant", `${USERS}:(OI)(CI)(IO)(M)`);
      const parentSecurity = binding.securityInfo(parent);
      const usersGrants = parentSecurity.dacl?.filter(ace => ace.sid === USERS.slice(1) && ace.type === 0);
      assert.ok(usersGrants?.length && usersGrants.every(ace => (ace.flags & 0x8) !== 0), `expected only inherit-only Users grants: ${JSON.stringify(parentSecurity)}`);
      assert.equal(localWriterGapWin32(parent, true), undefined, `expected a non-writable parent: ${JSON.stringify(parentSecurity)}`);
      const swapped = join(parent, "swapped");
      mkdirSync(swapped);
      process.env.COTAL_HOME = swapped;
      const old = windowsFolderPermissions();
      assert.ok(old, `expected a repair offer for the child: ${JSON.stringify(binding.securityInfo(swapped, true))}`);
      const unchanged = binding.securityInfo(swapped);
      for (const list of ["O:BA", "D:NO_ACCESS_CONTROL", "not a list"]) assert.throws(() => binding.replaceAccessList(swapped, list), /failed \(Windows error/, list);
      assert.deepEqual(binding.securityInfo(swapped), unchanged, "a list that is missing, null or unreadable writes nothing");
      const inUse = openSync(swapped, "r+"), pending = windowsFolderReviewFile();
      writeFileSync(pending, "fixture review");
      try {
        assert.equal(windowsFolderPermissions(), undefined, "a folder that another program changes gets no offer");
        assert.throws(() => old.finish(pending, step, stale, signal), /changed, check again/);
      } finally { closeSync(inUse); }
      assert.deepEqual(binding.securityInfo(swapped), unchanged, "a folder in use stays as it was");
      const pin = binding.pinDirectory(swapped);
      try { assert.throws(() => renameSync(swapped, `${swapped}-old`)); }
      finally { pin.close(); }
      renameSync(swapped, `${swapped}-old`);
      mkdirSync(swapped);
      assert.throws(() => old.finish(windowsFolderReviewFile(), step, stale, signal), /changed, check again/);
      process.env.XDG_CONFIG_HOME = join(root, "no backup directory");
      const noBackup = windowsFolderPermissions();
      assert.ok(noBackup, "a missing backup directory does not hide the offer");
      const review = windowsFolderReviewFile();
      writeFileSync(review, "fixture review");
      const before = binding.securityInfo(swapped);
      const failed = noBackup.finish(review, step, stale, signal);
      assert.equal(failed.repaired, false);
      assert.match(JSON.stringify(failed.steps), /couldn't save the old folder permissions/);
      assert.deepEqual(binding.securityInfo(swapped), before);
      const noWrite = join(parent, "cannot change");
      mkdirSync(noWrite);
      icacls(noWrite, "/deny", "*S-1-3-4:(WDAC)", `*${self}:(WDAC)`);
      process.env.COTAL_HOME = noWrite;
      assert.equal(windowsFolderPermissions(), undefined);
      const junction = join(root, "button junction");
      symlinkSync(noWrite, junction, "junction");
      process.env.COTAL_HOME = junction;
      assert.equal(windowsFolderPermissions(), undefined);
      const foreign = join(parent, "foreign owner");
      mkdirSync(foreign);
      try { icacls(foreign, "/setowner", "*S-1-5-18"); }
      catch { console.log("SKIP Windows folder repair foreign owner: this runner cannot set SYSTEM as owner"); return; }
      process.env.COTAL_HOME = foreign;
      assert.equal(windowsFolderPermissions(), undefined);
      icacls(foreign, "/setowner", `*${self}`);
      console.log("Windows folder repair: foreign owner stays manual");
    } finally {
      for (const [index, key] of keys.entries()) {
        const value = prior[index];
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
  function checkCotalHome(): void {
    const priorHome = process.env.COTAL_HOME;
    try {
      const home = join(root, "Cotal home");
      process.env.COTAL_HOME = home;
      mkdirSync(home);
      hardenPrivate(home, "dir");
      check("Cotal home: a normal install is accepted", assertCotalHomeWriteProtection() === home);
      icacls(home, "/grant", `${USERS}:(RX)`);
      check("Cotal home: a read-only grant is accepted", !exactlyPrivateDir(binding.securityInfo(home), self) && assertCotalHomeWriteProtection() === home);
      icacls(home, "/grant:r", `${USERS}:(M)`);
      const before = binding.securityInfo(home);
      checkChangePermissions(home, true);
      const explicitRemedy = cotalHomeRemedy();
      assert.deepEqual(binding.securityInfo(home), before, "refusing a writer leaves the ACL untouched");
      runRemedy(explicitRemedy);
      check("Cotal home: the explicit writer remedy leaves a private list", exactlyPrivateDir(binding.securityInfo(home), self));
      prepareCotalHomeForWrite();
      const newItems = join(root, "home that passes a right on");
      mkdirSync(newItems);
      hardenPrivate(newItems, "dir");
      icacls(newItems, "/grant", `${USERS}:(OI)(CI)(IO)(M)`);
      writeFileSync(join(newItems, "before.json"), "{}");
      check("Cotal home: Users may write a file made in a home that passes the right on", /write/.test(localWriterGapWin32(join(newItems, "before.json"))?.reason ?? ""));
      process.env.COTAL_HOME = newItems;
      runRemedy(cotalHomeRemedy(/gives Users \(S-1-5-32-545\) these rights on new items in it: write, delete; nothing was written/));
      writeFileSync(join(newItems, "after.json"), "{}");
      check("Cotal home: after the remedy they may not write a new one", exactlyPrivateDir(binding.securityInfo(newItems), self) && localWriterGapWin32(join(newItems, "after.json")) === undefined);
      const parent = join(root, "inherited-home-parent");
      mkdirSync(parent);
      hardenPrivate(parent, "dir");
      icacls(parent, "/grant", `${USERS}:(OI)(CI)(M)`);
      const inheritedHome = join(parent, "Cotal");
      mkdirSync(inheritedHome);
      process.env.COTAL_HOME = inheritedHome;
      runRemedy(cotalHomeRemedy());
      check("Cotal home: the inherited writer remedy leaves a private list", exactlyPrivateDir(binding.securityInfo(inheritedHome), self));
      prepareCotalHomeForWrite();
      const groupHome = join(parent, "Cotal's group‚ home");
      mkdirSync(groupHome);
      hardenPrivate(groupHome, "dir");
      icacls(groupHome, "/grant", `${USERS}:(M)`, "*S-1-5-11:(F)");
      icacls(groupHome, "/remove:g", `*${self}`);
      assert.ok(!binding.securityInfo(groupHome).dacl?.some(ace => ace.sid === self), "the account only has file access through groups");
      process.env.COTAL_HOME = groupHome;
      runRemedy(cotalHomeRemedy(/lets (Users|Authenticated Users).*nothing was written/));
      check("Cotal home: one printed line removes both writers and grants this account access", exactlyPrivateDir(binding.securityInfo(groupHome), self));
      prepareCotalHomeForWrite();
      const noList = join(root, "home without a list");
      mkdirSync(noList);
      clearDacl(noList);
      assert.equal(binding.securityInfo(noList).dacl, null);
      process.env.COTAL_HOME = noList;
      runRemedy(cotalHomeRemedy(/lets Everyone.*nothing was written/));
      check("Cotal home: the missing-list remedy leaves a private list", exactlyPrivateDir(binding.securityInfo(noList), self));
      prepareCotalHomeForWrite();
      const noPermissionChange = join(root, "home without permission to change its ACL");
      mkdirSync(noPermissionChange);
      hardenPrivate(noPermissionChange, "dir");
      icacls(noPermissionChange, "/grant", `${USERS}:(M)`);
      // OWNER RIGHTS removes the owner's implicit WRITE_DAC. Deny the current account so the
      // probe also sees a refusal on hosts where the test token is a member of Administrators.
      icacls(noPermissionChange, "/deny", "*S-1-3-4:(WDAC)", `*${self}:(WDAC)`);
      process.env.COTAL_HOME = noPermissionChange;
      checkChangePermissions(noPermissionChange, false);
      assert.throws(prepareCotalHomeForWrite, { code: "PERMISSION_DENIED", message: /An administrator must run the command in elevated PowerShell/ });
      const beforeDenied = binding.securityInfo(noPermissionChange);
      if (elevated()) {
        runRemedy(cotalHomeRemedy());
        check("Cotal home: an administrator's command takes the folder and then closes it", exactlyPrivateDir(binding.securityInfo(noPermissionChange), self));
        prepareCotalHomeForWrite();
      } else {
        assert.throws(() => runRemedy(cotalHomeRemedy()), "taking the folder needs an administrator");
        assert.deepEqual(binding.securityInfo(noPermissionChange), beforeDenied, "a refused command leaves the folder as it was");
      }
      checkRepairOwners();
      const junction = join(root, "home-junction");
      symlinkSync(home, junction, "junction");
      process.env.COTAL_HOME = junction;
      assert.throws(prepareCotalHomeForWrite, /junction.*nothing was written/);
      process.env.COTAL_HOME = join(root, "missing-home");
      check("Cotal home: without a security descriptor it leaves creation to the writer", assertCotalHomeWriteProtection() === process.env.COTAL_HOME);
    } finally {
      if (priorHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = priorHome;
    }
  }
  checkCotalHome();
  checkFolderButton();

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

  // P: a folder that is written to often gets its access list once. A file moved in from a folder that Users may read brings that entry
  // along, and Windows takes it off when the folder's list is set. So whether it is still there says whether the list was set.
  const home = join(root, "home"), moved = "moved.txt", listed = (folder = home) => exactlyPrivateDir(binding.securityInfo(folder), self);
  const open = join(root, "open");
  mkdirSync(open);
  icacls(open, "/grant", `${USERS}:(OI)(CI)(RX)`);
  const arrive = (folder = home) => { rmSync(join(folder, moved), { force: true }); writeFileSync(join(open, "file.txt"), "x"); renameSync(join(open, "file.txt"), join(folder, moved)); };
  const readable = (folder = home) => binding.securityInfo(join(folder, moved)).dacl?.some((ace) => ace.sid === USERS.slice(1)) === true;
  keepPrivateDir(home);
  check("P1 the folder is made and gets exactly the private list", listed(), binding.securityInfo(home));
  arrive();
  check("P1 the moved file brings the entry for Users along", readable());
  keepPrivateDir(home);
  check("P1 a process that didn't ask to look first sets the list each time", listed() && !readable());
  // The same for a file that is written to often with the same content.
  const kept = join(home, "kept.json"), alone = () => exactlyPrivateFile(binding.securityInfo(kept), self);
  const written = () => { const { ino, ctimeNs } = lstatSync(kept, { bigint: true }); return `${ino} ${ctimeNs}`; };
  keepSecretFile(kept, "one");
  const made = written();
  keepSecretFile(kept, "one");
  check("F1 a file is made with exactly the private list, and written each time by a process that didn't ask to look first", alone() && written() !== made, binding.securityInfo(kept));
  lookBeforeHardening();
  arrive();
  keepPrivateDir(home);
  check("P2 after that a list that is right is left as it is, and so is what was moved in", listed() && readable());
  hardenPrivate(home, "dir");
  check("P2 hardenPrivate sets it all the same, as a restore does", listed() && !readable());
  const from = process.cwd();
  process.chdir(home);
  try { assert.throws(() => keepPrivateDir(""), { code: "ENOENT" }); } finally { process.chdir(from); }
  check("P2 no path is refused, also where the process works in a private folder", listed());

  const loosened: [string, () => void][] = [
    ["Users may read it", () => icacls(home, "/grant", `${USERS}:(OI)(CI)(RX)`)],
    ["it takes on what the folder above passes on", () => icacls(home, "/inheritance:e")],
    ["this account has less than every right", () => icacls(home, "/grant:r", `*${self}:(OI)(CI)(M)`)],
  ];
  for (const [what, loosen] of loosened) {
    loosen();
    const before = listed();
    keepPrivateDir(home);
    check(`P3 the list is set again where ${what}`, !before && listed(), { before, now: binding.securityInfo(home) });
  }
  // `icacls` leaves an entry that passes on less beside the full one. The list says more than the private one then, so it is set each time,
  // and ends as setting it directly does.
  const more = join(root, "more"), direct = join(root, "direct");
  for (const folder of [more, direct]) {
    mkdirSync(folder);
    hardenPrivate(folder, "dir");
    icacls(folder, "/grant:r", "*S-1-5-32-544:(CI)(F)");
  }
  hardenPrivate(direct, "dir");
  const wanted = binding.securityInfo(direct);
  for (const time of ["once", "and again"]) {
    arrive(more);
    const before = [listed(more), readable(more)];
    keepPrivateDir(more);
    check(`P3 a list that says more than the private one is set, ${time}`, before[0] === false && before[1] === true && !readable(more), { before, now: binding.securityInfo(more) });
  }
  check("P3 and is what setting it directly gives", !exactlyPrivateDir(wanted, self) && JSON.stringify(binding.securityInfo(more)) === JSON.stringify(wanted), { wanted, now: binding.securityInfo(more) });
  // The folder above has nothing to pass on, so only the folder's own mark says that it would take something on. It gets its list before that,
  // because Windows gives a new folder other entries where nothing is passed on.
  const bare = join(root, "bare"), quiet = join(bare, "home");
  mkdirSync(bare);
  keepPrivateDir(quiet);
  icacls(bare, "/inheritance:r");
  for (const sid of new Set(binding.securityInfo(bare).dacl?.map((ace) => ace.sid))) icacls(bare, "/remove:g", `*${sid}`);
  icacls(bare, "/grant", `*${self}:(F)`);
  const above = binding.securityInfo(bare);
  check("P4 the folder above passes nothing on, and this one is right", above.dacl?.length === 1 && above.dacl[0]!.flags === 0 && listed(quiet), { above, now: binding.securityInfo(quiet) });
  icacls(quiet, "/inheritance:e");
  const marked = binding.securityInfo(quiet);
  check("P4 a folder that would take entries on isn't right, also while there are none", marked.inherits === true && exactlyPrivateDir({ ...marked, inherits: false }, self) && !exactlyPrivateDir(marked, self), marked);
  keepPrivateDir(quiet);
  check("P4 it stops taking any on", binding.securityInfo(quiet).inherits === false);
  const link = join(root, "home-link");
  symlinkSync(home, link, "junction");
  check("P5 a junction to a private folder isn't one", !exactlyPrivateDir(binding.securityInfo(link), self));

  const stood = written();
  keepSecretFile(kept, "one");
  check("F2 after that the same content leaves it as it is", written() === stood);
  keepSecretFile(kept, "two");
  check("F2 and other content doesn't", written() !== stood && readFileSync(kept, "utf8") === "two" && alone());
  const elsewhere = join(root, "elsewhere.json");
  for (const [what, loosen] of [
    ["Users may read it", () => icacls(kept, "/grant", `${USERS}:(R)`)],
    ["it takes on what its folder passes on", () => icacls(kept, "/inheritance:e")],
    ["this account has less than every right", () => icacls(kept, "/grant:r", `*${self}:(M)`)],
    ["it is a link to the same content", () => { renameSync(kept, elsewhere); symlinkSync(elsewhere, kept, "file"); }],
    ["it is gone", () => rmSync(kept)],
    ["there is a folder in its place", () => { rmSync(kept); mkdirSync(kept); }],
  ] as [string, () => void][]) {
    loosen();
    if (what.startsWith("there is a folder")) {
      assert.throws(() => keepSecretFile(kept, "two"));
      rmSync(kept, { recursive: true });
    }
    const before = what.startsWith("it is gone") || what.startsWith("there is") ? false : alone();
    keepSecretFile(kept, "two");
    check(`F3 it is written again where ${what}`, !before && alone() && readFileSync(kept, "utf8") === "two", { before, now: binding.securityInfo(kept) });
  }

  for (let index = 0; index < 3_000; index++) { if (index % 100 === 0) mkdirSync(join(home, `d${index / 100}`)); writeFileSync(join(home, `d${Math.floor(index / 100)}`, `f${index}`), "x"); }
  const took = (run: () => void) => { const from = performance.now(); run(); return Math.round(performance.now() - from); };
  const setMs = took(() => hardenPrivate(home, "dir")), lookMs = took(() => keepPrivateDir(home));
  console.log(JSON.stringify({ files: 3_000, setMs, lookMs }));
  check("P6 a look costs less than setting the list of a folder with 3000 files below it", lookMs < setMs, { setMs, lookMs });

  // A self-update replaces the reader's file, so nothing it calls may load that file.
  const loads = (body: string) => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const { keepPrivateDir, lookBeforeHardening } = await import(${JSON.stringify(new URL("../src/private-dir.ts", import.meta.url).href)});
    const { withWindowsUpdateIdentity } = await import(${JSON.stringify(new URL("../src/win32-process.ts", import.meta.url).href)});
    const home = ${JSON.stringify(home)};
    ${body}
    process.stdout.write(String(process.report.getReport().sharedObjects.some(name => name.endsWith("creation.node"))));`], { encoding: "utf8" });
  check("P7 the look loads the reader", loads("lookBeforeHardening(); keepPrivateDir(home);") === "true");
  check("P7 a process that didn't ask for it doesn't load the reader", loads("keepPrivateDir(home);") === "false");
  check("P7 nor does a self-update", loads("lookBeforeHardening(); withWindowsUpdateIdentity(() => keepPrivateDir(home));") === "false");
  console.log("win32-writer-native: all checks passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
