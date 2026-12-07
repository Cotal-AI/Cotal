/** The Windows writer rule on its own, with made-up access lists, so it runs on every platform. The
 *  fixtures follow Windows' documented defaults but were written by hand, not recorded from a
 *  machine; the real-ACL cells are win32-writer-native.smoke.ts, which runs only on Windows. */
import { strict as assert } from "node:assert";
import { mapGeneric, windowsWriterGap, type WindowsAce, type WindowsSecurity } from "../src/windows-writer-gap.js";
import { writerGapThrough } from "../src/windows-writer-check.js";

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
  const gap = writerGapThrough("/a/b/c", (path) => { read.push(path); return path === "/a/b/c" ? file(SELF, [allow(SELF, FULL)]) : inherited(); }, () => SELF);
  check(gap === undefined && read.join(",") === "/a/b/c,/a/b,/a,/", "W12 the walk reads the entry, then each ancestor up to the root");
}
// W13: an entry or ancestor that cannot be read is a gap at that path, not a pass, and so is an
// account that cannot be read.
{
  const gap = writerGapThrough("/a/b/c", (path) => { if (path === "/a") throw new Error("denied"); return inherited(); }, () => SELF);
  check(gap?.path === "/a" && gap.reason === "could not be read", "W13 an unreadable ancestor is a gap at that ancestor");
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
  check(windowsWriterGap([{ ...retention, security: inherited(owner) }, volume], SELF, true)?.path === retention.path, "retention itself must be owned by this account");
}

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

console.log(`windows-writer-gap: ${checks} checks passed`);
