import { randomUUID } from "node:crypto";
import {
  EpEnvelopeError,
  SERVICE_CALLER_PAYLOAD_OVERHEAD,
  createRecordEntry,
  isCasLoss,
  readRecordLeader,
  recordStatusKey,
  RECORD_KINDS,
  recordsBucket,
  updateRecordEntry,
  writeRefusal,
} from "@cotal-ai/core";
import { readLifecycleHeadForOperation, registryMaxPayload, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { completeRootRenewalCleanup, closeRootRenewalCandidate } from "./root-rotation.js";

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
  headRevision: number;
  at: number;
  outcome?: "committed" | "lost" | "superseded-unknown";
}

interface Target { owner: string; actor: string; lifecycleUid: string }
interface RenewalAuditStore {
  read(): Promise<{ value: unknown; revision: number } | undefined>;
  create(value: unknown): Promise<void>;
  update(value: unknown, revision: number): Promise<void>;
  limit(): Promise<number>;
  maxPayload(): number | undefined;
}
const MAX_APPEND_ATTEMPTS = 4;
export const rootRenewalAuditKey = (t: Target): string => recordStatusKey(RECORD_KINDS.lifecycle, [t.owner, t.actor, t.lifecycleUid]);

export function parseRenewalAuditList(value: unknown, key: string): unknown[] {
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
      || (row.reason !== "renewal-with-life-remaining" && row.reason !== "recovery-after-expiry") || typeof row.headRevision !== "number"
      || !Number.isSafeInteger(row.headRevision) || row.headRevision <= 0
      || typeof row.at !== "number" || !Number.isSafeInteger(row.at) || row.at < 0 || row.outcome !== undefined) return undefined;
  return row as RootRenewalAuditEntry;
}

function parseOwnOutcome(value: unknown, target: Target): RootRenewalAuditEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const row = value as Partial<RootRenewalAuditEntry>;
  if (row.v !== 1 || row.kind !== "root-renewal" || row.phase !== "outcome" || typeof row.correlationId !== "string"
      || row.actingPrincipal !== `${target.owner}.${target.actor}` || row.owner !== target.owner || row.actor !== target.actor
      || row.lifecycleUid !== target.lifecycleUid || typeof row.oldCredentialId !== "string" || typeof row.newCredentialId !== "string"
      || (row.reason !== "renewal-with-life-remaining" && row.reason !== "recovery-after-expiry") || typeof row.headRevision !== "number"
      || !Number.isSafeInteger(row.headRevision) || row.headRevision <= 0
      || typeof row.at !== "number" || !Number.isSafeInteger(row.at) || row.at < 0
      || (row.outcome !== "committed" && row.outcome !== "lost" && row.outcome !== "superseded-unknown")) return undefined;
  return row as RootRenewalAuditEntry;
}

type IntentIdentity = Pick<RootRenewalAuditEntry, "correlationId" | "actingPrincipal" | "owner" | "actor" | "lifecycleUid" | "oldCredentialId" | "newCredentialId" | "reason" | "headRevision">;

function sameIntent(a: IntentIdentity, b: IntentIdentity): boolean {
  return a.correlationId === b.correlationId && a.actingPrincipal === b.actingPrincipal
    && a.owner === b.owner && a.actor === b.actor && a.lifecycleUid === b.lifecycleUid
    && a.oldCredentialId === b.oldCredentialId && a.newCredentialId === b.newCredentialId
    && a.reason === b.reason && a.headRevision === b.headRevision;
}

function sameAuditEntry(a: unknown, b: RootRenewalAuditEntry): boolean {
  if (b.phase === "intent") return JSON.stringify(a) === JSON.stringify(b);
  if (typeof a !== "object" || a === null) return false;
  const row = a as Partial<RootRenewalAuditEntry>;
  if (row.phase !== "outcome" || row.outcome !== b.outcome || typeof row.correlationId !== "string"
      || typeof row.actingPrincipal !== "string" || typeof row.owner !== "string" || typeof row.actor !== "string"
      || typeof row.lifecycleUid !== "string" || typeof row.oldCredentialId !== "string" || typeof row.newCredentialId !== "string"
      || (row.reason !== "renewal-with-life-remaining" && row.reason !== "recovery-after-expiry") || typeof row.headRevision !== "number") return false;
  return sameIntent(row as IntentIdentity, b);
}

