/** The Windows writer rule on its own, with made-up access lists, so it runs on every platform. The
 *  fixtures follow Windows' documented defaults but were written by hand, not recorded from a
 *  machine; the real-ACL cells are win32-writer-native.smoke.ts, which runs only on Windows. */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { mapGeneric, windowsWriterGap, type WindowsAce, type WindowsSecurity } from "../src/windows-writer-gap.js";
import { writerGapThrough } from "../src/windows-writer-check.js";
import { assertWindowsHomeWriters, exactlyPrivateDir, windowsHomeAcl } from "../src/private-dir.js";

const SELF = "S-1-5-21-1-2-3-1001";
const OTHER = "S-1-5-21-1-2-3-1002";
const SYSTEM = "S-1-5-18";
const NETWORK_SERVICE = "S-1-5-20";
const ADMINS = "S-1-5-32-544";
const USERS = "S-1-5-32-545";
const EVERYONE = "S-1-1-0";
const AUTH_USERS = "S-1-5-11";
const CREATOR_OWNER = "S-1-3-0";
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

const FULL = 0x001f01ff;
const READ_EXECUTE = 0x001200a9;
const MODIFY = 0x001301bf;
const ADD_FILE = 0x0002;
const ADD_SUBDIR = 0x0004;
const DELETE = 0x00010000;
const WRITE_DAC = 0x00040000;
const WRITE_OWNER = 0x00080000;
const DELETE_CHILD = 0x0040;
const GENERIC_ALL = 0x10000000;
const GENERIC_WRITE = 0x40000000;
const MAXIMUM_ALLOWED = 0x02000000;
const INHERITED = 0x10;
const INHERIT_ONLY = 0x8;
const CI_OI = 0x3;

let checks = 0;
const check = (ok: unknown, what: string) => { assert.ok(ok, what); checks++; };
const allow = (sid: string, mask: number, flags = 0): WindowsAce => ({ sid, type: 0, mask, flags });
const deny = (sid: string, mask: number, flags = 0): WindowsAce => ({ sid, type: 1, mask, flags });
const dir = (owner: string, dacl: WindowsAce[] | null, reparse = false): WindowsSecurity => ({ owner, dacl, directory: true, reparse });
const file = (owner: string, dacl: WindowsAce[] | null): WindowsSecurity => ({ owner, dacl, directory: false, reparse: false });

