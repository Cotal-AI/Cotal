import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isTagAttemptId } from "./tag-store-broker.js";
import { positiveInteger, type TagAssignment, type TagAuditEntry } from "./tag-store-records.js";
import { prepareTagWrite, proposeTagMutation, type TagMutationInput } from "./tag-store-proposal.js";
import type { JoinPlacement, JoinPoint } from "./channel-tag-join-proof.js";

export type JoinInput = Readonly<{
  operationId: string; interval: string; ceiling: string; expires: number; revision: string;
  mutation: Omit<TagMutationInput, "fixtureTimeMs" | "operationRef">;
}>;
export type JoinBinding = JoinInput & { account: string; space: "join_fixture"; interface: "fixture"; epoch: number };
export type MarkerCoordinate = Readonly<{ seq: number; id: string }>;

type AssignmentResult = { assignment: TagAssignment | null; removed: TagAssignment[] };
type Outcome = { revision: string } & (
  | ({ kind: "stored" | "unchanged" } & AssignmentResult)
  | { kind: "refused"; reason: "stale" | "size" | "tag-owner-quota" | "tag-store-sequence-exhausted" }
  | { kind: "abort" }
);
export type Terminal = {
  kind: "terminal"; ref: string; marker: MarkerCoordinate; at: number; outcome: Outcome;
  assignments: TagAssignment[] | null; audit: TagAuditEntry[]; charge: 0 | 1;
  work: { kind: "save" | "cleanup"; ref: string } | null;
};
export type Marker = { kind: "prepared" | "fence"; ref: string; at: number; epoch: number; terminalId: string; digest: string; alternative: "size" | null };
export type RecordEvent = { kind: "genesis"; revision: string; floor: 0 }
  | { kind: "registration"; binding: JoinBinding; at: number; reserve: number }
  | Marker | Terminal | { kind: "cleanup"; ref: string; epoch: number };

export type Registration = {
  binding: JoinBinding; at: number; slots: number;
  prepared?: Marker & { point: JoinPoint };
  fence?: Marker & { point: JoinPoint };
  terminal?: Terminal;
  cleaned?: true;
};
export type JoinState = {
  revision: string; assignments: TagAssignment[]; auditSeq: number; lastTime: number;
  registrations: Map<string, Registration>; keys: Set<string>;
};

export const reserveSlots = 4;
export const validRevision = (value: string) => typeof value === "string" && /^(?:0|[1-9][0-9]{0,31})(?![\s\S])/.test(value);
export const digest = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
export const encode = (event: RecordEvent) => Buffer.from(JSON.stringify(event));
function bounded(value: string) { return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 128; }
export function joinKey(input: JoinInput) { return JSON.stringify([input.mutation.writer, input.operationId]); }

export function bindInput(input: JoinInput, account: string, epoch: number, at: number, ref: string): JoinBinding {
  if (!bounded(input.operationId) || !bounded(input.interval) || !bounded(input.ceiling) || !validRevision(input.revision)
    || !positiveInteger(input.expires) || !positiveInteger(epoch) || input.expires <= at)
    throw new Error("join-input: invalid operation binding or lifetime");
  const { op, object, owner, writer, tag, retiredWriter } = prepareTagWrite({ ...input.mutation, fixtureTimeMs: at, operationRef: ref });
  return { operationId: input.operationId, interval: input.interval, ceiling: input.ceiling, expires: input.expires, revision: input.revision,
    mutation: { op, object, owner, writer, tag, ...(retiredWriter === undefined ? {} : { retiredWriter }) } as JoinInput["mutation"],
    account, space: "join_fixture", interface: "fixture", epoch };
}

export function genesisState(placement: JoinPlacement): JoinState {
  return { revision: placement.revision, assignments: [], auditSeq: 0, lastTime: 0, registrations: new Map(), keys: new Set() };
}

export function makeTerminal(state: JoinState, row: Registration, ref: string, marker: MarkerCoordinate,
  at: number, kind: Marker["kind"], alternative: Marker["alternative"]): Terminal {
  const revision = state.revision;
  const empty = { kind: "terminal" as const, ref, marker, at, assignments: null, audit: [], charge: 0 as const, work: null };
  if (kind === "fence") return { ...empty, outcome: { kind: "abort", revision }, work: { kind: "cleanup", ref } };
  if (row.binding.revision !== revision) return { ...empty, outcome: { kind: "refused", revision, reason: "stale" } };
  if (alternative === "size") return { ...empty, outcome: { kind: "refused", revision, reason: "size" } };
  const prepared = prepareTagWrite({ ...row.binding.mutation, fixtureTimeMs: at, operationRef: ref });
  const result = proposeTagMutation(state.assignments, state.auditSeq, prepared);
  if (result.status === "refused") return { ...empty, outcome: { kind: "refused", revision, reason: result.reason } };
  const { assignment, removed } = result;
  if (result.status === "unchanged") return { ...empty, outcome: { kind: "unchanged", revision, assignment, removed } };
  const next = String(BigInt(revision) + 1n);
  if (!validRevision(next)) return { ...empty, outcome: { kind: "refused", revision, reason: "tag-store-sequence-exhausted" } };
  return { ...empty, outcome: { kind: "stored", revision: next, assignment, removed }, assignments: result.assignments,
    audit: result.change.entries, charge: 1, work: { kind: "save", ref } };
}

