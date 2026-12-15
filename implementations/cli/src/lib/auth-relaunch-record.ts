/** The persisted count of a stack's auth member relaunches, `.cotal/auth-relaunch.<space key>.json`. It
 *  outlives the foreground `up` that writes it, so a restarted one keeps counting, and a completed
 *  whole-stack stop removes it. A record that is present and cannot be read is never treated as empty:
 *  it reads as capped, and its bytes are left in place for that stop to remove. */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { spaceKey } from "@cotal-ai/workspace";

export interface RelaunchAttempt { launchRequestId: string | null; at: string }
export interface RelaunchRecord { v: 1; instanceId: string; attempts: RelaunchAttempt[]; cappedAt?: string }
/** `unreadable`: present, and not a readable record of this shape and version. */
export type RelaunchRecordRead = { kind: "record"; record: RelaunchRecord } | { kind: "unreadable" };

export const authRelaunchRecordPath = (root: string, space: string): string => join(root, ".cotal", `auth-relaunch.${spaceKey(space)}.json`);

/** The record for `instanceId`. A missing file, or a record of another instance, is an empty record. */
export function readRelaunchRecord(path: string, instanceId: string): RelaunchRecordRead {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "record", record: { v: 1, instanceId, attempts: [] } };
    return { kind: "unreadable" };
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { kind: "unreadable" }; }
  const row = value as Partial<RelaunchRecord> | null;
  if (!row || typeof row !== "object" || row.v !== 1 || typeof row.instanceId !== "string" || !Array.isArray(row.attempts)
    || (row.cappedAt !== undefined && typeof row.cappedAt !== "string")) return { kind: "unreadable" };
  const attempts: RelaunchAttempt[] = [];
  for (const a of row.attempts as unknown[]) {
    const entry = a as Partial<RelaunchAttempt> | null;
    if (!entry || typeof entry !== "object" || typeof entry.at !== "string" || !Number.isFinite(Date.parse(entry.at))
      || (entry.launchRequestId !== null && typeof entry.launchRequestId !== "string")) return { kind: "unreadable" };
    attempts.push({ launchRequestId: typeof entry.launchRequestId === "string" ? entry.launchRequestId : null, at: entry.at });
  }
  if (row.instanceId !== instanceId) return { kind: "record", record: { v: 1, instanceId, attempts: [] } };
  return { kind: "record", record: { v: 1, instanceId, attempts, ...(row.cappedAt !== undefined ? { cappedAt: row.cappedAt } : {}) } };
}

export function writeRelaunchRecord(path: string, record: RelaunchRecord): void {
  writeSecretFileAtomic(path, `${JSON.stringify(record)}\n`);
}

/** Remove the relaunch record. A completed whole-stack stop calls this with the stack's other records. */
export function removeAuthRelaunchRecord(root: string, space: string): void {
  rmSync(authRelaunchRecordPath(root, space), { force: true });
}