// Windows' documented defaults: C:\ lets Authenticated Users create folders and Users read; C:\Users
// lets Users read; a profile and what its owner creates inherit owner, SYSTEM and Administrators only.
const root = dir(TRUSTED_INSTALLER, [
  allow(ADMINS, FULL), allow(SYSTEM, FULL), allow(USERS, READ_EXECUTE),
  allow(AUTH_USERS, ADD_SUBDIR), allow(AUTH_USERS, MODIFY, CI_OI | INHERIT_ONLY), allow(CREATOR_OWNER, FULL, CI_OI | INHERIT_ONLY),
]);
const users = dir(SYSTEM, [allow(SYSTEM, FULL, CI_OI), allow(ADMINS, FULL, CI_OI), allow(USERS, READ_EXECUTE, CI_OI), allow(EVERYONE, READ_EXECUTE)]);
const profile = dir(SELF, [allow(SYSTEM, FULL, CI_OI), allow(ADMINS, FULL, CI_OI), allow(SELF, FULL, CI_OI)]);
const inherited = (owner = SELF) => dir(owner, [allow(SYSTEM, FULL, CI_OI | INHERITED), allow(ADMINS, FULL, CI_OI | INHERITED), allow(SELF, FULL, CI_OI | INHERITED)]);
{
  const home = "C:\\Users\\me\\AppData\\Local\\Cotal";
  const inspect = (security: WindowsSecurity) => assertWindowsHomeWriters(home, () => ({ self: SELF, security }));
  check(inspect(inherited()) === undefined, "a Windows home accepts an ordinary inherited list");
  check(inspect(dir(SELF, [allow(USERS, READ_EXECUTE)])) === undefined, "a read-only grant does not stop a Windows home write");
  const reset = /SetSecurityDescriptorSddlForm.*SetAccessControl/;
  check(windowsHomeAcl(SELF) === `D:P(A;OICI;FA;;;${SELF})(A;OICI;FA;;;${SYSTEM})(A;OICI;FA;;;${ADMINS})`, "the repair defines only the protected, inheritable DACL");
  for (const type of [6, 10, 12]) {
    check(inspect(dir(SELF, [{ ...deny(USERS, MODIFY), type }])) === undefined, "an object or callback deny cannot grant write access");
  }
  for (const type of [5, 9]) {
    assert.throws(() => inspect(dir(SELF, [{ ...allow(USERS, MODIFY), type }])), {
      code: "PERMISSION_DENIED", message: /has an access entry Cotal can't read/, remedy: reset,
    });
    checks++;
  }
  for (const mask of [ADD_FILE, DELETE, DELETE_CHILD, WRITE_DAC]) {
    assert.throws(() => inspect(dir(SELF, [allow(OTHER, mask, INHERITED)])), { code: "PERMISSION_DENIED", remedy: reset });
    checks++;
  }
  assert.throws(() => inspect(dir(SELF, [allow(OTHER, MODIFY), allow(OTHER, MODIFY, INHERITED)])), { code: "PERMISSION_DENIED", remedy: reset });
  assert.throws(() => inspect(dir(SELF, [allow(OTHER, MODIFY), allow(USERS, MODIFY)])), { code: "PERMISSION_DENIED", remedy: reset });
  checks += 2;
  // An entry that applies only to what is inside opens every file that Cotal makes there later.
  assert.throws(() => inspect(dir(SELF, [allow(SELF, FULL, CI_OI), allow(USERS, MODIFY, CI_OI | INHERIT_ONLY)])), {
    code: "PERMISSION_DENIED", message: /gives Users \(S-1-5-32-545\) these rights on new items in it: write, delete; nothing was written/, remedy: reset,
  });
  checks++;
  for (const [what, ace] of [["CREATOR OWNER", allow(CREATOR_OWNER, FULL, CI_OI | INHERIT_ONLY)], ["a right to read", allow(USERS, READ_EXECUTE, CI_OI | INHERIT_ONLY)],
    ["an entry that is passed on to nothing", allow(USERS, MODIFY, INHERIT_ONLY)]] as const)
    check(inspect(dir(SELF, [allow(SELF, FULL, CI_OI), ace])) === undefined, `a Windows home accepts ${what} for new items`);
  assert.throws(() => inspect(dir(SELF, [], true)), /junction.*nothing was written/);
  assert.throws(() => inspect(dir(OTHER, [])), {
    code: "PERMISSION_DENIED", message: /owned by another account.*An administrator must run/, remedy: /takeown\.exe.*\/A.*SetAccessControl/,
  });
  const writableHome = dir(ADMINS, [allow(OTHER, MODIFY)]);
  // A list that this account may not change can leave administrators out too, so the command takes the ownership first.
  for (const owner of [ADMINS, SYSTEM]) assert.throws(() => inspect({ ...writableHome, owner, canChangePermissions: false }), {
    code: "PERMISSION_DENIED", message: /nothing was written\. An administrator must run/, remedy: /takeown\.exe.*\/A.*SetAccessControl/,
  });
  for (const owner of [ADMINS, SYSTEM]) assert.throws(() => inspect({ ...writableHome, owner, canChangePermissions: true }), {
    code: "PERMISSION_DENIED", message: /Run the command in PowerShell.*only this account, Windows itself and administrators have access/, remedy: /^(?!.*takeown).*SetSecurityDescriptorSddlForm.*SetAccessControl/,
  });
  assert.throws(() => inspect(dir(SELF, [allow(TRUSTED_INSTALLER, ADD_FILE)])), { code: "PERMISSION_DENIED", remedy: reset });
  assert.throws(() => inspect(dir(SELF, null)), { code: "PERMISSION_DENIED", message: /Everyone.*nothing was written/, remedy: reset });
  checks += 8;
  const unreadable = () => { throw new Error("ACL could not be read"); };
  const folder = mkdtempSync(join(tmpdir(), "cotal-home-"));
  const link = `${folder}-link`;
  try {
    check(assertWindowsHomeWriters(folder, unreadable) === undefined, "an unreadable Windows list leaves hardening to the writer");
    symlinkSync(folder, link, "junction");
    assert.throws(() => assertWindowsHomeWriters(link, unreadable), /junction.*nothing was written/);
    checks++;
  } finally {
    rmSync(link, { force: true });
    rmSync(folder, { recursive: true, force: true });
  }
}
const chain = (entry: WindowsSecurity, ...above: WindowsSecurity[]) => [
  { path: "C:\\Users\\me\\.codex\\packages\\standalone\\releases\\0.172.0\\bin\\codex.exe", security: entry },
  ...above.map((security, index) => ({ path: `ancestor-${index}`, security })),
];
const defaults = () => [inherited(), inherited(), inherited(), profile, users, root];

// W1: the default install in a profile is accepted, though C:\ lets everyone signed in create folders.
check(windowsWriterGap(chain(file(SELF, [allow(SYSTEM, FULL, INHERITED), allow(ADMINS, FULL, INHERITED), allow(SELF, FULL, INHERITED)]), ...defaults()), SELF) === undefined,
  "W1 a default install in this account's profile has no gap, with C:\\ granting Authenticated Users add-subfolder");

// W2: write on the entry for another account or a broad group.
for (const [what, ace] of [["another account", allow(OTHER, MODIFY)], ["Users", allow(USERS, ADD_FILE)], ["Authenticated Users, inherited", allow(AUTH_USERS, MODIFY, INHERITED)]] as const) {
  const gap = windowsWriterGap(chain(file(SELF, [allow(SELF, FULL), ace]), ...defaults()), SELF);
  check(gap && /write/.test(gap.reason), `W2 write for ${what} on the entry is a gap`);
}

// W3: generic bits map through the file mapping, so a raw GENERIC_ALL or GENERIC_WRITE does not slip through.
check(mapGeneric(GENERIC_ALL) === FULL && (mapGeneric(GENERIC_WRITE) & ADD_FILE) !== 0 && mapGeneric(MAXIMUM_ALLOWED) === FULL, "W3 generic and maximum bits map to file rights");
for (const [what, mask] of [["GENERIC_ALL", GENERIC_ALL], ["GENERIC_WRITE", GENERIC_WRITE], ["MAXIMUM_ALLOWED", MAXIMUM_ALLOWED]] as const)
  check(windowsWriterGap(chain(file(SELF, [allow(SELF, FULL), allow(OTHER, mask)]), ...defaults()), SELF), `W3 ${what} for another account on the entry is a gap`);

