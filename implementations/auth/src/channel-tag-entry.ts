import type { EndpointReply } from "@cotal-ai/core";
import {
  channelTagInput, channelTagOperation, decodeChannelTagObject, isChannelTagTuple, operationStamp, type ChannelTagTuple,
} from "./channel-tag-input.js";
import {
  isAgentId, isLifecycle, isPersonId, nonempty, registrationKey, rejectStamp, terminalRefusal,
  type AbandonedAppend, type ChannelTagEntryStore, type PersonId, type Registration, type RegistrationHead,
  type RegistrationSnapshot, type Standing,
} from "./channel-tag-store.js";

export type Requester = { readonly kind: "person"; readonly id: PersonId } | { readonly kind: "agent"; readonly lifecycle: string };
type Visibility = "visible" | "absent" | "unknown";
type Scope = { requester: Requester; transportId: string };
type Request = Scope & { raw: Uint8Array };
export type Registered = Scope & { kind: "registered"; attempt: string; key: string; writer: Standing };
export type EntryResult = { kind: "silent" } | { kind: "reply"; reply: EndpointReply } | Registered;

const firstCreators = new WeakMap<Registered, { authority: EntryAuthority; store: ChannelTagEntryStore; row: Registration; predecessor: number; request: Scope }>();

export function firstCreatorProof(original: Registered) {
  return firstCreators.get(original);
}

/** All evidence providers belong to the trusted, account-bound composition. The raw request only
 * supplies the application input. In particular, atHandoff owns the route and the final cut. */
export interface EntryAuthority {
  store: ChannelTagEntryStore;
  owner: string;
  registrationCeiling(writer: Standing, snapshot: RegistrationSnapshot): string;
  project(channel: string, ceiling: string, cut: "entry" | "handoff", requester: Requester, snapshot: RegistrationSnapshot): Visibility;
  relinquish(attempt: AbandonedAppend): void;
  atHandoff(requester: Requester, release: (safe: boolean) => Promise<EntryResult>): Promise<EntryResult>;
}

const errors = {
  D: ["permission-denied", "operation result not available"], F: ["not-found", "policy target not found"],
  U: ["unavailable", "operation result not available"], I: ["bad-request", "invalid policy operation ID"],
  V: ["unavailable", "policy operation service unavailable"], T: ["expired", "policy operation ID expired"],
  M: ["bad-request", "invalid channel tag request"], P: ["permission-denied", "write not authorized; nothing stored"],
  C: ["conflict", "policy operation ID bound to different input"], A: ["failed-precondition", "policy change did not commit"],
  K: ["failed-precondition", "write class unsupported for this caller; nothing stored"],
} as const;
type Refusal = keyof typeof errors;
const silent = { kind: "silent" } as const;
const reply = (id: string, refusal: Refusal): EntryResult => {
  const [code, message] = errors[refusal];
  return { kind: "reply", reply: { v: 1, id, ok: false, error: { code, message, outcome: "not-executed" } } };
};

type Admission = { member: PersonId; interval: string };
function admitted(head: RegistrationHead | undefined, requester: Requester): Admission | undefined {
  if (!head) return undefined;
  const member = requester.kind === "person" ? requester.id : head.agents[requester.lifecycle]?.member;
  if (!isPersonId(member)) return undefined;
  const interval = head.members[JSON.stringify(member)];
  return nonempty(interval) ? { member, interval } : undefined;
}

function identify(head: RegistrationHead, requester: Requester): Standing | "D" | "P" | "V" {
  const admission = admitted(head, requester);
  if (!admission) return "D";
  const { member, interval } = admission;
  if (requester.kind === "person") return { kind: "person", id: member, interval };
  const link = head.agents[requester.lifecycle];
  if (link?.id === null) return "P";
  if (!isAgentId(link?.id) || !nonempty(link?.link) || !isLifecycle(requester.lifecycle)) return "V";
  return { kind: "agent", id: link.id, lifecycle: requester.lifecycle, link: link.link, member, interval };
}

function usableStanding(writer: Standing | null): writer is Standing {
  if (!writer || !nonempty(writer.interval)) return false;
  if (writer.kind === "person") return isPersonId(writer.id);
  return writer.kind === "agent" && isAgentId(writer.id) && isPersonId(writer.member) && isLifecycle(writer.lifecycle) && nonempty(writer.link);
}

function sameStanding(left: Standing, right: Standing): boolean {
  if (left.kind !== right.kind || left.interval !== right.interval || JSON.stringify(left.id) !== JSON.stringify(right.id)) return false;
  return left.kind === "person" || (right.kind === "agent" && left.lifecycle === right.lifecycle && left.link === right.link
    && JSON.stringify(left.member) === JSON.stringify(right.member));
}

