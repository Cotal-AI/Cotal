import { randomUUID } from "node:crypto";
import {
  EpEnvelopeError,
  SERVICE_CALLER_PAYLOAD_OVERHEAD,
  createRecordEntry,
  isCasLoss,
  lifecycleHeadKey,
  readRecordLeader,
  recordsBucket,
  updateRecordEntry,
} from "@cotal-ai/core";
import { credRowKey, markLedgerRowRevoked, parseLedgerRow } from "./credential-ledger.js";
import { readLifecycleHeadForOperation, registryMaxPayload, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";

export type RootRenewalReason = "renewal-with-life-remaining" | "recovery-after-expiry";
export interface RootRenewalAuditEntry {
  v: 1;
  kind: "root-renewal";
  phase: "intent" | "outcome";
  correlationId: string;
  actingPrincipal: string;
  owner: string;
  actor: string;
  lifecycleUid: string;
  oldCredentialId: string;
  newCredentialId: string;
  reason: RootRenewalReason;
  at: number;
  outcome?: "committed" | "lost";
}

interface Target { owner: string; actor: string; lifecycleUid: string }
export interface RenewalAuditStore {
  read(): Promise<{ value: unknown; revision: number } | undefined>;
  create(value: unknown): Promise<void>;
  update(value: unknown, revision: number): Promise<void>;
  limit(): Promise<number>;
  maxPayload(): number | undefined;
}
const MAX_APPEND_ATTEMPTS = 4;
const keyOf = (t: Target): string => `${lifecycleHeadKey(t.owner, t.actor)}.${t.lifecycleUid}`;

function parseList(value: unknown, key: string): unknown[] {
  if (!Array.isArray(value))
    throw new EpEnvelopeError("failed-precondition", `the root-renewal audit ${key} is not a JSON list; renewal writes nothing`);
  return value;
}

function parseOwnIntent(value: unknown, target: Target): RootRenewalAuditEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const row = value as Partial<RootRenewalAuditEntry>;
  if (row.v !== 1 || row.kind !== "root-renewal" || row.phase !== "intent" || typeof row.correlationId !== "string"
      || row.actingPrincipal !== `${target.owner}.${target.actor}` || row.owner !== target.owner || row.actor !== target.actor
      || row.lifecycleUid !== target.lifecycleUid || typeof row.oldCredentialId !== "string" || typeof row.newCredentialId !== "string"
      || (row.reason !== "renewal-with-life-remaining" && row.reason !== "recovery-after-expiry")
      || typeof row.at !== "number" || !Number.isSafeInteger(row.at) || row.at < 0 || row.outcome !== undefined) return undefined;
  return row as RootRenewalAuditEntry;
}

function fits(store: RenewalAuditStore, value: unknown, streamLimit: number): boolean {
  const brokerLimit = store.maxPayload();
  if (brokerLimit === undefined) return false;
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const stream = streamLimit > 0 ? streamLimit : Number.POSITIVE_INFINITY;
  return bytes <= Math.min(stream, brokerLimit - SERVICE_CALLER_PAYLOAD_OVERHEAD);
}

async function appendStore(store: RenewalAuditStore, target: Target, entry: RootRenewalAuditEntry, reserve?: RootRenewalAuditEntry): Promise<void> {
  const key = keyOf(target), limit = await store.limit();
  for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
    const current = await store.read();
    const next = [...(current === undefined ? [] : parseList(current.value, key)), entry];
    if (!fits(store, reserve === undefined ? next : [...next, reserve], limit))
      throw new EpEnvelopeError("failed-precondition", `the root-renewal audit ${key} would exceed the records store write limit; renewal writes nothing`);
    try {
      if (current === undefined) await store.create(next);
      else await store.update(next, current.revision);
      return;
    } catch (error) {
      if (!(error instanceof EpEnvelopeError && error.code === "conflict") && !isCasLoss(error)) throw error;
    }
  }
  throw new EpEnvelopeError("conflict", `the root-renewal audit ${key} kept moving; renewal writes nothing`);
}

