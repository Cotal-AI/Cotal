import { JetStreamApiError, type JetStreamManager } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import { isCasLoss, isDerivedOwner, isWellFormedUnicode, parseAgentUid, assertLifecycleToken } from "@cotal-ai/core";
import { operationStamp, type ChannelTagTuple } from "./channel-tag-input.js";
import type { TagActor } from "./channel-tag-match.js";
import { verifiedTagTerminal, type ChannelTagTerminal } from "./channel-tag-terminal.js";
import { policyFieldsReadable, type PolicyHeadState } from "./channel-tag-policy-head.js";

export type PersonId = string;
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
  stop?: "A" | "F" | "K" | "P";
  decision?: { phase: "continuity" | "before-target"; at: number; predecessor: number };
  terminal?: ChannelTagTerminal;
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
  auditSeq?: number;
  audit?: RegistrationAudit;
  /** Space owners, keyed like `members`. Nothing reads it: `members` and its readers are unchanged. */
  owners?: Record<string, true>;
  cut?: PolicyHeadState;
}

export type RegistrationAudit = Readonly<{ created: string; last: number; digest: string }>;

export interface RegistrationSnapshot { head: RegistrationHead; revision: number; indexProved: boolean }
export type ChannelTagAppendResult = "landed" | "moved" | "unavailable" | "unknown";
export interface ChannelTagEntryStore {
  /** Attests non-rollback history for the snapshot used by the live-time/admission CAS. */
  historyProved(snapshot: RegistrationSnapshot): boolean;
  read(): Promise<RegistrationSnapshot | undefined>;
  append(snapshot: RegistrationSnapshot, head: RegistrationHead): Promise<ChannelTagAppendResult>;
  readonly preparedTerminals?: true;
  /** Whether the terminal stored in this snapshot is the one this store prepared for the attempt, proved from the retained log. */
  ownsTerminal?(snapshot: RegistrationSnapshot, attempt: string): boolean;
  epochProved?(): boolean;
  recover?(abandoned: Recovery): Promise<"reconciled" | "owed">;
}

export const channelTagHeadKey = "entry.v1";
const decoder = new TextDecoder("utf-8", { fatal: true });
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0 && isWellFormedUnicode(value);

export function isPersonId(value: unknown): value is PersonId {
  return typeof value === "string" && isDerivedOwner(value);
}

export function isAgentId(value: unknown): value is string {
  try { parseAgentUid(value); return true; }
  catch { return false; }
}

/** The actor a stored assignment names. The tag store spells an agent `id`; a row that spells it any other way is unreadable. */
export function recordedTagActor(value: unknown): TagActor | undefined {
  if (!object(value) || Object.keys(value).length !== 2) return undefined;
  if (value.kind === "person") return isPersonId(value.id) ? { kind: "person", id: value.id } : undefined;
  const id = value.kind === "agent" ? value.id : undefined;
  return isAgentId(id) ? { kind: "agent", id } : undefined;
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
    || !object(raw.members) || !object(raw.agents) || !policyFieldsReadable(raw)
    || raw.audit !== undefined && !registrationAudit(raw.audit)) return undefined;
  return raw as unknown as RegistrationHead;
}

export function registrationAudit(value: unknown): value is RegistrationAudit {
  return object(value) && Object.keys(value).length === 3 && auditCreated(value.created)
    && integer(value.last) && typeof value.digest === "string" && /^[a-f0-9]{64}$/.test(value.digest);
}

/** Read the broker's UTC creation text without reducing its nanosecond fraction through `Date`. */
export function auditCreated(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/.test(value)) return false;
  const [date, time] = value.split("T"), [year, month, day] = date?.split("-").map(Number) ?? [],
    [hour, minute, seconds] = time?.slice(0, 8).split(":").map(Number) ?? [];
  if (year === undefined || year < 1 || month === undefined || month < 1 || month > 12 || day === undefined || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0), days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maximum = days[month - 1];
  return maximum !== undefined && day <= maximum && hour !== undefined && hour < 24
    && minute !== undefined && minute < 60 && seconds !== undefined && seconds < 60;
}

export function decodeRegistrationHead(bytes: Uint8Array, space: string, revision: number): RegistrationSnapshot | undefined {
  const head = readHead(JSON.parse(decoder.decode(bytes)), space);
  return head && { head, revision, indexProved: provedIndex(head) };
}

/** Open a provisioned, dedicated KV head. The trusted composition must attest the head's history
 * and order every time/admission transition against this same CAS; a process clock cannot do so. */