function continuous(head: RegistrationHead | undefined, request: Scope, writer: Standing): boolean {
  if (!head) return false;
  const current = identify(head, request.requester);
  return typeof current !== "string" && sameStanding(current, writer);
}

type Handoff = { phase: "entry" } | { phase: "observe" | "original"; writer: Standing }
  | { phase: "silent-original" };
async function handoff(authority: EntryAuthority, request: Scope, phase: Handoff,
  select: (snapshot: RegistrationSnapshot) => Refusal | typeof silent,
): Promise<EntryResult> {
  return authority.atHandoff(request.requester, async (safe) => {
    if (safe !== true || phase.phase === "silent-original") return silent;
    const snapshot = await authority.store.read();
    if (phase.phase === "entry") {
      if (!snapshot || !admitted(snapshot.head, request.requester)) return reply(request.transportId, "D");
    } else if (!snapshot || !continuous(snapshot.head, request, phase.writer)) {
      return phase.phase === "observe" ? reply(request.transportId, "D") : silent;
    }
    const selected = select(snapshot);
    return typeof selected === "string" ? reply(request.transportId, selected) : selected;
  });
}

function projectTargets(authority: EntryAuthority, snapshot: RegistrationSnapshot, request: Scope, incoming: string,
  stored: string, ceiling: string, cut: "entry" | "handoff",
): "F" | "U" | undefined {
  for (const target of incoming === stored ? [incoming] : [incoming, stored]) {
    const result = authority.project(target, ceiling, cut, request.requester, snapshot);
    if (result !== "visible") return result === "absent" ? "F" : "U";
  }
  return undefined;
}

function boundInput(row: Registration, writer: Standing, id: string): ChannelTagTuple | "D" | "U" {
  if (!usableStanding(row.writer) || registrationKey(row.writer, id) !== registrationKey(writer, id)) return "U";
  if (!sameStanding(row.writer, writer)) return "D";
  if (!isChannelTagTuple(row.input) || !nonempty(row.ceiling)) return "U";
  return row.input;
}

function observe(authority: EntryAuthority, snapshot: RegistrationSnapshot, request: Scope, writer: Standing,
  coordinate: string, row: Registration, input: ChannelTagTuple,
): Promise<EntryResult> {
  const phase = { phase: "observe", writer } as const;
  const stored = boundInput(row, writer, row.operationId);
  if (typeof stored === "string") return handoff(authority, request, phase, () => stored);
  const failed = projectTargets(authority, snapshot, request, input[1], stored[1], row.ceiling, "entry");
  if (failed) return handoff(authority, request, phase, () => failed);
  return handoff(authority, request, phase, (current) => {
    if (!authority.store.historyProved(current)) return "U";
    const outcome = current.head.registrations[coordinate];
    if (!outcome || outcome.attempt !== row.attempt || outcome.ceiling !== row.ceiling) return "U";
    const currentInput = boundInput(outcome, writer, row.operationId);
    if (typeof currentInput === "string" || currentInput.some((value, index) => value !== stored[index])) return "U";
    const projection = projectTargets(authority, current, request, input[1], stored[1], row.ceiling, "handoff");
    if (projection) return projection;
    if (input.some((value, index) => value !== stored[index])) return "C";
    const refusal = terminalRefusal(outcome, current);
    return refusal === undefined || refusal === "unknown" ? "U" : refusal;
  });
}

async function create(authority: EntryAuthority, request: Scope, writer: Standing, id: string, stamp: number,
  coordinate: string, input: ChannelTagTuple, initial: RegistrationSnapshot,
): Promise<EntryResult> {
  const phase = { phase: "original", writer } as const;
  let snapshot: RegistrationSnapshot | undefined = initial;
  for (;;) {
    if (!snapshot || !continuous(snapshot.head, request, writer)) return silent;
    const { head } = snapshot;
    const refused = !authority.store.historyProved(snapshot) ? "V" : rejectStamp(head, stamp);
    if (refused) return handoff(authority, request, phase, () => refused);
    const existing = head.registrations[coordinate];
    if (existing) return observe(authority, snapshot, request, writer, coordinate, existing, input);
    const capacity = head.capacity;
    if (typeof capacity !== "number" || !Number.isSafeInteger(capacity) || capacity < 0
      || Object.keys(head.registrations).length >= capacity) {
      return handoff(authority, request, phase, () => "V");
    }
    const ceiling = authority.registrationCeiling(writer, snapshot);
    if (!nonempty(ceiling) || !nonempty(authority.owner)) throw new Error("Registration authority or ceiling is unproved");
    const attempt = globalThis.crypto.randomUUID();
    const row: Registration = { v: 1, operationId: id, writer, input, ceiling, selectedAt: head.now!, attempt, owner: authority.owner, fence: head.fence };
    const store = authority.store;
    const requester = structuredClone(request.requester);
    const result = await store.append(snapshot, { ...head, registrations: { ...head.registrations, [coordinate]: row } });
    if (result === "landed") {
      const original: Registered = { kind: "registered", attempt, key: coordinate, writer, requester: request.requester, transportId: request.transportId };
      firstCreators.set(original, { authority, store, row: structuredClone(row), predecessor: snapshot.revision,
        request: { requester, transportId: request.transportId } });
      return original;
    }
    if (result === "unavailable") return handoff(authority, request, phase, () => "V");
    if (result === "unknown") {
      authority.relinquish({ key: coordinate, attempt, basis: snapshot.revision });
      return handoff(authority, request, phase, () => "U");
    }
    snapshot = await authority.store.read();
  }
}

