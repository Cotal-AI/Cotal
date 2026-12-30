/**
 * This computer's record for one account, where Cotal can't use it.
 *
 * The record holds only the id under which the account lists this computer. While it can't be read, the account isn't asked at all, and nothing
 * writes a new id over it. A sign-out that is whole moves a damaged one away, so the person's next sign-in lists the computer anew.
 *
 * - Damaged means: no valid JSON, or JSON that is no object. Any other record may come from a newer Cotal and stays, and so do a link and a file
 *   that can't be read.
 * - The last repair that the account asked for is kept beside the id (`repair.json`). It goes first, so a new id never shows the answer of the old
 *   one. If the id's record can't follow, it is put back.
 * - Each is moved to one fixed name beside it, so at most one copy of each stays.
 */
import { renameSync } from "node:fs";
import { join } from "node:path";
import { loadIdpSession, signedInMachineAccounts } from "@cotal-ai/auth";
import { acquireLockAsync, type ComputerRecordOutcome } from "@cotal-ai/workspace";
import { accountRecordDir, COMPUTER_RECORD, computerIdentity, REPAIR_RECORD } from "./account-identity.js";
import type { CloudRepair } from "./cloud-repair.js";
import { flushRecord, readOwnFile, sameOwnFile, type OwnFile } from "./own-file.js";

type Account = ReturnType<typeof signedInMachineAccounts>[number];
type Issue = "damaged" | "other-version";
export interface UnusableComputerRecord { readonly account: Account; readonly issue: Issue }

const UNREAD = "Cotal couldn't read this computer's record for this account, so changes from this account don't reach this computer.";
const RECORD_KEPT = "Cotal couldn't move this computer's record for this account. It was kept.";
const read = (dir: string, name: string) => readOwnFile(dir, name, "the account's record folder", RECORD_KEPT);
const aside = (path: string) => `${path}.set-aside`;

function issueOf(bytes: Buffer): Issue | undefined {
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString("utf8")); } catch { return "damaged"; }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "damaged";
  return computerIdentity(raw) ? undefined : "other-version";
}

/** Undefined where the record is absent or in order, and also where it can't be read as this account's own file. */
function recordIssue(home: string, account: { issuer: string; sub: string }): Issue | undefined {
  try {
    const record = read(accountRecordDir(home, account), COMPUTER_RECORD);
    return record && issueOf(record.bytes);
  } catch { return undefined; }
}

/** What the person sees while the record can't be used, with the step that helps where there is one. */
export function computerRecordProblem(home: string, account: { issuer: string; sub: string }): { readonly message: string; readonly reason: string } {
  switch (recordIssue(home, account)) {
    case "damaged": return { message: `${UNREAD} Sign out and sign in again to list this computer anew.`, reason: "computer-record-damaged" };
    case "other-version": return { message: `${UNREAD} A newer version of Cotal may have written it. Update Cotal.`, reason: "computer-record-newer" };
    default: return { message: UNREAD, reason: "computer-record-unreadable" };
  }
}

/** The account's record that Cotal can't use, looked up before the sign-out: with the sign-in goes what says which folder is the account's. */
export function unusableComputerRecord(home: string, idpUrl: string, sub: string | undefined): UnusableComputerRecord | undefined {
  try {
    const account = signedInMachineAccounts(home).find(item => item.idpUrl === idpUrl && item.sub === sub);
    const issue = account && recordIssue(home, account);
    return issue && { account, issue };
  } catch { return undefined; }
}

/** Both reads see one file, or both see none. */
const unchanged = (dir: string, name: string, before: OwnFile | undefined): boolean => {
  const now = read(dir, name);
  return now && before ? sameOwnFile(now, before) : now === before;
};

function moveRecords(dir: string): boolean {
  const record = read(dir, COMPUTER_RECORD), repair = read(dir, REPAIR_RECORD);
  if (!record || issueOf(record.bytes) !== "damaged" || !unchanged(dir, REPAIR_RECORD, repair)) return false;
  if (repair) renameSync(repair.path, aside(repair.path));
  try {
    if (repair) flushRecord(aside(repair.path));
    if (!unchanged(dir, COMPUTER_RECORD, record)) throw new Error(RECORD_KEPT);
    renameSync(record.path, aside(record.path));
  } catch (error) {
    if (repair) renameSync(aside(repair.path), repair.path);
    throw error;
  }
  return true;
}

/** Move a damaged record of a signed-out account away. False where anything speaks against it, and then it stays as it is: a sign-in that uses
 *  this folder again, a repair that is still running, or a file that isn't what it was. */
export async function setComputerRecordAside(home: string, account: Account, repair?: Pick<CloudRepair, "forget">): Promise<boolean> {
  try {
    const dir = accountRecordDir(home, account);
    const lock = await acquireLockAsync(join(home, "idp-sessions.lock"), { label: "sign-in file", waitMs: 5000 });
    try {
      if (loadIdpSession(home, account.idpUrl) || signedInMachineAccounts(home).some(item => accountRecordDir(home, item) === dir)) return false;
      return repair ? repair.forget({ key: account.ownerKey, dir }, () => moveRecords(dir)) : moveRecords(dir);
    } finally { lock.release(); }
  } catch { return false; }
}

/** What the sign-out says about the record. Only one that is whole moves it: the sign-in is gone, and no agent of the account is left here. */
export async function settleComputerRecord({ account, issue }: UnusableComputerRecord, whole: boolean, setAside: (account: Account) => Promise<boolean>): Promise<ComputerRecordOutcome> {
  if (issue === "other-version") return issue;
  return whole && await setAside(account) ? "set-aside" : "kept";
}