// W4: an ancestor that lets another account delete, re-permission or take it replaces the whole path.
for (const [what, mask] of [["DELETE", DELETE], ["WRITE_DAC", WRITE_DAC], ["WRITE_OWNER", WRITE_OWNER], ["GENERIC_ALL", GENERIC_ALL]] as const) {
  const above = defaults();
  above[2] = dir(SELF, [allow(SELF, FULL), allow(OTHER, mask)]);
  const gap = windowsWriterGap(chain(inherited(), ...above), SELF);
  check(gap?.path === "ancestor-2", `W4 ${what} for another account on an ancestor is a gap at that ancestor`);
}
// W5: DELETE_CHILD on a folder lets another account delete what is in it and put another in its place.
{
  const above = defaults();
  above[1] = dir(SELF, [allow(SELF, FULL), allow(USERS, DELETE_CHILD)]);
  const gap = windowsWriterGap(chain(inherited(), ...above), SELF);
  check(gap?.path === "ancestor-1" && /delete its contents/.test(gap.reason), "W5 DELETE_CHILD for Users on a parent is a gap at that parent");
}
// W6: adding files or subfolders to an ancestor is not a gap; nothing that exists is replaced.
{
  const above = defaults();
  above[3] = dir(SELF, [allow(SELF, FULL), allow(USERS, ADD_FILE | ADD_SUBDIR)]);
  check(windowsWriterGap(chain(inherited(), ...above), SELF) === undefined, "W6 add-file and add-subfolder for Users on an ancestor are not a gap");
}

// W7: inherit-only and CREATOR OWNER ACEs do not apply to the entry itself.
check(windowsWriterGap(chain(file(SELF, [allow(SELF, FULL), allow(OTHER, FULL, CI_OI | INHERIT_ONLY), allow(CREATOR_OWNER, FULL)]), ...defaults()), SELF) === undefined,
  "W7 inherit-only and CREATOR OWNER ACEs do not count against the entry");

// W8: owners. Another account owning the entry or an ancestor is a gap; SYSTEM, Administrators and
// TrustedInstaller own system folders and are trusted.
check(windowsWriterGap(chain(file(OTHER, [allow(SELF, FULL)]), ...defaults()), SELF)?.reason === "is owned by another account", "W8 an entry owned by another account is a gap");
{
  const above = defaults();
  above[0] = inherited(OTHER);
  check(windowsWriterGap(chain(inherited(), ...above), SELF)?.path === "ancestor-0", "W8 an ancestor owned by another account is a gap");
}

// W9: a missing access list grants everyone everything; a junction or link anywhere is refused here.
check(windowsWriterGap(chain(file(SELF, null), ...defaults()), SELF), "W9 an entry with no access list is a gap");
{
  const above = defaults();
  above[1] = dir(SELF, [allow(SELF, FULL)], true);
  check(windowsWriterGap(chain(inherited(), ...above), SELF)?.reason === "is a link, junction or other reparse point", "W9 a junction above the entry is a gap");
}

// W10: a deny ACE does not cancel an allow: group membership can still grant the right.
check(windowsWriterGap(chain(file(SELF, [deny(OTHER, MODIFY), allow(USERS, MODIFY)]), ...defaults()), SELF), "W10 an allow for Users with a deny for one account is still a gap");

// W11: an empty chain fails closed.
check(windowsWriterGap([], SELF), "W11 nothing read is a gap");

// W12: the walk reads the entry and then every folder above it, in order, up to the root.
{
  const read: string[] = [];
  const walked = ["/a/b/c", "/a/b", "/a", "/"].map((path) => resolve(path));
  const gap = writerGapThrough("/a/b/c", (path) => { read.push(path); return path === walked[0] ? file(SELF, [allow(SELF, FULL)]) : inherited(); }, () => SELF);
  check(gap === undefined && read.join(",") === walked.join(","), "W12 the walk reads the entry, then each ancestor up to the root");
}
// W13: an entry or ancestor that cannot be read is a gap at that path, not a pass, and so is an
// account that cannot be read.
{
  const gap = writerGapThrough("/a/b/c", (path) => { if (path === resolve("/a")) throw new Error("denied"); return inherited(); }, () => SELF);
  check(gap?.path === resolve("/a") && gap.reason === "could not be read", "W13 an unreadable ancestor is a gap at that ancestor");
  const noSelf = writerGapThrough("/a", () => inherited(), () => { throw new Error("no token"); });
  check(noSelf?.reason === "could not read this account", "W13 an unreadable account is a gap");
}

// W14: an empty access list grants no one anything, and only the owner keeps its implicit rights,
// so an owned entry with an empty list is not a gap. A missing list (W9) is the opposite.
check(windowsWriterGap(chain(file(SELF, []), ...defaults()), SELF) === undefined, "W14 an owned entry with an empty access list has no gap");
check(windowsWriterGap(chain(file(OTHER, []), ...defaults()), SELF)?.reason === "is owned by another account", "W14 an empty access list does not excuse a foreign owner");

