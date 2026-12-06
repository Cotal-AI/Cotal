import { JetStreamApiError, type JetStreamManager } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import { isCasLoss, isWellFormedUnicode, parseAgentUid, assertLifecycleToken } from "@cotal-ai/core";
import { operationStamp, type ChannelTagTuple } from "./channel-tag-input.js";

export type PersonId = readonly [issuer: string, sub: string];
export type Standing =
  | { kind: "person"; id: PersonId; interval: string }
  | { kind: "agent"; id: string; lifecycle: string; link: string; member: PersonId; interval: string };

export interface Registration {
  v: 1;
  operationId: string;
  writer: Standing | null;
  input: ChannelTagTuple | null;
  ceiling: string;
  selectedAt: number;
  attempt: string;
  owner: string;
  fence: number;
  stop?: "A" | "F";
}

export interface RegistrationHead {
  v: 1;
  space: string;
  now: number | null;
  lastTime: number;
  horizon: number;
  floor: number;
  capacity: number | null;
  members: Record<string, string | null>;
  agents: Record<string, { id: string | null; link: string | null; member: PersonId } | null>;
  registrations: Record<string, Registration>;
  fence: number;
}

export interface RegistrationSnapshot { head: RegistrationHead; revision: number; indexProved: boolean }
export interface ChannelTagEntryStore {
  /** Attests non-rollback history for the snapshot used by the live-time/admission CAS. */
  historyProved(snapshot: RegistrationSnapshot): boolean;
  read(): Promise<RegistrationSnapshot | undefined>;
  append(snapshot: RegistrationSnapshot, head: RegistrationHead): Promise<"landed" | "moved" | "unavailable" | "unknown">;
}

const key = "entry.v1";
const decoder = new TextDecoder("utf-8", { fatal: true });
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0 && isWellFormedUnicode(value);

export function isPersonId(value: unknown): value is PersonId {
  return Array.isArray(value) && value.length === 2
    && value.every((part) => nonempty(part) && Buffer.byteLength(part) <= 1024);
}

export function isAgentId(value: unknown): value is string {
  try { parseAgentUid(value); return true; }
  catch { return false; }
}

export function isLifecycle(value: unknown): value is string {
  if (typeof value !== "string" || /[^a-z0-9]/.test(value)) return false;
  try { assertLifecycleToken(value); return true; }
  catch { return false; }
}

export function registrationKey(writer: Pick<Standing, "kind" | "id">, id: string): string {
  return JSON.stringify([writer.kind, writer.id, id]);
}

function indexEntry(key: string, row: unknown): boolean {
  if (!object(row) || row.v !== 1 || !integer(row.selectedAt) || !integer(row.fence) || !nonempty(row.attempt) || !nonempty(row.owner)) return false;
  let coordinate: unknown;
  try { coordinate = JSON.parse(key); } catch { return false; }
  if (!Array.isArray(coordinate) || coordinate.length !== 3 || JSON.stringify(coordinate) !== key) return false;
  const [kind, stableId, id] = coordinate;
  const stamp = operationStamp(id);
  return id === row.operationId && stamp !== undefined && stamp <= row.selectedAt
    && (kind === "person" ? isPersonId(stableId) : kind === "agent" && isAgentId(stableId));
}

function provedIndex(head: RegistrationHead): boolean {
  if (!object(head.registrations)) return false;
  const attempts = new Set<string>();
  for (const [key, row] of Object.entries(head.registrations)) {
    if (!indexEntry(key, row) || row.fence > head.fence || attempts.has(row.attempt)) return false;
    attempts.add(row.attempt);
  }
  return true;
}

function readHead(raw: unknown, space: string): RegistrationHead | undefined {
  if (!object(raw) || raw.v !== 1 || raw.space !== space || !integer(raw.fence)
    || !object(raw.members) || !object(raw.agents)) return undefined;
  return raw as unknown as RegistrationHead;
}

/** Open a provisioned, dedicated KV head. The trusted composition must attest the head's history
 * and order every time/admission transition against this same CAS; a process clock cannot do so. */
