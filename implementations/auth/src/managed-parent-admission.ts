import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { contractDigest, isLinkOperationId, mkSecretDir, writeSecretFileAtomic, writeSecretFileCreateOnly,
  type EpCaller, type IssuedCaller } from "@cotal-ai/core";

type Grant = { owner: string; actor: string; lifecycleUid: string };
export type GrantOccurrence = Grant & { grantOccurrence: string };
type ParentAdmissionKind = "generation" | "spawn" | "run";

function path(dir: string, family: string, coordinates: unknown[]) {
  return join(dir, "parent-evidence", `${family}.${contractDigest(coordinates).slice(7)}.json`);
}

function readOccurrence(file: string): GrantOccurrence | undefined {
  try {
    const row = JSON.parse(readFileSync(file, "utf8")) as GrantOccurrence | null;
    if (row && isLinkOperationId(row.grantOccurrence) && typeof row.owner === "string" && typeof row.actor === "string" &&
        typeof row.lifecycleUid === "string") return row;
  } catch { /* Missing or unreadable evidence cannot attest an edge. */ }
  return undefined;
}

export function clearGrantOccurrence(dir: string, owner: string, actor: string): void {
  rmSync(path(dir, "grant", [owner, actor]), { force: true });
}

export function recordGrantOccurrence(dir: string, row: GrantOccurrence): void {
  try {
    mkSecretDir(join(dir, "parent-evidence"));
    writeSecretFileAtomic(path(dir, "grant", [row.owner, row.actor]), JSON.stringify(row));
  } catch { /* The grant is already written; without its occurrence it cannot attest an edge. */ }
}

export function captureGrantOccurrence(dir: string, caller: EpCaller): GrantOccurrence | undefined {
  const row = readOccurrence(path(dir, "grant", [caller.owner, caller.actor]));
  return row?.owner === caller.owner && row.actor === caller.actor && row.lifecycleUid === caller.uid ? row : undefined;
}

export function generationKey(caller: IssuedCaller): string {
  return contractDigest([caller.owner, caller.actor, caller.uid, caller.generation]);
}

export function recordParentAdmission(dir: string, space: string, kind: ParentAdmissionKind, key: string, row: GrantOccurrence | undefined): void {
  try {
    mkSecretDir(join(dir, "parent-evidence"));
    writeSecretFileCreateOnly(path(dir, `${kind}-seen`, [space, key]), "1");
    if (row) writeSecretFileCreateOnly(path(dir, kind, [space, key]), JSON.stringify(row));
  } catch { /* No retry may fill an earlier admission's missing association. */ }
}

export function readParentAdmission(dir: string, space: string, kind: ParentAdmissionKind, key: string): GrantOccurrence | undefined {
  return readOccurrence(path(dir, kind, [space, key]));
}

export function recordIssuedParentAdmission(dir: string, space: string, kind: "spawn" | "run", key: string, caller: IssuedCaller): void {
  const occurrence = readParentAdmission(dir, space, "generation", generationKey(caller));
  recordParentAdmission(dir, space, kind, key, occurrence);
}

export function runParentAdmissionKey(admission: unknown): string {
  return contractDigest(admission);
}