const volume = { path: "D:\\", security: dir(NETWORK_SERVICE, [allow(USERS, READ_EXECUTE | ADD_SUBDIR)]) };
const retention = { path: "D:\\retention", security: inherited() };
check(windowsWriterGap([retention, volume], SELF)?.reason === "is owned by another account", "the shared Windows writer check refuses a Network Service volume");
check(windowsWriterGap([retention, volume], SELF, true)?.reason === "is owned by another account", "retention also refuses a Network Service volume");
const trustedVolume = { ...volume, security: dir(SYSTEM, [allow(USERS, READ_EXECUTE | ADD_SUBDIR)]) };
check(windowsWriterGap([{ ...retention, security: dir(SELF, [allow(USERS, DELETE_CHILD)]) }, trustedVolume], SELF, true)?.path === retention.path,
  "ordinary users cannot delete contents of the retention directory");
check(windowsWriterGap([retention, { ...trustedVolume, security: dir(SYSTEM, [allow(USERS, DELETE_CHILD)]) }], SELF, true)?.path === volume.path,
  "a trusted volume still refuses delete-child rights for ordinary users");
check(windowsWriterGap([retention, { ...volume, path: "D:\\parent" }], SELF, true)?.reason === "is owned by another account",
  "Network Service ownership is not trusted below the volume root");
for (const owner of [SYSTEM, ADMINS, TRUSTED_INSTALLER]) {
  check(windowsWriterGap([retention, { ...volume, security: inherited(owner) }], SELF, true) === undefined, "a privileged ancestor owner is allowed");
}
// The retention entry itself is private: this account, Administrators or SYSTEM may own it, and TrustedInstaller may not. It is
// judged under a volume owned by SYSTEM so the only thing that can refuse it is its own owner.
for (const owner of [SYSTEM, ADMINS]) {
  check(windowsWriterGap([{ ...retention, security: inherited(owner) }, trustedVolume], SELF, true) === undefined, "retention owned by Administrators or SYSTEM is accepted");
}
check(windowsWriterGap([{ ...retention, security: inherited(TRUSTED_INSTALLER) }, trustedVolume], SELF, true)?.path === retention.path, "retention owned by TrustedInstaller is refused at the retention folder");
check(windowsWriterGap([{ ...retention, security: inherited(TRUSTED_INSTALLER) }, trustedVolume], SELF, true)?.reason === "is owned by another account", "retention owned by TrustedInstaller is refused for its owner");

// W15: an access entry of a type this check does not understand (here 9, a callback allow) is a gap
// with its own reason, on the entry and on the parent; an inherit-only one does not apply.
const unknown = (flags = 0): WindowsAce => ({ sid: "", type: 9, mask: 0, flags });
check(windowsWriterGap(chain(file(SELF, [allow(SELF, FULL), unknown()]), ...defaults()), SELF)?.reason === "has an access entry this check does not understand", "W15 an unknown access entry on the entry is a gap with its own reason");
{
  const above = defaults();
  above[0] = dir(SELF, [allow(SELF, FULL), unknown()]);
  const gap = windowsWriterGap(chain(inherited(), ...above), SELF);
  check(gap?.path === "ancestor-0" && gap.reason === "has an access entry this check does not understand", "W15 an unknown access entry on the parent is a gap there with its own reason");
}
check(windowsWriterGap(chain(file(SELF, [allow(SELF, FULL), unknown(CI_OI | INHERIT_ONLY)]), ...defaults()), SELF) === undefined, "W15 an inherit-only unknown access entry does not apply to the entry");

// Guards for an entry that must be this account's own (requireEntryOwner true, a directory). Each refusal here holds today
// and has to hold after the owner rule for the Cotal config folder is changed. The entry is a private folder: owner,
// SYSTEM and Administrators with full control, inherited, under a profile and the stock C:\Users and C:\.
const privateList = (extra: WindowsAce[] = [], flags = CI_OI | INHERITED): WindowsAce[] =>
  [allow(SYSTEM, FULL, flags), allow(ADMINS, FULL, flags), allow(SELF, FULL, flags), ...extra];
const own = (owner: string, extra: WindowsAce[] = []) => dir(owner, privateList(extra));
const folderAbove = [profile, users, root];
const gapOf = (entry: WindowsSecurity, ...above: WindowsSecurity[]) => windowsWriterGap(chain(entry, ...(above.length ? above : folderAbove)), SELF, true);

// g1: an entry owned by another account's SID.
check(gapOf(own(OTHER))?.reason === "is owned by another account", "g1 an entry owned by another account is refused");
// g2: an entry owned by a broad group or a service account.
for (const [what, owner] of [["Users", USERS], ["Everyone", EVERYONE], ["Network Service", NETWORK_SERVICE]] as const)
  check(gapOf(own(owner))?.reason === "is owned by another account", `g2 an entry owned by ${what} is refused`);
// g3: an entry owned by TrustedInstaller. No Cotal folder is ever owned by it, so refusing it on the entry breaks nothing,
// and it stays allowed on the folders above, where stock C:\ is owned by it (the root fixture above is).
check(gapOf(own(TRUSTED_INSTALLER))?.reason === "is owned by another account", "g3 an entry owned by TrustedInstaller is refused");
check(gapOf(own(SELF)) === undefined, "g3 control: the same entry owned by this account has no gap, under a TrustedInstaller-owned C:\\");

