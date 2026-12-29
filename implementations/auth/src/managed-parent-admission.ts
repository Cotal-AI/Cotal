import { readFileSync, rmSync, statSync, type BigIntStats } from "node:fs";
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

function path(dir: string, family: string, coordinates: unknown[]) {
  return join(dir, "parent-evidence", `${family}.${contractDigest(coordinates).slice(7)}.json`);
}

function readOccurrence(file: string): ParentAdmissionEvidence | undefined {
  try {
    const row = JSON.parse(readFileSync(file, "utf8")) as ParentAdmissionEvidence | null;
    if (row && isLinkOperationId(row.grantOccurrence) && typeof row.owner === "string" && typeof row.actor === "string" &&
        typeof row.lifecycleUid === "string" && (!Object.hasOwn(row, "ceiling") || validCeiling(row.ceiling))) return row;
  } catch { /* Missing or unreadable evidence cannot attest an edge. */ }
  return undefined;
}

export function clearGrantOccurrence(dir: string, owner: string, actor: string): void {
  rmSync(path(dir, "grant", [owner, actor]), { force: true });
}

export function grantFileIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

export function recordGrantOccurrence(dir: string, row: GrantOccurrence, file: string): void {
  try {
    mkSecretDir(join(dir, "parent-evidence"));
    writeSecretFileAtomic(path(dir, "grant", [row.owner, row.actor]), JSON.stringify({ ...row, file, fileIdentity: grantFileIdentity(statSync(file, { bigint: true })) }));
  } catch { /* The grant is already written; without its occurrence it cannot attest an edge. */ }
}

export function captureGrantOccurrence(dir: string, caller: EpCaller, readIdentity?: string): GrantOccurrence | undefined {
  const row = readOccurrence(path(dir, "grant", [caller.owner, caller.actor])) as
    (GrantOccurrence & { file?: string; fileIdentity?: string }) | undefined;
  try {
    if (row?.owner === caller.owner && row.actor === caller.actor && row.lifecycleUid === caller.uid &&
        row.file && (readIdentity === undefined || row.fileIdentity === readIdentity) && row.fileIdentity === grantFileIdentity(statSync(row.file, { bigint: true }))) {
      const { owner, actor, lifecycleUid, grantOccurrence } = row;
      return { owner, actor, lifecycleUid, grantOccurrence };
    }
  } catch { /* An older writer or restored row cannot inherit the original occurrence. */ }
  return undefined;
}

export function generationKey(caller: IssuedCaller): string {
  return contractDigest([caller.owner, caller.actor, caller.uid, caller.generation]);
}

export function recordParentAdmission(dir: string, space: string, kind: ParentAdmissionKind, key: string, row: ParentAdmissionEvidence | undefined): void {
  try {
    mkSecretDir(join(dir, "parent-evidence"));
    writeSecretFileCreateOnly(path(dir, `${kind}-seen`, [space, key]), "1");
    if (row) writeSecretFileCreateOnly(path(dir, kind, [space, key]), JSON.stringify(row));
  } catch { /* No retry may fill an earlier admission's missing association. */ }
}

export function readParentAdmission(dir: string, space: string, kind: ParentAdmissionKind, key: string): ParentAdmissionEvidence | undefined {
  return readOccurrence(path(dir, kind, [space, key]));
}

/** The root credential an issued generation was signed in with. Its evidence names only the actor grant, so a request that
 *  must prove the root reads it here. Written once, before the accepted row; a failed write fails the sign-in. */
export function recordGenerationRoot(dir: string, space: string, caller: IssuedCaller, credentialId: string): void {
  mkSecretDir(join(dir, "parent-evidence"));
  writeSecretFileCreateOnly(path(dir, "generation-root", [space, generationKey(caller)]), JSON.stringify({ v: 1, generation: caller.generation, credentialId }));
}

/** Undefined when no root was recorded. A record that cannot be read or names another generation throws. */
export function readGenerationRoot(dir: string, space: string, caller: IssuedCaller): string | undefined {
  let text: string;
  try { text = readFileSync(path(dir, "generation-root", [space, generationKey(caller)]), "utf8"); }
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
