import { assertIdToken } from "@cotal-ai/core";
import { closedFields, parseTagWriter } from "./tag-store-records.js";

export const DISCOVERY_RECEIPT_PREFIX = "discovery.receipt";

export function discoveryReceiptKey(birth: string, operation: number): string {
  if (!uint(operation) || operation === 0) throw new Error("a discovery receipt needs a positive operation sequence number");
  return `${DISCOVERY_RECEIPT_PREFIX}.${assertIdToken(birth, "space birth")}.${operation}`;
}

export type DiscoveryState = "on" | "off" | "unknown";
type KnownDecision = {
  state: Exclude<DiscoveryState, "unknown">;
  revision: number;
  effectiveChangeId?: string | null;
};

type StoredReceipt = { kind: "native"; row: unknown } | {
  kind: "legacy";
  row: unknown;
  /** Supplied only when the source has proved the partition's birth and commit order. */
  provenBirth?: string;
};

type Snapshot = {
  birth: string;
  receipts: Iterable<StoredReceipt> | AsyncIterable<StoredReceipt>;
};

const FIELDS = ["v", "birth", "revision", "state", "changed", "effectiveChangeId", "actor", "tenure", "requestId", "inputDigest", "at"];
const LEGACY_OPTIONAL = ["birth", "effectiveChangeId", "inputDigest"];

function token(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function uint(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readReceipt(receipt: StoredReceipt, birth: string): KnownDecision | undefined {
  const { row } = receipt;
  if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error("invalid discovery receipt");
  const fields = FIELDS.filter(key => receipt.kind === "native" || !LEGACY_OPTIONAL.includes(key) || Object.hasOwn(row, key));
  if (!closedFields(row, ...fields) || row.v !== 1) throw new Error("invalid discovery receipt fields");
  if (receipt.kind === "legacy" && (!token(receipt.provenBirth) || ("birth" in row && row.birth !== receipt.provenBirth)))
    throw new Error("unproved legacy discovery receipt birth");
  const rowBirth = receipt.kind === "legacy" ? receipt.provenBirth : row.birth;
  if (!token(rowBirth)) throw new Error("missing discovery receipt birth");
  if (rowBirth !== birth) return undefined;

  const { state, revision, effectiveChangeId, changed, requestId } = row;
  if ((state !== "on" && state !== "off") || !uint(revision) || typeof changed !== "boolean"
    || !token(requestId) || !token(row.tenure) || !uint(row.at) || parseTagWriter(row.actor).kind !== "person"
    || ("inputDigest" in row && !token(row.inputDigest)) || (revision === 0 && changed))
    throw new Error("invalid discovery receipt value");
  if (!("effectiveChangeId" in row)) return { state, revision };
  if (revision === 0 ? effectiveChangeId !== null : !token(effectiveChangeId) || (changed && effectiveChangeId !== requestId))
    throw new Error("invalid discovery effective change id");
  return { state, revision, effectiveChangeId: effectiveChangeId as string | null };
}

/** The source must cover the whole store and all configured legacy ledgers. Throw if that read
 * cannot be proved, including if iteration fails after some receipts have been read. */
export async function readDiscoveryDecision(read: () => Promise<Snapshot>): Promise<KnownDecision | { state: "unknown" }> {
  try {
    const { birth, receipts } = await read();
    if (!token(birth)) return { state: "unknown" };
    let latest: KnownDecision = { state: "on", revision: 0, effectiveChangeId: null };
    const revisions = new Map<number, KnownDecision>();
    for await (const receipt of receipts) {
      if (receipt.kind !== "native" && receipt.kind !== "legacy") return { state: "unknown" };
      const current = readReceipt(receipt, birth);
      if (!current) continue;
      const before = revisions.get(current.revision);
      if (before && (before.state !== current.state || (before.effectiveChangeId !== undefined
        && current.effectiveChangeId !== undefined && before.effectiveChangeId !== current.effectiveChangeId)))
        return { state: "unknown" };
      const entry = current.effectiveChangeId === undefined && before ? before : current;
      revisions.set(entry.revision, entry);
      if (entry.revision >= latest.revision) latest = entry;
    }
    return latest;
  } catch {
    return { state: "unknown" };
  }
}