// g4: write for another account on the entry is refused whoever owns it. Owned by this account the reason names the right.
// Owned by Administrators the refusal today comes from the owner test, so those two cells only show the entry is refused;
// the refusal that must come from the write rule is r3 in the red cells.
for (const [what, mask] of [["modify", MODIFY], ["add-file", ADD_FILE]] as const) {
  check(gapOf(own(SELF, [allow(USERS, mask)]))?.reason?.startsWith("lets another account write"), `g4 Users with ${what} on an entry owned by this account is refused for the write`);
  check(gapOf(own(ADMINS, [allow(USERS, mask)])), `g4 Users with ${what} on an entry owned by Administrators is refused`);
}
// g5: delete-child on the entry directory itself, by an untrusted account, is refused. This entry is owned by this account,
// so the refusal can only come from the delete-child check. The Administrators-owned form of this is r4 in the red cells.
check(gapOf(own(SELF, [allow(USERS, DELETE_CHILD)]))?.reason === "lets another account delete its contents", "g5 Users with delete-child only on the entry directory is refused for delete-child");
check(gapOf(own(ADMINS, [allow(USERS, DELETE_CHILD)])), "g5 Users with delete-child only on an entry owned by Administrators is refused");
// g6: no access list, and an access entry of a type this check does not understand.
check(gapOf(dir(SELF, null)), "g6 an entry with no access list is refused");
check(gapOf(own(SELF, [{ sid: "", type: 9, mask: 0, flags: 0 }]))?.reason === "has an access entry this check does not understand", "g6 an unknown access entry on the entry is refused");
// g7: a reparse point on the entry, and one above it.
check(gapOf(dir(SELF, privateList(), true))?.reason === "is a link, junction or other reparse point", "g7 an entry that is a reparse point is refused");
check(gapOf(own(SELF), dir(SELF, privateList(), true), users, root)?.reason === "is a link, junction or other reparse point", "g7 a folder above that is a reparse point is refused");
// g8: a folder above owned by an untrusted account, or granting one a right that replaces the path.
check(gapOf(own(SELF), dir(OTHER, privateList()), users, root)?.reason === "is owned by another account", "g8 a folder above owned by another account is refused");
for (const [what, mask] of [["DELETE", DELETE], ["WRITE_DAC", WRITE_DAC], ["WRITE_OWNER", WRITE_OWNER], ["delete-child", DELETE_CHILD]] as const)
  check(gapOf(own(SELF), own(SELF, [allow(USERS, mask)]), users, root), `g8 Users with ${what} on a folder above is refused`);
// g9: a deny for an untrusted account never cancels an allow for it.
check(gapOf(own(SELF, [deny(USERS, MODIFY), allow(USERS, MODIFY)])), "g9 a deny followed by an allow for Users on the entry is still refused");
// g11: Windows Server 2025 puts a capability SID on the profile folder with synchronize and execute only (a hosted control run
// on windows-2025 read it). DELETE for the same SID on a folder above replaces the path, so it is refused.
const CAPABILITY = "S-1-15-3-1024-1065365936-1281604716-3511738428-1654721687-432734479-3232135806-4053264122-3456934681";
check(gapOf(own(SELF), profile, dir(SYSTEM, [allow(SYSTEM, FULL, CI_OI), allow(ADMINS, FULL, CI_OI), allow(SELF, FULL, CI_OI), allow(CAPABILITY, DELETE, CI_OI)]), root)?.path === "ancestor-1",
  "g11 a capability SID holding DELETE on a folder above is refused at that folder");

// Private FILES (a record, marker, lock or reclaim sentinel) under the same rule. A file entry is checked with requireEntryOwner
// true and directory false, so delete-child is not part of its rights. The folder holding it is judged above it as before.
const privateFile = (owner: string, extra: WindowsAce[] = []) => file(owner, privateList(extra, INHERITED));
const fileGap = (entry: WindowsSecurity) => windowsWriterGap(chain(entry, own(SELF), ...folderAbove), SELF, true);
// f1: a private file owned by another account, by Users, Everyone or Network Service is refused.
for (const [what, owner] of [["another account", OTHER], ["Users", USERS], ["Everyone", EVERYONE], ["Network Service", NETWORK_SERVICE]] as const)
  check(fileGap(privateFile(owner))?.reason === "is owned by another account", `f1 a private file owned by ${what} is refused`);
// f2: TrustedInstaller never owns a Cotal file.
check(fileGap(privateFile(TRUSTED_INSTALLER))?.reason === "is owned by another account", "f2 a private file owned by TrustedInstaller is refused");
// f3: control, and write for another account on a file this account owns is refused for the write.
check(fileGap(privateFile(SELF)) === undefined, "f3 control: a private file owned by this account has no gap");
check(fileGap(privateFile(SELF, [allow(USERS, MODIFY)]))?.reason?.startsWith("lets another account write"), "f3 Users with modify on a private file owned by this account is refused for the write");
// f4: the file's own access list is read: none, or a reparse point, is refused.
check(fileGap(file(SELF, null)), "f4 a private file with no access list is refused");
check(fileGap({ ...privateFile(SELF), reparse: true })?.reason === "is a link, junction or other reparse point", "f4 a private file that is a reparse point is refused");
// Three file gates require a regular, singly linked file BEFORE this rule is asked (connector-retention.ts: the set lock,
// the copy marker and readRetentionRecord). They read the file's stat, not its descriptor, so they are not in this pure rule.
// Two have cells where they live, in connector-retention-win32.smoke.ts, which need a real file system: W16 the set lock and
// W17 a selection record with a second link. The copy marker's file gate has no cell that reaches it.