function fits(store: RenewalAuditStore, value: unknown, streamLimit: number): boolean {
  const brokerLimit = store.maxPayload();
  if (brokerLimit === undefined) return false;
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const stream = streamLimit > 0 ? streamLimit : Number.POSITIVE_INFINITY;
  return bytes <= Math.min(stream, brokerLimit - SERVICE_CALLER_PAYLOAD_OVERHEAD);
}

async function appendStore(store: RenewalAuditStore, target: Target, entry: RootRenewalAuditEntry, reserve?: RootRenewalAuditEntry): Promise<void> {
  const key = rootRenewalAuditKey(target);
  let limit: number;
  try { limit = await store.limit(); }
  catch (error) { throw new EpEnvelopeError("unavailable", `the root-renewal audit write limit for ${key} could not be read; renewal writes nothing: ${(error as Error)?.message ?? String(error)}`); }
  for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
    let current: Awaited<ReturnType<RenewalAuditStore["read"]>>;
    try { current = await store.read(); }
    catch (error) { throw new EpEnvelopeError("unavailable", `the root-renewal audit ${key} could not be read; renewal writes nothing: ${(error as Error)?.message ?? String(error)}`); }
    const list = current === undefined ? [] : parseRenewalAuditList(current.value, key);
    if (list.some(existing => sameAuditEntry(existing, entry))) return;
    const next = [...list, entry];
    if (!fits(store, reserve === undefined ? next : [...next, reserve], limit))
      throw new EpEnvelopeError("failed-precondition", `the root-renewal audit ${key} would exceed the records store write limit; renewal writes nothing`);
    try {
      if (current === undefined) await store.create(next);
      else await store.update(next, current.revision);
      return;
    } catch (error) {
      if (!(error instanceof EpEnvelopeError && error.code === "conflict") && !isCasLoss(error))
        throw writeRefusal(error, key, `the root-renewal audit write to ${key} is ambiguous; renewal writes nothing`);
    }
  }
  throw new EpEnvelopeError("conflict", `the root-renewal audit ${key} kept moving; renewal writes nothing`);
}

function registryAuditStore(reg: LifecycleRegistry, target: Target): RenewalAuditStore {
  const { jsm, recordsKv, space } = registryStores(reg);
  const key = rootRenewalAuditKey(target);
  return {
    read: () => readRecordLeader(jsm, space, key),
    create: async value => { await createRecordEntry(recordsKv, key, value); },
    update: async (value, revision) => { await updateRecordEntry(recordsKv, key, value, revision); },
    limit: async () => (await jsm.streams.info(`KV_${recordsBucket(space)}`)).config.max_msg_size,
    maxPayload: () => registryMaxPayload(reg),
  };
}

export function renewalIntent(target: Target & { oldCredentialId: string; newCredentialId: string; reason: RootRenewalReason; headRevision: number; at: number }): RootRenewalAuditEntry {
  return {
    v: 1, kind: "root-renewal", phase: "intent", correlationId: randomUUID(),
    actingPrincipal: `${target.owner}.${target.actor}`, owner: target.owner, actor: target.actor,
    lifecycleUid: target.lifecycleUid, oldCredentialId: target.oldCredentialId,
    newCredentialId: target.newCredentialId, reason: target.reason, headRevision: target.headRevision, at: target.at,
  };
}

export function renewalOutcome(intent: RootRenewalAuditEntry, outcome: "committed" | "lost" | "superseded-unknown", at: number): RootRenewalAuditEntry {
  return { ...intent, phase: "outcome", at, outcome };
}

export async function appendRenewalIntent(reg: LifecycleRegistry, target: Target, intent: RootRenewalAuditEntry): Promise<void> {
  await appendStore(registryAuditStore(reg, target), target, intent, renewalOutcome(intent, "superseded-unknown", intent.at));
}

/** Refuse deterministic audit size and parse failures before renewal stages a candidate. */
export async function preflightRenewalAudit(reg: LifecycleRegistry, target: Target & {
  oldCredentialId: string; reason: RootRenewalReason; at: number;
}): Promise<void> {
  const store = registryAuditStore(reg, target), key = rootRenewalAuditKey(target);
  let limit: number;
  try { limit = await store.limit(); }
  catch (error) { throw new EpEnvelopeError("unavailable", `the root-renewal audit write limit for ${key} could not be read; renewal writes nothing: ${(error as Error)?.message ?? String(error)}`); }
  let current: Awaited<ReturnType<RenewalAuditStore["read"]>>;
  try { current = await store.read(); }
  catch (error) { throw new EpEnvelopeError("unavailable", `the root-renewal audit ${key} could not be read; renewal writes nothing: ${(error as Error)?.message ?? String(error)}`); }
  const list = current === undefined ? [] : parseRenewalAuditList(current.value, key);
  const intent: RootRenewalAuditEntry = {
    v: 1, kind: "root-renewal", phase: "intent", correlationId: "00000000-0000-4000-8000-000000000000",
    actingPrincipal: `${target.owner}.${target.actor}`, owner: target.owner, actor: target.actor,
    lifecycleUid: target.lifecycleUid, oldCredentialId: target.oldCredentialId,
    newCredentialId: "0".repeat(32), reason: target.reason, headRevision: Number.MAX_SAFE_INTEGER, at: target.at,
  };
  if (!fits(store, [...list, intent, renewalOutcome(intent, "superseded-unknown", intent.at)], limit))
    throw new EpEnvelopeError("failed-precondition", `the root-renewal audit ${key} would exceed the records store write limit; renewal writes nothing`);
}