export function openChannelTagEntryStore(options: {
  manager: JetStreamManager; kv: Pick<KV, "update">; bucket: string; space: string; created: string;
  historyProved: (snapshot: RegistrationSnapshot) => boolean;
}): ChannelTagEntryStore {
  const stream = `KV_${options.bucket}`;
  const subject = `$KV.${options.bucket}.${key}`;
  return {
    async read() {
      try {
        const info = await options.manager.streams.info(stream);
        if (info.created !== options.created || info.config.storage !== "file" || info.config.max_age !== 0) return undefined;
        const message = await options.manager.streams.getMessage(stream, { last_by_subj: subject });
        if (!message || message.subject !== subject || message.header?.get("KV-Operation")) return undefined;
        const head = readHead(JSON.parse(decoder.decode(message.data)), options.space);
        if (!head) return undefined;
        return { head, revision: message.seq, indexProved: provedIndex(head) };
      } catch { return undefined; }
    },
    async append(snapshot, head) {
      try {
        const revision = await options.kv.update(key, JSON.stringify(head), snapshot.revision);
        return integer(revision) && revision > snapshot.revision ? "landed" : "unknown";
      } catch (error) {
        if (isCasLoss(error)) return "moved";
        // These broker limits reject this publish. A timeout or generic storage failure says nothing about its append.
        if (error instanceof JetStreamApiError && [10002, 10054].includes(error.code)) return "unavailable";
        return "unknown";
      }
    },
    historyProved: (snapshot) => snapshot.indexProved && options.historyProved(snapshot),
  } satisfies ChannelTagEntryStore;
}

export function liveFloor(head: RegistrationHead): number | undefined {
  const { now, lastTime, horizon, floor } = head;
  if (!integer(now) || !integer(lastTime) || now < lastTime || !integer(horizon) || !horizon || !integer(floor) || floor > now
    || Object.values(head.registrations).some((row) => row.selectedAt > now)) return undefined;
  return Math.max(floor, 0, now - horizon + 1);
}

export function rejectStamp(head: RegistrationHead, stamp: number): "V" | "I" | "T" | undefined {
  const floor = liveFloor(head);
  if (floor === undefined || head.now === null) return "V";
  if (stamp > head.now) return "I";
  if (stamp < floor) return "T";
  return undefined;
}

export async function changeRegistrationHorizon(store: ChannelTagEntryStore, horizon: number): Promise<void> {
  if (!integer(horizon) || !horizon) throw new TypeError("Registration horizon must be a positive integer in milliseconds");
  for (;;) {
    const snapshot = await store.read();
    if (!snapshot || !store.historyProved(snapshot)) throw new Error("Registration history is unproved");
    const { head } = snapshot;
    const oldFloor = liveFloor(head);
    if (oldFloor === undefined || head.now === null) throw new Error("Registration clock is unproved");
    const result = await store.append(snapshot, { ...head, horizon, floor: Math.max(oldFloor, head.now - horizon + 1) });
    if (result === "landed") return;
    if (result !== "moved") throw new Error(`Registration horizon update: ${result}`);
  }
}

export type AbandonedAppend = { key: string; attempt: string; basis: number };
type Recovery = AbandonedAppend | { owner: string };

function recoveryRows(head: RegistrationHead, abandoned: Recovery): [string, Registration][] {
  return Object.entries(head.registrations).filter(([key, row]) => "attempt" in abandoned
    ? key === abandoned.key && row.attempt === abandoned.attempt : row.owner === abandoned.owner);
}

/** Call from the trusted recovery owner on relinquishment or proved owner loss. It can scan for
 * an owner independently of a request or its acknowledgment. A live different creator is untouched. */
export async function recoverChannelTagEntries(store: ChannelTagEntryStore,
  abandoned: Recovery,
): Promise<"reconciled" | "owed"> {
  for (;;) {
    const snapshot = await store.read();
    if (!snapshot || !store.historyProved(snapshot)) return "owed";
    const { head, revision } = snapshot;
    const floor = liveFloor(head);
    // An unresolved append at its original CAS basis can still arrive, even on an empty head.
    const fenceAppend = "basis" in abandoned && abandoned.basis === revision;
    const own = recoveryRows(head, abandoned);
    if (!fenceAppend && !own.length) return "reconciled";
    if (own.some(([, row]) => row.stop !== undefined && row.stop !== "A" && row.stop !== "F")) return "owed";
    const stillLive = own.filter(([, row]) => row.stop === undefined && floor !== undefined && operationStamp(row.operationId)! >= floor);
    if (!fenceAppend && floor === undefined) return "owed";
    if (!fenceAppend && !stillLive.length) return "reconciled";
    if (!Number.isSafeInteger(head.fence + 1)) return "owed";
    const registrations = { ...head.registrations };
    for (const [key, row] of stillLive) registrations[key] = { ...row, stop: "A" };
    const result = await store.append(snapshot, { ...head, fence: head.fence + 1, registrations });
    if (result === "unknown" || result === "unavailable") return "owed";
    if (result === "landed") return floor === undefined ? "owed" : "reconciled";
  }
}