// The owner a first run from an elevated shell leaves on Cotal's private folders and files. These cells describe what the rule
// has to accept; each one is red until the rule does, and each is its own named assertion. The descriptor is the one a hosted
// Windows run recorded for %APPDATA%\\Cotal before and at the failure: owner S-1-5-32-544, and the access list
// SYSTEM, Administrators and the account, each full control with object and container inheritance. It is a child of Roaming,
// whose list is the same, so its own entries carry the inherited bit. The runner's account is its built-in administrator, so SELF
// stands for that account's SID. The folders above are as a hosted control run read them: Roaming owned by
// Administrators with the same list, the profile owned by SYSTEM with the same list, then Users and the stock C:\\.
const MEASURED = [allow(SYSTEM, FULL, CI_OI | INHERITED), allow(ADMINS, FULL, CI_OI | INHERITED), allow(SELF, FULL, CI_OI | INHERITED)];
const EXPLICIT = [allow(SYSTEM, FULL, CI_OI), allow(ADMINS, FULL, CI_OI), allow(SELF, FULL, CI_OI)];
// The folders carry the paths the hosted run read, so a failing cell prints the settings folder and not a placeholder.
const PROFILE = "C:\\Users\\runneradmin";
const CONFIG_PATHS = [`${PROFILE}\\AppData\\Roaming\\Cotal`, `${PROFILE}\\AppData\\Roaming`, PROFILE, "C:\\Users", "C:\\"];
const onPaths = (...securities: WindowsSecurity[]) => securities.map((security, index) => ({ path: CONFIG_PATHS[index]!, security }));
const configChain = (owner: string, list: WindowsAce[] = MEASURED, profileList: WindowsAce[] = EXPLICIT) => onPaths(dir(owner, list), dir(ADMINS, profileList), dir(SYSTEM, profileList), users, root);
const accepted = (owner: string, list?: WindowsAce[], profileList?: WindowsAce[]) => windowsWriterGap(configChain(owner, list, profileList), SELF, true);

// A red cell reports its own name and what the rule returned, and the run goes on, so each one fails on its own line.
const redFailures: string[] = [];
function red(name: string, ok: boolean, detail: unknown): void {
  if (ok) { checks++; return; }
  redFailures.push(name);
  console.error(`RED ${name}: the rule returned ${JSON.stringify(detail) ?? "no gap"}`);
}
// r1: the measured case. An entry owned by Administrators with the private list and clean ancestors has no gap.
red("r1 the measured config folder, owned by Administrators with SYSTEM, Administrators and the account, is accepted", accepted(ADMINS) === undefined, accepted(ADMINS));
// r2: the same list owned by SYSTEM.
red("r2 the same folder owned by SYSTEM is accepted", accepted(SYSTEM) === undefined, accepted(SYSTEM));
// The same two without the inherited bit on the entry's own entries, as a folder made with an explicit list would carry them.
red("r1b the same folder with explicit entries and no inherited bit, owned by Administrators, is accepted", accepted(ADMINS, EXPLICIT) === undefined, accepted(ADMINS, EXPLICIT));
red("r2b the same with explicit entries, owned by SYSTEM, is accepted", accepted(SYSTEM, EXPLICIT) === undefined, accepted(SYSTEM, EXPLICIT));
// r3 and r4: with Administrators accepted as owner, the refusal for another account's write or delete-child has to come from
// those rights and not from the owner. A fix that ties delete-child to the owner test fails r4.
red("r3 Users with modify on an entry owned by Administrators is refused for the write, not for the owner",
  accepted(ADMINS, [...MEASURED, allow(USERS, MODIFY)])?.reason?.startsWith("lets another account write") === true, accepted(ADMINS, [...MEASURED, allow(USERS, MODIFY)]));
red("r4 Users with delete-child only on an entry owned by Administrators is refused for delete-child, not for the owner",
  accepted(ADMINS, [...MEASURED, allow(USERS, DELETE_CHILD)])?.reason === "lets another account delete its contents", accepted(ADMINS, [...MEASURED, allow(USERS, DELETE_CHILD)]));
// r5: the Windows Server 2025 profile folder carries a capability SID with synchronize and execute only. It grants nothing that
// replaces the path, so it is not a gap. With an Administrators-owned entry this was refused for the owner before the change; r5b, the account's own
// folder, held before it.
const WITH_CAPABILITY = [...EXPLICIT, allow(CAPABILITY, 0x00100020, CI_OI)];
red("r5 a capability SID with synchronize and execute only on the profile folder above the measured folder is not a gap", accepted(ADMINS, MEASURED, WITH_CAPABILITY) === undefined, accepted(ADMINS, MEASURED, WITH_CAPABILITY));
red("r5b the same capability entry under a folder this account owns is not a gap either", windowsWriterGap(chain(own(SELF), dir(SELF, WITH_CAPABILITY), users, root), SELF, true) === undefined, windowsWriterGap(chain(own(SELF), dir(SELF, WITH_CAPABILITY), users, root), SELF, true));