export async function appendRenewalOutcome(reg: LifecycleRegistry, target: Target, intent: RootRenewalAuditEntry, outcome: "committed" | "lost" | "superseded-unknown"): Promise<void> {
  await appendStore(registryAuditStore(reg, target), target, renewalOutcome(intent, outcome, Date.now()));
}

export function pendingRenewalIntents(value: unknown, target: Target): RootRenewalAuditEntry[] {
  const list = parseRenewalAuditList(value, rootRenewalAuditKey(target));
  const outcomes = list.flatMap((entry): RootRenewalAuditEntry[] => {
    const row = parseOwnOutcome(entry, target);
    return row === undefined ? [] : [row];
  });
  return list.flatMap((entry): RootRenewalAuditEntry[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const row = parseOwnIntent(entry, target);
    return row !== undefined && !outcomes.some(outcome => sameIntent(row, outcome)) ? [row] : [];
  });
}

/** Reconcile only this implementation's unfinished intents; unrecognised list entries stay untouched. */
export async function reconcileRenewalAudit(reg: LifecycleRegistry, target: Target): Promise<"clear" | "undecided"> {
  const { jsm, space } = registryStores(reg), key = rootRenewalAuditKey(target);
  const current = await readRecordLeader(jsm, space, key);
  if (current === undefined) return "clear";
  const list = parseRenewalAuditList(current.value, key), pending = pendingRenewalIntents(list, target);
  let undecided = false;
  for (const intent of pending) {
    const refreshed = await readRecordLeader(jsm, space, key);
    if (refreshed === undefined || pendingRenewalIntents(refreshed.value, target).every(current => !sameIntent(current, intent))) continue;
    const head = await readLifecycleHeadForOperation(reg, target.owner, target.actor);
    if (head?.mapping.lifecycleUid === target.lifecycleUid && head.mapping.currentCredentialId === intent.newCredentialId) {
      await completeRootRenewalCleanup(reg, target.lifecycleUid, intent.newCredentialId);
      await appendRenewalOutcome(reg, target, intent, "committed");
      continue;
    }
    if (head?.revision === intent.headRevision && head.mapping.currentCredentialId === intent.oldCredentialId) { undecided = true; continue; }
    if (head === undefined || head.revision <= intent.headRevision) { undecided = true; continue; }
    await closeRootRenewalCandidate(reg, target.lifecycleUid, intent.newCredentialId);
    const laterNamesCandidate = list.some((entry) => typeof entry === "object" && entry !== null
      && (entry as Partial<RootRenewalAuditEntry>).phase === "intent"
      && (entry as Partial<RootRenewalAuditEntry>).oldCredentialId === intent.newCredentialId);
    await appendRenewalOutcome(reg, target, intent, laterNamesCandidate ? "committed" : "superseded-unknown");
  }
  return undecided ? "undecided" : "clear";
}

export async function readRenewalAudit(reg: LifecycleRegistry, target: Target): Promise<{ list: unknown[]; pending: RootRenewalAuditEntry[] } | undefined> {
  const { jsm, space } = registryStores(reg), key = rootRenewalAuditKey(target);
  let current: Awaited<ReturnType<typeof readRecordLeader>>;
  try { current = await readRecordLeader(jsm, space, key); }
  catch (error) {
    if (error instanceof EpEnvelopeError && error.code === "failed-precondition") throw error;
    throw new EpEnvelopeError("unavailable", `the root-renewal audit ${key} could not be read; no root is released: ${(error as Error)?.message ?? String(error)}`);
  }
  if (current === undefined) return undefined;
  const list = parseRenewalAuditList(current.value, key);
  return { list, pending: pendingRenewalIntents(list, target) };
}
