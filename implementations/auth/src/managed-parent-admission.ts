import { readFileSync, rmSync, statSync, type BigIntStats } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { assertCredentialIdTail, assertValidChannel, contractDigest, isLinkOperationId, mkSecretDir, writeSecretFileAtomic, writeSecretFileCreateOnly,
  type EpCaller, type IssuedCaller, type RunDelegation } from "@cotal-ai/core";

type Grant = { owner: string; actor: string; lifecycleUid: string };
export type GrantOccurrence = Grant & { grantOccurrence: string };
export type ParentAdmissionEvidence = GrantOccurrence & { ceiling?: RunDelegation };
type ParentAdmissionKind = "generation" | "spawn" | "run";

function validCeiling(value: unknown): value is RunDelegation {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== "allowPublish,allowSubscribe,scope") return false;
  const { scope, allowSubscribe, allowPublish } = value as Record<string, unknown>;
  if (!Array.isArray(scope) || !scope.every(item => typeof item === "string" && /^[A-Za-z0-9_:-]+$/.test(item))) return false;
  return [allowSubscribe, allowPublish].every(list => Array.isArray(list) && list.every(item => {
    if (typeof item !== "string") return false;
    try { assertValidChannel(item); return true; } catch { return false; }
  }));
}

export function parentEvidencePath(dir: string, family: string, coordinates: unknown[]) {
  return join(dir, "parent-evidence", `${family}.${contractDigest(coordinates).slice(7)}.json`);
}

function parseOccurrence(text: string): ParentAdmissionEvidence {
  let row: ParentAdmissionEvidence | null | undefined;
  try { row = JSON.parse(text) as ParentAdmissionEvidence | null; } catch { /* Refused below, without the text. */ }
  if (row && isLinkOperationId(row.grantOccurrence) && typeof row.owner === "string" && typeof row.actor === "string" &&
      typeof row.lifecycleUid === "string" && (!Object.hasOwn(row, "ceiling") || validCeiling(row.ceiling))) return row;
  throw new Error("an occurrence record is malformed");
}

function readOccurrence(file: string): ParentAdmissionEvidence | undefined {
  try { return parseOccurrence(readFileSync(file, "utf8")); }
  catch { return undefined; /* Missing or unreadable evidence cannot attest an edge. */ }
}

export function clearGrantOccurrence(dir: string, owner: string, actor: string): void {
  rmSync(parentEvidencePath(dir, "grant", [owner, actor]), { force: true });
}

/** Remove the record of a grant file that is about to be replaced or removed. It stands for that file alone, so a record
 *  that can't be removed attests nothing afterwards and must not hold up a cut or a revoke. */
export function dropGrantOccurrence(dir: string, owner: string, actor: string): void {
  try { clearGrantOccurrence(dir, owner, actor); } catch { /* See above. */ }
}

/** Remove the start record of a local Manager's agent. It names one lifecycle, so one that can't be removed proves nothing
 *  for the next. */
export function dropLocalStart(dir: string, owner: string, actor: string): void {
  try { rmSync(parentEvidencePath(dir, "start", [owner, actor]), { force: true }); } catch { /* See above. */ }
}

/** Remove what is kept beside a grant that is removed. */
export function dropGrantRecords(dir: string, owner: string, actor: string): void {
  dropGrantOccurrence(dir, owner, actor);
  dropLocalStart(dir, owner, actor);
}

export function grantFileIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

export function recordGrantOccurrence(dir: string, row: GrantOccurrence, file: string): void {
  try {
    mkSecretDir(join(dir, "parent-evidence"));
    writeSecretFileAtomic(parentEvidencePath(dir, "grant", [row.owner, row.actor]), JSON.stringify({ ...row, file, fileIdentity: grantFileIdentity(statSync(file, { bigint: true })) }));
  } catch { /* The grant is already written; without its occurrence it cannot attest an edge. */ }
}

export function unlessMissing<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The occurrence that stands for a grant's file as it is now. There is none without a record, or when the record is for
 *  another lifecycle or another file: an older writer or a restored row cannot inherit the original occurrence. A record or
 *  grant file that cannot be read says neither, so it throws. */
export function readGrantOccurrence(dir: string, caller: EpCaller, readIdentity?: string): GrantOccurrence | undefined {
  const text = unlessMissing(() => readFileSync(parentEvidencePath(dir, "grant", [caller.owner, caller.actor]), "utf8"));
  if (text === undefined) return undefined;
  const { owner, actor, lifecycleUid, grantOccurrence, file, fileIdentity } = parseOccurrence(text) as GrantOccurrence & { file?: string; fileIdentity?: string };
  if (owner !== caller.owner || actor !== caller.actor || lifecycleUid !== caller.uid || !file ||
      (readIdentity !== undefined && fileIdentity !== readIdentity)) return undefined;
  const stat = unlessMissing(() => statSync(file, { bigint: true }));
  return stat && fileIdentity === grantFileIdentity(stat) ? { owner, actor, lifecycleUid, grantOccurrence } : undefined;
}

