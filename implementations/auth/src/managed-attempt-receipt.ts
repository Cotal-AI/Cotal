import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contractDigest, mkSecretDir, writeSecretFileCreateOnly } from "@cotal-ai/core";

/** What one attested write bound itself to: the space, the spawn subject, the uid, the token digest, the manager instance and lifecycle, and a digest of the final grant. */
export interface AttemptReceipt {
  v: 1;
  space: string;
  served: string;
  lifecycleUid: string;
  tokenHash: string;
  instanceId: string;
  managerLifecycleUid: string;
  finalDigest: string;
}

const receiptFile = (dir: string, space: string, served: string): string =>
  join(dir, "parent-evidence", `attempt.${contractDigest([space, served]).slice(7)}.json`);

export function attemptReceipt(parts: Omit<AttemptReceipt, "v" | "finalDigest"> & { final: unknown }): AttemptReceipt {
  const { final, ...bound } = parts;
  return { v: 1, ...bound, finalDigest: contractDigest(final) };
}

/** Create-only: a second receipt for one spawn subject is never written over the first. */
export function recordAttemptReceipt(dir: string, receipt: AttemptReceipt): void {
  mkSecretDir(join(dir, "parent-evidence"));
  writeSecretFileCreateOnly(receiptFile(dir, receipt.space, receipt.served), JSON.stringify(receipt));
}

/** The receipt written for this spawn subject, or undefined when none exists or it cannot be read: an unreadable receipt proves nothing. */
export function readAttemptReceipt(dir: string, space: string, served: string): AttemptReceipt | undefined {
  try {
    const value = JSON.parse(readFileSync(receiptFile(dir, space, served), "utf8")) as AttemptReceipt | null;
    return value !== null && typeof value === "object" ? value : undefined;
  } catch { return undefined; }
}

export const sameReceipt = (a: AttemptReceipt, b: AttemptReceipt): boolean => contractDigest(a) === contractDigest(b);