function requireHistory(result: unknown): asserts result {
  if (!result) throw new Error("join-history: unproved typed successor");
}

function applyMarker(state: JoinState, event: Marker, point: JoinPoint, row: Registration): void {
  const normal = event.kind === "prepared";
  requireHistory(!row.terminal && row.slots > 0 && positiveInteger(event.at) && event.at >= state.lastTime && event.at < row.binding.expires
    && isTagAttemptId(event.terminalId) && event.terminalId !== point.id && (normal
      ? !row.prepared && !row.fence && event.epoch === row.binding.epoch && (event.alternative === null || event.alternative === "size")
      : !row.fence && positiveInteger(event.epoch) && event.epoch > row.binding.epoch && event.alternative === null));
  const marker = { seq: point.seq, id: point.id };
  const terminal = makeTerminal(state, row, event.ref, marker, event.at, event.kind, event.alternative);
  requireHistory(digest(encode(terminal)) === event.digest);
  const stored = { ...event, point };
  if (normal) row.prepared = stored;
  else row.fence = stored;
  state.lastTime = event.at;
  row.slots--;
}

function applyTerminal(state: JoinState, event: Terminal, point: JoinPoint, previous: JoinPoint | null, row: Registration): void {
  const attempt = row.fence ?? row.prepared;
  requireHistory(!row.terminal && row.slots > 0 && attempt && previous && attempt.point.seq === previous.seq
    && attempt.point.id === previous.id && attempt.terminalId === point.id && event.at === attempt.at);
  const expected = makeTerminal(state, row, event.ref, { seq: previous.seq, id: previous.id }, attempt.at, attempt.kind, attempt.alternative);
  requireHistory(isDeepStrictEqual(expected, event) && digest(encode(event)) === attempt.digest);
  row.terminal = event;
  row.slots = event.outcome.kind === "abort" ? 1 : 0;
  if (event.assignments !== null) {
    state.assignments = event.assignments;
    state.revision = event.outcome.revision;
    state.auditSeq += event.audit.length;
  }
}

export function applyJoinEvent(state: JoinState, event: RecordEvent, point: JoinPoint, previous: JoinPoint | null, placement: JoinPlacement): void {
  if (event.kind === "genesis") {
    requireHistory(previous === null && point.id === placement.genesis && event.revision === placement.revision && event.floor === 0);
    requireHistory(isDeepStrictEqual(event, { kind: "genesis", revision: placement.revision, floor: 0 }));
    return;
  }
  requireHistory(previous !== null);
  if (event.kind === "registration") {
    const binding = bindInput(event.binding, placement.account, event.binding.epoch, event.at, point.id);
    requireHistory(positiveInteger(event.at) && event.at >= state.lastTime && isDeepStrictEqual(event, { kind: "registration", binding, at: event.at, reserve: reserveSlots }));
    const key = joinKey(binding);
    requireHistory(!state.keys.has(key) && state.registrations.size < placement.registrations);
    state.keys.add(key);
    state.registrations.set(point.id, { binding, at: event.at, slots: reserveSlots });
    state.lastTime = event.at;
    return;
  }
  const row = state.registrations.get(event.ref);
  requireHistory(row);
  if (event.kind === "prepared" || event.kind === "fence") {
    requireHistory(isDeepStrictEqual(event, { kind: event.kind, ref: event.ref, at: event.at, epoch: event.epoch, terminalId: event.terminalId,
      digest: event.digest, alternative: event.alternative }));
    applyMarker(state, event, point, row);
  } else if (event.kind === "terminal") applyTerminal(state, event, point, previous, row);
  else {
    requireHistory(event.kind === "cleanup" && row.terminal?.outcome.kind === "abort" && !row.cleaned && row.fence
      && row.slots === 1 && event.epoch === row.fence.epoch && isDeepStrictEqual(event, { kind: "cleanup", ref: event.ref, epoch: event.epoch }));
    row.cleaned = true;
    row.slots = 0;
  }
}