export function openChannelTagEntryStore(options: {
  manager: JetStreamManager; bucket: string; space: string; created: string;
  historyProved: (snapshot: RegistrationSnapshot) => boolean;
  kv: Pick<KV, "update">;
}): ChannelTagEntryStore {
  const stream = `KV_${options.bucket}`;
  const subject = `$KV.${options.bucket}.${channelTagHeadKey}`;
  return {
    async read() {
      let info, message, value: unknown;
      try {
        info = await options.manager.streams.info(stream);
      } catch { return undefined; }
      if (info.created !== options.created || info.config.storage !== "file" || info.config.max_age !== 0) return undefined;
      try {
        message = await options.manager.streams.getMessage(stream, { last_by_subj: subject });
        if (message && message.subject === subject && !message.header?.get("KV-Operation") && !message.header?.get("Nats-Marker-Reason")) {
          value = JSON.parse(decoder.decode(message.data));
        }
      } catch { return undefined; }
      const head = readHead(value, options.space);
      if (!head || !message || !integer(message.seq) || !message.seq) return undefined;
      return { head, revision: message.seq, indexProved: provedIndex(head) };
    },
    async append(snapshot, head) {
      const { kv } = options;
      return channelTagAppendResult(() => kv.update(channelTagHeadKey, JSON.stringify(head), snapshot.revision), snapshot.revision);
    },
    historyProved: (snapshot) => snapshot.indexProved && options.historyProved(snapshot),
  } satisfies ChannelTagEntryStore;
}

export async function channelTagAppendResult(publish: () => Promise<number>, predecessor: number): Promise<ChannelTagAppendResult> {
  try {
    const revision = await publish();
    return integer(revision) && revision > predecessor ? "landed" : "unknown";
  } catch (error) {
    if (isCasLoss(error) || (error instanceof JetStreamApiError && error.code === 10070)) return "moved";
    // These limits refuse the publish; a timeout says nothing about whether it appended.
    if (error instanceof JetStreamApiError && [10002, 10054].includes(error.code)) return "unavailable";
    return "unknown";
  }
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
  let predecessor = 0;
  for (;;) {
    const snapshot = await store.read();
    if (!snapshot || !store.historyProved(snapshot)) throw new Error("Registration history is unproved");
    if (store.preparedTerminals && snapshot.revision <= predecessor) throw new Error("Registration horizon successor is unproved");
    predecessor = snapshot.revision;
    const { head } = snapshot;
    const oldFloor = liveFloor(head);
    if (oldFloor === undefined || head.now === null) throw new Error("Registration clock is unproved");
    const floor = Math.max(oldFloor, head.now - horizon + 1);
    if (store.preparedTerminals && horizon === head.horizon && floor === head.floor) return;
    const result = await store.append(snapshot, { ...head, horizon, floor });
    if (result === "landed") return;
    if (result !== "moved") throw new Error(`Registration horizon update: ${result}`);
  }
}

export type AbandonedAppend = { key: string; attempt: string; basis: number };
export type Recovery = AbandonedAppend | { owner: string };

export function terminalRefusal(row: Registration, snapshot: RegistrationSnapshot): "A" | "F" | "P" | "K" | "unknown" | undefined {
  if (row.decision === undefined && (row.stop === "A" || row.stop === "F" || row.stop === undefined)) return row.stop;
  const proof = row.decision;
  if (!proof || !integer(proof.at) || proof.at < row.selectedAt || !integer(snapshot.head.lastTime)
    || proof.at > snapshot.head.lastTime || !integer(proof.predecessor)
    || !proof.predecessor || proof.predecessor >= snapshot.revision) return "unknown";
  if (proof.phase === "continuity" && (row.stop === "A" || row.stop === "K")) return row.stop;
  if (proof.phase === "before-target" && row.stop === "P") return row.stop;
  return "unknown";
}

export function recoveryRows(head: RegistrationHead, abandoned: Recovery): [string, Registration][] {
  return Object.entries(head.registrations).filter(([key, row]) => "attempt" in abandoned
    ? key === abandoned.key && row.attempt === abandoned.attempt : row.owner === abandoned.owner);
}

/** Call from the trusted recovery owner on relinquishment or proved owner loss. It can scan for
 * an owner independently of a request or its acknowledgment. A live different creator is untouched. */
export async function recoverChannelTagEntries(store: ChannelTagEntryStore,
  abandoned: Recovery,
): Promise<"reconciled" | "owed"> {
  if (store.recover) return store.recover(abandoned);
  for (;;) {
    const snapshot = await store.read();
    if (!snapshot || !store.historyProved(snapshot)) return "owed";
    const { head, revision } = snapshot;
    const floor = liveFloor(head);
    // An unresolved append at its original CAS basis can still arrive, even on an empty head.
    const fenceAppend = "basis" in abandoned && abandoned.basis === revision;
    const own = recoveryRows(head, abandoned);
    if (!fenceAppend && !own.length) return "reconciled";
    if (own.some(([, row]) => verifiedTagTerminal(row, snapshot) === "unknown" || terminalRefusal(row, snapshot) === "unknown")) return "owed";
    const stillLive = own.filter(([, row]) => row.stop === undefined && row.terminal === undefined
      && floor !== undefined && operationStamp(row.operationId)! >= floor);
    if (!fenceAppend && floor === undefined && own.some(([, row]) => row.stop === undefined && row.terminal === undefined)) return "owed";
    if (!fenceAppend && !stillLive.length) return "reconciled";
    if (!Number.isSafeInteger(head.fence + 1)) return "owed";
    const registrations = { ...head.registrations };
    for (const [key, row] of stillLive) registrations[key] = { ...row, stop: "A" };
    const result = await store.append(snapshot, { ...head, fence: head.fence + 1, registrations });
    if (result === "unknown" || result === "unavailable") return "owed";
    if (result === "landed") return floor === undefined ? "owed" : "reconciled";
  }
}
