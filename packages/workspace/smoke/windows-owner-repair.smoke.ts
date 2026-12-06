import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { ownerRefusalOf, ownerRefusalSentence, ownerRepairLine, ownerRepairRefusal, repairFolderOwners, type OwnerRepair } from "../src/windows-owner-repair.js";
import type { WindowsAce, WindowsSecurity } from "../src/windows-writer-gap.js";

let checks = 0;
const check = (ok: unknown, what: string) => { assert.ok(ok, what); checks++; };
const equal = <T>(actual: T, expected: T, what: string) => { assert.deepEqual(actual, expected, what); checks++; };

const SELF = "S-1-5-21-1-2-3-1001", OTHER = "S-1-5-21-1-2-3-1002", ADMINS = "S-1-5-32-544", SYSTEM = "S-1-5-18", USERS = "S-1-5-32-545", NETWORK = "S-1-5-20", TI = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const FULL = 0x001f01ff, READ = 0x001200a9, MODIFY = 0x001301bf;
const allow = (sid: string, mask: number, flags = 0): WindowsAce => ({ sid, type: 0, mask, flags });
const own = [allow(SYSTEM, FULL, 3), allow(ADMINS, FULL, 3), allow(SELF, FULL, 3)];
const folder = (owner: string, dacl: WindowsAce[] | null = own, extra: Partial<WindowsSecurity> = {}): WindowsSecurity => ({ owner, dacl, directory: true, reparse: false, ...extra });

// The rule alone.
equal(ownerRepairRefusal(folder(ADMINS), SELF), undefined, "Administrators-owned, writable by this account, SYSTEM and Administrators only: repairable");
equal(ownerRepairRefusal(folder(SYSTEM), SELF), undefined, "SYSTEM-owned: repairable");
equal(ownerRepairRefusal(folder(OTHER), SELF), "is owned by another account", "another user account owns it");
equal(ownerRepairRefusal(folder(NETWORK), SELF), "is owned by another account", "Network Service owns it");
equal(ownerRepairRefusal(folder(TI), SELF), "is owned by another account", "TrustedInstaller owns it");
equal(ownerRepairRefusal(folder(SELF), SELF), "is already owned by this account", "nothing to repair");
equal(ownerRepairRefusal(folder(ADMINS, [...own, allow(USERS, MODIFY, 3)]), SELF), "lets another account write to it", "Users may modify");
equal(ownerRepairRefusal(folder(ADMINS, [...own, allow(OTHER, 0x0002)]), SELF), "lets another account write to it", "one other user may add files");
equal(ownerRepairRefusal(folder(ADMINS, [...own, allow(OTHER, 0x00010000)]), SELF), "lets another account write to it", "one other user may delete it");
equal(ownerRepairRefusal(folder(ADMINS, [...own, allow(TI, FULL)]), SELF), "lets another account write to it", "TrustedInstaller is not among the accounts that may write");
equal(ownerRepairRefusal(folder(ADMINS, [...own, allow(USERS, READ, 3)]), SELF), undefined, "read-only access for Users does not stop the repair");
equal(ownerRepairRefusal(folder(ADMINS, [...own, allow(USERS, MODIFY, 8)]), SELF), undefined, "an inherit-only entry does not apply to this folder");
equal(ownerRepairRefusal(folder(ADMINS, [...own, allow("S-1-3-0", FULL, 3)]), SELF), undefined, "CREATOR OWNER applies to later entries only");
equal(ownerRepairRefusal(folder(ADMINS, [...own, { sid: USERS, type: 1, mask: FULL, flags: 0 }]), SELF), undefined, "a deny entry grants nothing");
equal(ownerRepairRefusal(folder(ADMINS, [...own, { sid: USERS, type: 5, mask: FULL, flags: 0 }]), SELF), "has an access entry this repair does not understand", "an entry type it does not read");
equal(ownerRepairRefusal(folder(ADMINS, null), SELF), "has no access list", "no access list grants everyone everything");
equal(ownerRepairRefusal(folder(ADMINS, own, { reparse: true }), SELF), "is a link, junction or other reparse point", "a link");
equal(ownerRepairRefusal(folder(ADMINS, own, { directory: false }), SELF), "is not a folder", "a file");

// The walk, over a real config tree with injected owners.
const root = mkdtempSync(join(tmpdir(), "owner-repair-"));
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.COTAL_HOME = join(root, "home");
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const config = globalConfigDir();
const leaf = join(config, "installs", "key", "sets", "0.197.1");
mkdirSync(leaf, { recursive: true });
mkdirSync(process.env.COTAL_HOME, { recursive: true });
const outside = join(root, "elsewhere");
mkdirSync(outside, { recursive: true });

function world(initial: Record<string, WindowsSecurity>, failOn: string[] = []) {
  const state = new Map(Object.entries(initial));
  const calls: string[] = [], recorded: OwnerRepair[] = [];
  return {
    state, calls, recorded,
    deps: {
      security: (path: string) => state.get(path),
      self: () => SELF,
      setOwner: (path: string, sid: string) => { calls.push(`${path}|${sid}`); if (failOn.includes(path)) throw new Error("A required privilege is not held by the client."); state.set(path, { ...state.get(path)!, owner: sid }); },
      now: () => new Date("2026-12-06T12:00:00.000Z"),
      record: (repair: OwnerRepair) => { recorded.push(repair); },
    },
  };
}
const installs = join(config, "installs"), key = join(installs, "key"), sets = join(key, "sets");
const tree = (owner: string, dacl: WindowsAce[] | null = own) => ({ [config]: folder(SELF), [installs]: folder(owner, dacl), [key]: folder(SELF), [sets]: folder(SELF), [leaf]: folder(SELF) });