// One predicate for every private entry: the account, Administrators or SYSTEM own it, and nothing else does.
red("s1 the account owning the folder is still accepted", accepted(SELF) === undefined, accepted(SELF));
red("s2 TrustedInstaller as the owner of a private entry is refused", accepted(TRUSTED_INSTALLER)?.reason === "is owned by another account", accepted(TRUSTED_INSTALLER));
for (const [what, owner] of [["another account", OTHER], ["Users", USERS], ["Everyone", EVERYONE], ["Network Service", NETWORK_SERVICE]] as const)
  red(`s3 ${what} as the owner of a private entry is refused`, accepted(owner)?.reason === "is owned by another account", accepted(owner));
red("s4 a reparse point owned by Administrators is still refused", windowsWriterGap(onPaths(dir(ADMINS, MEASURED, true), dir(ADMINS, EXPLICIT), dir(SYSTEM, EXPLICIT), users, root), SELF, true)?.reason === "is a link, junction or other reparse point", "reparse");
red("s5 a folder above owned by another account is still refused", windowsWriterGap(onPaths(dir(ADMINS, MEASURED), dir(OTHER, EXPLICIT), dir(SYSTEM, EXPLICIT), users, root), SELF, true)?.path === CONFIG_PATHS[1], "ancestor");
red("s6 Users with add-file on an Administrators-owned folder is refused", accepted(ADMINS, [...MEASURED, allow(USERS, ADD_FILE)]) !== undefined, "no gap");
red("s7 a null access list on an Administrators-owned folder is refused", windowsWriterGap(onPaths(dir(ADMINS, null), dir(ADMINS, EXPLICIT), dir(SYSTEM, EXPLICIT), users, root), SELF, true) !== undefined, "no gap");
// The shared rule (requireEntryOwner false) is not touched: it still trusts Administrators, SYSTEM and TrustedInstaller as owners.
red("s8 the shared rule still accepts an Administrators-owned entry", windowsWriterGap(configChain(ADMINS), SELF, false) === undefined, windowsWriterGap(configChain(ADMINS), SELF, false));
red("s8b and a TrustedInstaller-owned one", windowsWriterGap(configChain(TRUSTED_INSTALLER), SELF, false) === undefined, windowsWriterGap(configChain(TRUSTED_INSTALLER), SELF, false));

// The same for a private FILE (a record, marker, lock or reclaim sentinel). The access list is the measured one inherited from
// the folder that holds it.
const adminFile = (owner: string, extra: WindowsAce[] = []) => file(owner, [...MEASURED, ...extra]);
// A record under the settings folder: the file first, then the folders above it as the config folder chain has them.
const fileChain = (entry: WindowsSecurity) => windowsWriterGap([{ path: `${CONFIG_PATHS[0]}\\installs\\key\\sets\\1.0.0\\selection.json`, security: entry }, ...configChain(ADMINS)], SELF, true);
red("p1 a private file owned by Administrators with the measured list is accepted", fileChain(adminFile(ADMINS)) === undefined, fileChain(adminFile(ADMINS)));
red("p2 a private file owned by SYSTEM with the measured list is accepted", fileChain(adminFile(SYSTEM)) === undefined, fileChain(adminFile(SYSTEM)));
red("p3 a private file owned by another account is refused", fileChain(adminFile(OTHER))?.reason === "is owned by another account", fileChain(adminFile(OTHER)));
red("p4 a private file owned by TrustedInstaller is refused", fileChain(adminFile(TRUSTED_INSTALLER))?.reason === "is owned by another account", fileChain(adminFile(TRUSTED_INSTALLER)));
red("p5 Users with write on a private file owned by Administrators is refused for the write, not for the owner",
  fileChain(adminFile(ADMINS, [allow(USERS, MODIFY)]))?.reason?.startsWith("lets another account write") === true, fileChain(adminFile(ADMINS, [allow(USERS, MODIFY)])));