function registryAuditStore(reg: LifecycleRegistry, target: Target): RenewalAuditStore {
  const { jsm, recordsKv, space } = registryStores(reg);
  const key = keyOf(target);
  return {
    read: () => readRecordLeader(jsm, space, key),
    create: async value => { await createRecordEntry(recordsKv, key, value); },
    update: async (value, revision) => { await updateRecordEntry(recordsKv, key, value, revision); },
    limit: async () => (await jsm.streams.info(`KV_${recordsBucket(space)}`)).config.max_msg_size,
    maxPayload: () => registryMaxPayload(reg),
  };
}

export function renewalIntent(target: Target & { oldCredentialId: string; newCredentialId: string; reason: RootRenewalReason; at: number }): RootRenewalAuditEntry {
  return {
    v: 1, kind: "root-renewal", phase: "intent", correlationId: randomUUID(),
    actingPrincipal: `${target.owner}.${target.actor}`, owner: target.owner, actor: target.actor,
    lifecycleUid: target.lifecycleUid, oldCredentialId: target.oldCredentialId,
    newCredentialId: target.newCredentialId, reason: target.reason, at: target.at,
  };
}

export function renewalOutcome(intent: RootRenewalAuditEntry, outcome: "committed" | "lost", at: number): RootRenewalAuditEntry {
  return { ...intent, phase: "outcome", at, outcome };
}

export async function appendRenewalIntent(reg: LifecycleRegistry, target: Target, intent: RootRenewalAuditEntry): Promise<void> {
  await appendStore(registryAuditStore(reg, target), target, intent, renewalOutcome(intent, "committed", intent.at));
}

export async function appendRenewalOutcome(reg: LifecycleRegistry, target: Target, intent: RootRenewalAuditEntry, outcome: "committed" | "lost"): Promise<void> {
  await appendStore(registryAuditStore(reg, target), target, renewalOutcome(intent, outcome, Date.now()));
}

/** Test-only store adapter: production callers use the sealed registry functions above. */
export const appendRenewalAuditForTest = appendStore;

function ownPending(value: unknown, target: Target): RootRenewalAuditEntry[] {
  const list = parseList(value, keyOf(target));
  const outcomes = new Set(list.flatMap((entry): string[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const row = entry as Partial<RootRenewalAuditEntry>;
    return row.v === 1 && row.kind === "root-renewal" && row.phase === "outcome" && row.owner === target.owner
      && row.actor === target.actor && row.lifecycleUid === target.lifecycleUid && typeof row.correlationId === "string"
      && (row.outcome === "committed" || row.outcome === "lost") ? [row.correlationId] : [];
  }));
  return list.flatMap((entry): RootRenewalAuditEntry[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const row = parseOwnIntent(entry, target);
    return row !== undefined && !outcomes.has(row.correlationId) ? [row] : [];
  });
}

/** Reconcile only this implementation's unfinished intents; unrecognised list entries stay untouched. */
export async function reconcileRenewalAudit(reg: LifecycleRegistry, target: Target): Promise<void> {
  const { jsm, space, authKv } = registryStores(reg), key = keyOf(target);
  const current = await readRecordLeader(jsm, space, key);
  if (current === undefined) return;
  for (const intent of ownPending(current.value, target)) {
    const head = await readLifecycleHeadForOperation(reg, target.owner, target.actor);
    const committed = head?.mapping.lifecycleUid === target.lifecycleUid && head.mapping.currentCredentialId === intent.newCredentialId;
    if (!committed) {
      const rowKey = credRowKey(target.lifecycleUid, intent.newCredentialId);
      const entry = await authKv.get(rowKey);
      if (entry?.operation === "PUT" && parseLedgerRow(entry.value, rowKey).state === "active") await markLedgerRowRevoked(authKv, rowKey);
    }
    await appendRenewalOutcome(reg, target, intent, committed ? "committed" : "lost");
  }
}