export function captureGrantOccurrence(dir: string, caller: EpCaller, readIdentity?: string): GrantOccurrence | undefined {
  try { return readGrantOccurrence(dir, caller, readIdentity); }
  catch { return undefined; /* Unreadable evidence cannot attest an edge. */ }
}

export function generationKey(caller: IssuedCaller): string {
  return contractDigest([caller.owner, caller.actor, caller.uid, caller.generation]);
}

export function recordParentAdmission(dir: string, space: string, kind: ParentAdmissionKind, key: string, row: ParentAdmissionEvidence | undefined): void {
  try {
    mkSecretDir(join(dir, "parent-evidence"));
    writeSecretFileCreateOnly(parentEvidencePath(dir, `${kind}-seen`, [space, key]), "1");
    if (row) writeSecretFileCreateOnly(parentEvidencePath(dir, kind, [space, key]), JSON.stringify(row));
  } catch { /* No retry may fill an earlier admission's missing association. */ }
}

export function readParentAdmission(dir: string, space: string, kind: ParentAdmissionKind, key: string): ParentAdmissionEvidence | undefined {
  return readOccurrence(parentEvidencePath(dir, kind, [space, key]));
}

/** The root credential an issued generation was signed in with. Its evidence names only the actor grant, so a request that
 *  must prove the root reads it here. Written once, before the accepted row; a failed write fails the sign-in. */
export function recordGenerationRoot(dir: string, space: string, caller: IssuedCaller, credentialId: string): void {
  mkSecretDir(join(dir, "parent-evidence"));
  writeSecretFileCreateOnly(parentEvidencePath(dir, "generation-root", [space, generationKey(caller)]), JSON.stringify({ v: 1, generation: caller.generation, credentialId }));
}

/** Undefined when no root was recorded. A record that cannot be read or names another generation throws. */
export function readGenerationRoot(dir: string, space: string, caller: IssuedCaller): string | undefined {
  let text: string;
  try { text = readFileSync(parentEvidencePath(dir, "generation-root", [space, generationKey(caller)]), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  const row = JSON.parse(text) as Record<string, unknown> | null;
  if (!row || Object.keys(row).sort().join(",") !== "credentialId,generation,v" || row.v !== 1 || row.generation !== caller.generation)
    throw new Error("the recorded root credential does not belong to this sign-in");
  return assertCredentialIdTail(row.credentialId as string, "recorded root credential");
}

export function recordIssuedParentAdmission(dir: string, space: string, kind: "spawn" | "run", key: string, caller: IssuedCaller): void {
  const occurrence = readParentAdmission(dir, space, "generation", generationKey(caller));
  recordParentAdmission(dir, space, kind, key, occurrence);
}

export function runParentAdmissionKey(admission: unknown): string {
  return contractDigest(admission);
}

/** The notes of one sign-in. Every other file in the folder belongs to a grant, a start, a start attempt or a workflow. */
const SIGN_IN_NOTE = /^generation(?:-seen|-root)?\.[0-9a-f]{64}\.json$/;
/** A sign-in ends at most 15 minutes after its notes are written, and a start it asked for reads them within 5 more. */
const SIGN_IN_NOTE_KEEP_MS = 60 * 60_000;
const SIGN_IN_NOTE_SWEEP_MS = 10 * 60_000;

/** Remove the notes of sign-ins that have ended, at most `limit` in one pass. Name and age decide, not the content: a note
 *  of an ended sign-in proves nothing. One that can't be removed does not hold up the others. */
export async function removeEndedSignInNotes(dir: string, { limit = 10_000, remove = unlink }: { limit?: number; remove?: (file: string) => Promise<void> } = {}): Promise<void> {
  const folder = join(dir, "parent-evidence"), failures: unknown[] = [];
  const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
  const entries = await readdir(folder, { withFileTypes: true }).catch(error => { if (gone(error)) return []; throw error; });
  let removed = 0;
  for (const entry of entries) {
    if (removed === limit) break;
    if (!entry.isFile() || !SIGN_IN_NOTE.test(entry.name)) continue;
    const file = join(folder, entry.name);
    try {
      if (Date.now() - (await lstat(file)).mtimeMs <= SIGN_IN_NOTE_KEEP_MS) continue;
      await remove(file);
      removed++;
    } catch (error) { if (!gone(error)) failures.push(error); }
  }
  if (failures.length) throw new Error(`old sign-in notes that could not be removed: ${failures.length}; the first: ${failures[0] instanceof Error ? failures[0].message : String(failures[0])}`);
}

/** {@link removeEndedSignInNotes} for a caller that asks more often than the notes need. */
export function signInNoteSweep(dir: string): () => Promise<void> {
  let next = 0;
  return async () => {
    if (performance.now() < next) return;
    next = performance.now() + SIGN_IN_NOTE_SWEEP_MS;
    await removeEndedSignInNotes(dir);
  };
}
