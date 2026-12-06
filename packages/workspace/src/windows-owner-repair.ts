import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";
import { readWindowsBinding } from "./win32-process.js";
import type { WindowsAce, WindowsSecurity } from "./windows-writer-gap.js";

const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
const CREATOR_OWNER = "S-1-3-0";
const INHERIT_ONLY = 0x8;
// The rights that let an account write an entry or take it over, and delete from it.
const WRITE_RIGHTS = 0x0002 | 0x0004 | 0x0010 | 0x0040 | 0x0100 | 0x00010000 | 0x00040000 | 0x00080000 | 0x10000000 | 0x40000000 | 0x02000000;

export const ownerRepairLog = "update-owner-repairs.jsonl";

/** One owner change, as the update reports it and the diagnostics file records it. The path is a field here and never
 *  part of a person-facing sentence. */
export interface OwnerRepair {
  readonly folder: string;
  readonly oldOwner: string;
  readonly newOwner: string;
  readonly at: string;
}

interface Dependencies {
  readonly security: (path: string) => WindowsSecurity | undefined;
  readonly self: () => string;
  readonly setOwner: (path: string, sid: string) => void;
  readonly now: () => Date;
  readonly record: (repair: OwnerRepair) => void;
}

/** Why a folder is not one the update may take over, or undefined when it is. The owner must be Administrators or
 *  SYSTEM, and the access list may give write to nobody but this account, SYSTEM and Administrators. TrustedInstaller is
 *  not among them: the repair is for a folder this account's own tools made, and nothing else belongs in its tree. */
export function ownerRepairRefusal(security: WindowsSecurity, self: string): string | undefined {
  if (security.reparse) return "is a link, junction or other reparse point";
  if (!security.directory) return "is not a folder";
  if (security.owner === self) return "is already owned by this account";
  if (security.owner !== ADMINISTRATORS && security.owner !== SYSTEM) return "is owned by another account";
  if (security.dacl === null) return "has no access list";
  for (const ace of security.dacl as readonly WindowsAce[]) {
    if (ace.flags & INHERIT_ONLY || ace.sid === CREATOR_OWNER || ace.type === 1) continue;
    if (ace.type !== 0) return "has an access entry this repair does not understand";
    if (ace.sid === self || ace.sid === SYSTEM || ace.sid === ADMINISTRATORS) continue;
    if (ace.mask & WRITE_RIGHTS) return "lets another account write to it";
  }
  return undefined;
}

function inside(config: string, path: string): boolean {
  const rel = relative(config, resolve(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !/^[A-Za-z]:/.test(rel));
}

/** The folders from the config down to `leaf`, outermost first, each one the update is about to use. */
function chain(config: string, leaf: string): string[] {
  const folders: string[] = [];
  for (let at = resolve(leaf); inside(config, at); at = dirname(at)) {
    folders.unshift(at);
    if (at === config) break;
  }
  return folders;
}

/** Make this account the owner of each folder from the config down to `leaf` that Administrators or SYSTEM own, when
 *  that is all the existing check objects to and no other account could write to the folder. It changes the owner only,
 *  never the access list, and never elevates: if setting the owner needs a privilege this account lacks, the folder is
 *  left as it was and the existing check refuses it as it would have. Returns the changes made. A folder it may not
 *  repair is left for the existing check to judge, with nothing changed. Windows only. */
export function repairFolderOwners(leaf: string, dependencies: Partial<Dependencies> = {}): OwnerRepair[] {
  if (process.platform !== "win32" && dependencies.security === undefined) return [];
  const config = resolve(globalConfigDir());
  if (!inside(config, leaf)) return [];
  const read = dependencies.security ?? ((path: string) => lstatSync(path, { throwIfNoEntry: false }) === undefined ? undefined : nativeSecurity(path));
  const self = (dependencies.self ?? nativeSelf)();
  const setOwner = dependencies.setOwner ?? nativeSetOwner;
  const now = dependencies.now ?? (() => new Date());
  const record = dependencies.record ?? appendRepair;
  const changed: OwnerRepair[] = [];
  for (const folder of chain(config, leaf)) {
    let security: WindowsSecurity | undefined;
    try { security = read(folder); }
    catch { break; }
    if (!security) break;
    if (ownerRepairRefusal(security, self) !== undefined) continue;
    try { setOwner(folder, self); }
    catch { continue; }
    let after: WindowsSecurity | undefined;
    try { after = read(folder); }
    catch { continue; }
    if (after?.owner !== self) continue;
    const repair = { folder, oldOwner: security.owner, newOwner: self, at: now().toISOString() };
    record(repair);
    changed.push(repair);
  }
  return changed;
}

function nativeSecurity(path: string): WindowsSecurity {
  return readWindowsBinding((binding, target) => binding.securityInfo(target), path);
}

function nativeSelf(): string {
  return readWindowsBinding(binding => binding.userSid(), null);
}

function nativeSetOwner(path: string, sid: string): void {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  execFileSync(join(root, "System32", "icacls.exe"), [path, "/setowner", `*${sid}`], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
}

function appendRepair(repair: OwnerRepair): void {
  appendFileSync(join(homeCotalDir(), ownerRepairLog), `${JSON.stringify(repair)}\n`, { mode: 0o600 });
}

/** The line the update prints for each change. The folder is named because the person can then see what changed. */
export function ownerRepairLine(repair: OwnerRepair): string {
  return `Made your account the owner of ${repair.folder}.`;
}

/** The sentence a person sees when the update stops at a folder another account owns or can write to. */
export const ownerRefusalSentence = "Cotal couldn't update because one of its folders belongs to another account on this computer. Someone who manages this computer needs to make that folder yours again.";

const retentionOwnerGap = /connector retention path is not private: (.*) (is owned by another account|lets another account [^\r\n]*)/;

/** The folder and reason when an error is the connector storage check refusing a folder because of its owner or its
 *  access list, so the update can word the refusal for a person. The check and its own message are not changed for any
 *  other caller. A link, an unreadable folder or an access entry the check does not understand is not matched. */
export function ownerRefusalOf(error: unknown): { folder: string; reason: string } | undefined {
  const found = retentionOwnerGap.exec(error instanceof Error ? error.message : String(error));
  return found ? { folder: found[1]!, reason: found[2]! } : undefined;
}

/** Keep the folder where a person can look it up, in the diagnostics file and not in the sentence. */
export function recordOwnerRefusal(refusal: { folder: string; reason: string }, now: () => Date = () => new Date()): void {
  try { appendFileSync(join(homeCotalDir(), ownerRepairLog), `${JSON.stringify({ refused: refusal.folder, reason: refusal.reason, at: now().toISOString() })}\n`, { mode: 0o600 }); }
  catch { /* The refusal is still reported; the diagnostics line is best effort. */ }
}