/** Draft ingress. Verified first registration returns a private coordinate, never a wire success. */
export async function enterChannelTagWrite(authority: EntryAuthority, request: Request): Promise<EntryResult> {
  const entry = (failure: Refusal) => handoff(authority, request, { phase: "entry" }, () => failure);
  const snapshot = await authority.store.read();
  if (!snapshot) return entry("D");
  const writer = identify(snapshot.head, request.requester);
  if (typeof writer === "string") return entry(writer);
  const members = decodeChannelTagObject(request.raw);
  if (!members) return entry("M");
  const operation = channelTagOperation(members);
  if (!operation) return entry("I");
  const { id, stamp } = operation;
  const refused = !authority.store.historyProved(snapshot) ? "V" : rejectStamp(snapshot.head, stamp);
  if (refused) return entry(refused);
  const requestInput = channelTagInput(members);
  if (!requestInput) return entry("M");
  const coordinate = registrationKey(writer, id);
  const row = snapshot.head.registrations[coordinate];
  const { input, form } = requestInput;
  if (row) return observe(authority, snapshot, request, writer, coordinate, row, input);
  if (form === "observe") return handoff(authority, request, { phase: "observe", writer }, () => "D");
  return create(authority, request, writer, id, stamp, coordinate, input, snapshot);
}

/** The trusted failed-projection cut follows a proved fresh target refusal with mutation dispatch
 * excluded. Select F only from durable proof at this cut; the handoff verifies delivery separately. */
export async function continueOriginalChannelTagEntry(authority: EntryAuthority, original: Registered,
  cut?: "failed-projection" | "silent" | "unresolved" | "expired" | "prior",
): Promise<EntryResult> {
  const phase = { phase: "original", writer: original.writer } as const;
  if (cut === "silent") return handoff(authority, original, { phase: "silent-original" }, () => silent);
  if (cut === "unresolved") return handoff(authority, original, phase, () => "U");
  if (cut === "failed-projection") {
    const snapshot = await authority.store.read();
    const row = snapshot && authority.store.historyProved(snapshot) ? snapshot.head.registrations[original.key] : undefined;
    const selected = row?.attempt === original.attempt && row.stop === "F"
      && typeof boundInput(row, original.writer, row.operationId) !== "string" ? "F" : "U";
    return handoff(authority, original, phase, () => selected);
  }
  const creator = cut === "expired" || cut === "prior" ? firstCreatorProof(original) : undefined;
  const originalInput = creator?.row.input;
  const originalCeiling = creator?.row.ceiling;
  return handoff(authority, original, phase, (snapshot) => {
    if (!authority.store.historyProved(snapshot)) return "U";
    const row = snapshot.head.registrations[original.key];
    if (!row || row.attempt !== original.attempt) return "U";
    if (!usableStanding(row.writer) || !sameStanding(row.writer, original.writer)) return "U";
    if ((cut === "expired" || cut === "prior") && (!originalInput || !isChannelTagTuple(row.input)
      || row.ceiling !== originalCeiling || row.input.some((value, index) => value !== originalInput[index]))) return "U";
    const refusal = terminalRefusal(row, snapshot);
    if (row.decision?.phase === "continuity" && (refusal === "A" || refusal === "K")) return silent;
    if (refusal === "A" || refusal === "P") return refusal;
    if (refusal !== undefined || cut === "prior") return "U";
    const stamp = operationStamp(row.operationId)!;
    const time = rejectStamp(snapshot.head, stamp);
    if (time === "I" || time === "V") return "U";
    if (time === "T") return cut === "expired" && stamp >= snapshot.head.floor ? "U" : "T";
    return cut === "expired" ? "U" : silent;
  });
}
