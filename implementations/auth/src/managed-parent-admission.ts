import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertValidChannel, contractDigest, isLinkOperationId, mkSecretDir, writeSecretFileAtomic, writeSecretFileCreateOnly,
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

function fileIdentity(file: string): string {
  const stat = statSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

// Only the local grant file carries tenure. A permission rewrite replaces the parent
// occurrence, but does not interrupt an interactive actor's service appointment.
export function recordGrantOccurrence(dir: string, row: GrantOccurrence, file: string, tenure?: string): void {
  try {
    mkSecretDir(join(dir, "parent-evidence"));
    writeSecretFileAtomic(path(dir, "grant", [row.owner, row.actor]), JSON.stringify({ ...row, tenure, file, fileIdentity: fileIdentity(file) }));
  } catch { /* The grant is already written; without its occurrence it cannot attest an edge. */ }
}

export function captureGrantOccurrence(dir: string, caller: EpCaller): GrantOccurrence | undefined {
  return currentGrantEvidence(dir, caller)?.occurrence;
}

export function currentGrantEvidence(dir: string, caller: EpCaller) {
  const row = readOccurrence(path(dir, "grant", [caller.owner, caller.actor])) as
    (GrantOccurrence & { file?: string; fileIdentity?: string; tenure?: string }) | undefined;
  try {
    if (row?.owner === caller.owner && row.actor === caller.actor && row.lifecycleUid === caller.uid &&
        row.file && row.fileIdentity === fileIdentity(row.file)) {
      const { owner, actor, lifecycleUid, grantOccurrence } = row;
      // An existing grant's first provable occurrence starts its tenure on upgrade.
      const tenure = Object.hasOwn(row, "tenure") ? row.tenure : grantOccurrence;
      if (!isLinkOperationId(tenure)) return undefined;
      return { occurrence: { owner, actor, lifecycleUid, grantOccurrence }, tenure };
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

export function recordIssuedParentAdmission(dir: string, space: string, kind: "spawn" | "run", key: string, caller: IssuedCaller): void {
  const occurrence = readParentAdmission(dir, space, "generation", generationKey(caller));
  recordParentAdmission(dir, space, kind, key, occurrence);
}

export function runParentAdmissionKey(admission: unknown): string {
  return contractDigest(admission);
}