// What a refusal says after the reason: whose right to take away, on which path, or that there is no list to take it from.
const found = (entry: WindowsSecurity, ...above: WindowsSecurity[]) => windowsWriterGap(chain(entry, ...above), SELF);
const entryPath = chain(inherited())[0]!.path, takeFrom = (who: string) => `. Take that right away from ${who} there and on the folders above it, then try again`;
const noList = ". It has no access list: give it one that lets only your account change it, then try again";
for (const [what, gap, expected] of [
  ["t1 Users on the entry", found(dir(SELF, [allow(USERS, MODIFY)]), ...defaults()), { path: entryPath, reason: "lets another account write, delete", wayOut: takeFrom(`Users (${USERS})`) }],
  ["t2 another account on a folder above", found(inherited(), inherited(), dir(SELF, [allow(OTHER, WRITE_DAC)]), profile, users, root), { path: "ancestor-1", reason: "lets another account change its permissions", wayOut: takeFrom(OTHER) }],
  ["t3 Authenticated Users deleting what the folder above holds", found(inherited(), dir(SELF, [allow(AUTH_USERS, DELETE_CHILD)]), profile, users, root), { path: "ancestor-0", reason: "lets another account delete its contents", wayOut: takeFrom(`Authenticated Users (${AUTH_USERS})`) }],
  ["t4 Everyone by an entry in the list", found(dir(SELF, [allow(EVERYONE, ADD_FILE)]), ...defaults()), { path: entryPath, reason: "lets another account write", wayOut: takeFrom(`Everyone (${EVERYONE})`) }],
  ["t5 no access list on the entry", found(dir(SELF, null), ...defaults()), { path: entryPath, reason: "lets another account write, delete, change its permissions, take ownership", wayOut: noList }],
  ["t6 no access list on the folder above", found(inherited(), dir(SELF, null), profile, users, root), { path: "ancestor-0", reason: "lets another account delete its contents", wayOut: noList }],
  ["t6b a link above that Users may delete in", found(inherited(), dir(SELF, [allow(USERS, FULL)], true), profile, users, root), { path: "ancestor-0", reason: "lets another account delete its contents" }],
  ["t6c a folder above that another account owns and Users may delete in", found(inherited(), dir(OTHER, [allow(USERS, FULL)]), profile, users, root), { path: "ancestor-0", reason: "lets another account delete its contents" }],
  ["t6d a folder above that another account owns, with no access list", found(inherited(), dir(OTHER, null), profile, users, root), { path: "ancestor-0", reason: "lets another account delete its contents" }],
  ["t7 a foreign owner", found(dir(OTHER, []), ...defaults()), { path: entryPath, reason: "is owned by another account" }],
  ["t8 a link", found(dir(SELF, [], true), ...defaults()), { path: entryPath, reason: "is a link, junction or other reparse point" }],
  ["t9 an entry the check does not understand", found(dir(SELF, [{ sid: "", type: 9, mask: 0, flags: 0 }]), ...defaults()), { path: entryPath, reason: "has an access entry this check does not understand" }],
] as const) red(`${what} is refused with what to do next, or with none where no right can be taken away`, isDeepStrictEqual(gap, expected), gap);

// A save leaves a folder's list as it is only where it is the very one that would be set.
const OWN = [allow(SELF, FULL, CI_OI), allow(SYSTEM, FULL, CI_OI), allow(ADMINS, FULL, CI_OI)];
const left = (more: Partial<WindowsSecurity> = {}, self = SELF) => exactlyPrivateDir({ owner: SELF, dacl: OWN, directory: true, reparse: false, inherits: false, ...more }, self);
for (const [what, more, self] of [
  ["owned by this account", {}], ["owned by Administrators", { owner: ADMINS }], ["owned by SYSTEM", { owner: SYSTEM }], ["in another order", { dacl: [...OWN].reverse() }],
  ["of the SYSTEM account itself", { owner: SYSTEM, dacl: OWN.slice(1) }, SYSTEM],
] as [string, Partial<WindowsSecurity>, string?][]) red(`v1 the list that a folder is given, ${what}, is left as it is`, left(more, self), more);
for (const [what, more] of [
  ["owned by another account", { owner: OTHER }], ["owned by TrustedInstaller", { owner: TRUSTED_INSTALLER }], ["taking on entries of the folder above", { inherits: true }],
  ["from a reader that doesn't say whether it takes any on", { inherits: undefined }], ["on a file", { directory: false }], ["on a link", { reparse: true }], ["that isn't there", { dacl: null }], ["that is empty", { dacl: [] }],
  ["without Administrators", { dacl: OWN.slice(0, 2) }], ["with another account beside it", { dacl: [...OWN, allow(OTHER, READ_EXECUTE, CI_OI)] }], ["with another account in place of SYSTEM", { dacl: [OWN[0]!, allow(OTHER, FULL, CI_OI), OWN[2]!] }],
  ["with one entry twice", { dacl: [OWN[0]!, OWN[0]!, OWN[2]!] }], ["with a denied entry", { dacl: [OWN[0]!, OWN[1]!, deny(ADMINS, FULL, CI_OI)] }], ["with less than every right", { dacl: [allow(SELF, MODIFY, CI_OI), OWN[1]!, OWN[2]!] }],
  ["with the right to everything in its general form", { dacl: [allow(SELF, GENERIC_ALL, CI_OI), OWN[1]!, OWN[2]!] }], ["not passed on", { dacl: [allow(SELF, FULL), OWN[1]!, OWN[2]!] }],
  ["only passed on", { dacl: [allow(SELF, FULL, CI_OI | INHERIT_ONLY), OWN[1]!, OWN[2]!] }], ["taken on from the folder above", { dacl: OWN.map(ace => ({ ...ace, flags: CI_OI | INHERITED })) }],
] as [string, Partial<WindowsSecurity>][]) red(`v2 a list ${what} is set again`, !left(more), more);

if (redFailures.length) {
  console.error(`windows-writer-gap: ${checks} checks passed, ${redFailures.length} red: ${redFailures.map(name => name.split(" ")[0]).join(", ")}`);
  process.exitCode = 1;
} else console.log(`windows-writer-gap: ${checks} checks passed`);