{
  const w = world(tree(ADMINS));
  const changed = repairFolderOwners(leaf, w.deps);
  equal(changed, [{ folder: installs, oldOwner: ADMINS, newOwner: SELF, at: "2026-12-06T12:00:00.000Z" }], "only the folder an elevated shell owned is repaired, with its old owner and the time");
  equal(w.calls, [`${installs}|${SELF}`], "one owner change, to this account, nothing else");
  equal(w.recorded, changed, "each change is recorded");
  equal(w.state.get(installs)!.dacl, own, "the access list is the one it was");
  equal(ownerRepairLine(changed[0]!), `Made your account the owner of ${installs}.`, "the line the update prints");
}
{
  const w = world({ ...tree(ADMINS), [config]: folder(ADMINS), [key]: folder(SYSTEM) });
  equal(repairFolderOwners(leaf, w.deps).map(repair => repair.folder), [config, installs, key], "every folder of the chain Administrators or SYSTEM own is repaired, outermost first");
}
for (const [name, owner, dacl] of [["another account owns it", OTHER, own], ["Network Service owns it", NETWORK, own], ["Users may modify it", ADMINS, [...own, allow(USERS, MODIFY, 3)]], ["another user may write to it", ADMINS, [...own, allow(OTHER, FULL)]]] as const) {
  const w = world(tree(owner, dacl as WindowsAce[]));
  equal(repairFolderOwners(leaf, w.deps), [], `${name}: nothing repaired`);
  equal(w.calls, [], `${name}: no owner change was asked for`);
  equal(w.recorded, [], `${name}: nothing recorded`);
}
{
  const w = world(tree(ADMINS), [installs]);
  equal(repairFolderOwners(leaf, w.deps), [], "a privilege the account lacks leaves the folder as it was");
  equal(w.state.get(installs)!.owner, ADMINS, "and the owner is unchanged");
  equal(w.recorded, [], "and nothing is recorded as changed");
}
{
  const w = world(tree(ADMINS));
  w.deps.setOwner = (path: string) => { w.calls.push(path); };
  equal(repairFolderOwners(leaf, w.deps), [], "an owner change that did not take effect is not reported");
}
{
  const w = world(tree(ADMINS));
  const resolved = repairFolderOwners(join(outside, "x"), w.deps);
  equal(resolved, [], "a folder outside this account's config tree is never touched");
  equal(w.calls, [], "and nothing was asked for");
}
{
  const w = world({ [config]: folder(SELF) });
  equal(repairFolderOwners(leaf, w.deps), [], "a folder that does not exist yet ends the walk without a change");
  equal(w.calls, [], "and without an owner change");
}
{
  const w = world(tree(ADMINS));
  w.deps.security = () => { throw new Error("unreadable"); };
  equal(repairFolderOwners(leaf, w.deps), [], "an unreadable folder is left for the existing check");
}
equal(repairFolderOwners(leaf), [], "off Windows, with no injected reader, it does nothing");

// The sentence, and which errors get it.
const gap = (path: string, reason: string) => new Error(`connector retention path is not private: ${path} ${reason}`);
equal(ownerRefusalOf(gap("C:\\u\\Cotal\\installs", "is owned by another account")), { folder: "C:\\u\\Cotal\\installs", reason: "is owned by another account" }, "an owner refusal names its folder for the diagnostics");
equal(ownerRefusalOf(gap("C:\\u\\Cotal\\installs", "lets another account write, delete")), { folder: "C:\\u\\Cotal\\installs", reason: "lets another account write, delete" }, "an access list refusal names its folder");
equal(ownerRefusalOf(gap("C:\\u\\Cotal\\installs", "is a link, junction or other reparse point")), undefined, "a link keeps its own message");
equal(ownerRefusalOf(gap("C:\\u\\Cotal\\installs", "could not be read")), undefined, "an unreadable folder keeps its own message");
equal(ownerRefusalOf(gap("C:\\u\\Cotal\\installs", "has an access entry this check does not understand")), undefined, "an entry the check does not understand keeps its own message");
equal(ownerRefusalOf(new Error("anything else")), undefined, "another error keeps its own message");
equal(ownerRefusalSentence, "Cotal couldn't update because one of its folders belongs to another account on this computer. Someone who manages this computer needs to make that folder yours again.", "the approved sentence, without the folder");
check(!ownerRefusalSentence.includes("\\"), "no path in the sentence");
check(!existsSync(join(process.env.COTAL_HOME!, "update-owner-repairs.jsonl")) || readFileSync(join(process.env.COTAL_HOME!, "update-owner-repairs.jsonl"), "utf8") === "", "the tests wrote no diagnostics file");

console.log(`windows-owner-repair: ${checks} checks`);
