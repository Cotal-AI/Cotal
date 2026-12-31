import type { EndpointReply } from "@cotal-ai/core";
import { isDeepStrictEqual } from "node:util";
import { isFrozenRulePresent, type DecisionCut } from "./channel-tag-gates.js";
import { ChannelTagStoreUnavailable, readChannelTagPolicy, tagDecisionEvidence } from "./channel-tag-policy.js";
import { verifiedTagTerminal, type ChannelTagTerminal } from "./channel-tag-terminal.js";
import {
  channelTagInput, channelTagOperation, decodeChannelTagObject, isChannelTagTuple, operationStamp, type ChannelTagTuple,
} from "./channel-tag-input.js";
import {
  isAgentId, isLifecycle, isPersonId, nonempty, registrationKey, rejectStamp, terminalRefusal,
  type AbandonedAppend, type ChannelTagEntryStore, type PersonId, type Registration, type RegistrationHead,
  type RegistrationSnapshot, type Standing,
} from "./channel-tag-store.js";

export type Requester = { readonly kind: "person"; readonly id: PersonId } | { readonly kind: "agent"; readonly lifecycle: string };
type Visibility = "visible" | "no-channel" | "absent" | "unknown";
const seen = (result: Visibility) => result === "visible" || result === "no-channel";
type Scope = { requester: Requester; transportId: string };
type Request = Scope & { raw: Uint8Array };
export type Registered = Scope & { kind: "registered"; attempt: string; key: string; writer: Standing };
export type EntryResult = { kind: "silent" } | { kind: "reply"; reply: EndpointReply } | Registered;

const firstCreators = new WeakMap<Registered, { authority: EntryAuthority; store: ChannelTagEntryStore; row: Registration; predecessor: number; request: Scope }>();

export function firstCreatorProof(original: Registered) {
  const proof = firstCreators.get(original);
  if (!proof?.row.writer || original.attempt !== proof.row.attempt || !isDeepStrictEqual(original.writer, proof.row.writer)
    || original.key !== registrationKey(proof.row.writer, proof.row.operationId)
    || original.transportId !== proof.request.transportId || !isDeepStrictEqual(original.requester, proof.request.requester)) return undefined;
  return proof;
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
  G: ["bad-request", "invalid channel name or tag; nothing stored"], L: ["permission-denied", "write not authorized; nothing stored"],
  C: ["conflict", "policy operation ID bound to different input"], A: ["failed-precondition", "policy change did not commit"],
  K: ["failed-precondition", "write class unsupported for this caller; nothing stored"],
  S: ["conflict", "policy write precondition changed; nothing stored"],
  Q: ["resource-exhausted", "channel tag assignment limit reached; nothing stored"],
  R: ["permission-denied", "a rule you cannot see uses this tag; ask a space owner; nothing stored"],
  Zs: ["failed-precondition", "signed credential does not fit; nothing stored"],
  Zt: ["failed-precondition", "credential transport does not fit; nothing stored"],
} as const;
type Refusal = keyof typeof errors;
const silent = { kind: "silent" } as const;
/** The subsection whose requirement refused the write (SPEC 15.2); transport and lookup refusals name none. */
const clauses: Partial<Record<Refusal, string>> = { D: "15.2", P: "15.2", K: "15.2", S: "15.2", R: "15.2", Q: "15.1", G: "15.1", L: "15.1", Zs: "15.4", Zt: "15.4" };
const refusedDetail = (clause: string) => ({ kind: "ai.cotal.access.refused", clause });
const reply = (id: string, refusal: Refusal): EntryResult => {
  const [code, message] = errors[refusal];
  const clause = clauses[refusal];
  return { kind: "reply", reply: { v: 1, id, ok: false, error: { code, message, outcome: "not-executed",
    ...(clause === undefined ? {} : { details: [refusedDetail(clause)] }) } } };
};

export const isUnavailableReply = (result: EntryResult, id: string): boolean => isDeepStrictEqual(result, reply(id, "U"));

type Admission = { member: PersonId; interval: string };
function admitted(head: RegistrationHead | undefined, requester: Requester): Admission | undefined {
  if (!head) return undefined;
  const member = requester.kind === "person" ? requester.id : head.agents[requester.lifecycle]?.member;
  if (!isPersonId(member)) return undefined;
  const interval = head.members[JSON.stringify(member)];
  return nonempty(interval) ? { member, interval } : undefined;
}

function identify(head: RegistrationHead, requester: Requester): Standing | "D" | "L" | "V" {
  const admission = admitted(head, requester);
  if (!admission) return "D";
  const { member, interval } = admission;
  if (requester.kind === "person") return { kind: "person", id: member, interval };
  const link = head.agents[requester.lifecycle];
  if (link?.id === null) return "L";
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
  select: (snapshot: RegistrationSnapshot) => Refusal | EntryResult,
  onSnapshot?: (snapshot: RegistrationSnapshot) => void,
): Promise<EntryResult> {
  return authority.atHandoff(request.requester, async (safe) => {
    if (safe !== true || phase.phase === "silent-original") return silent;
    const snapshot = await authority.store.read().catch((cause: unknown) => {
      if (cause instanceof ChannelTagStoreUnavailable) return undefined;
      throw cause;
    });
    if (snapshot) onSnapshot?.(snapshot);
    if (phase.phase === "entry") {
      if (!snapshot || !admitted(snapshot.head, request.requester)) return reply(request.transportId, "D");
    } else if (!snapshot || !continuous(snapshot.head, request, phase.writer)) {
      return phase.phase === "observe" ? reply(request.transportId, "D") : silent;
    }
    const selected = select(snapshot);
    return typeof selected === "string" ? reply(request.transportId, selected) : selected;
  });
}

type TerminalHandoff = { observeTerminal(terminal: ChannelTagTerminal): void; failedProjection?: true; silentAtCut?: true };

function projectTargets(authority: EntryAuthority, snapshot: RegistrationSnapshot, request: Scope, incoming: string,
  stored: string, ceiling: string, cut: "entry" | "handoff",
): "F" | "U" | undefined {
  for (const target of incoming === stored ? [incoming] : [incoming, stored]) {
    const result = authority.project(target, ceiling, cut, request.requester, snapshot);
    if (!seen(result)) return result === "absent" ? "F" : "U";
  }
  return undefined;
}

function boundInput(row: Registration, writer: Standing, id: string): ChannelTagTuple | "D" | "U" {
  if (!usableStanding(row.writer) || registrationKey(row.writer, id) !== registrationKey(writer, id)) return "U";
  if (!sameStanding(row.writer, writer)) return "D";
  if (!isChannelTagTuple(row.input) || !nonempty(row.ceiling)) return "U";
  return row.input;
}

function creatorRow(authority: EntryAuthority, original: Registered, snapshot: RegistrationSnapshot): Registration | undefined {
  const proof = firstCreatorProof(original);
  const row = snapshot.head.registrations[original.key];
  if (proof?.authority !== authority || !row || !authority.store.historyProved(snapshot) || snapshot.revision <= proof.predecessor) return undefined;
  const { stop: _stop, decision: _decision, terminal: _terminal, ...binding } = row;
  return isDeepStrictEqual(binding, proof.row) ? row : undefined;
}

function reportTerminal(authority: EntryAuthority, snapshot: RegistrationSnapshot, request: Scope, writer: Standing,
  row: Registration, terminal: ChannelTagTerminal, invocation: "original" | "observe",
): Refusal | EntryResult {
  if (terminal.phase !== "projected") {
    if (invocation === "original" && terminal.phase === "continuity") return silent;
    return terminal.reason;
  }
  const evidence = tagDecisionEvidence(authority.store);
  if (!evidence || !isChannelTagTuple(row.input)) return invocation === "original" ? silent : "U";
  const [, channel, tag] = row.input;
  const cut: DecisionCut = { snapshot, writer, channel, tag, registrationCeiling: row.ceiling,
    key: registrationKey(writer, row.operationId), attempt: row.attempt };
  if (invocation === "original" && !seen(authority.project(channel, row.ceiling, "entry", request.requester, snapshot))) return silent;
  const decision = evidence.decisionVisibility(cut, terminal.ceiling);
  if (!seen(decision)) return invocation === "original" ? silent : decision === "absent" ? "F" : "U";
  const current = authority.project(channel, row.ceiling, "handoff", request.requester, snapshot);
  if (!seen(current)) return invocation === "original" ? silent : current === "absent" ? "F" : "U";
  if (terminal.kind === "unchanged" || terminal.kind === "stored") {
    const scope = evidence.reportScope(cut, terminal.ceiling);
    const work = terminal.kind === "stored" ? terminal.work : undefined;
    const data = { mutation: terminal.kind, ...(scope.registration === true && scope.decision === true && scope.current === true
      ? { enforcement: work?.losses.length || work?.controls.some(control => control.kind === "hold") ? "pending" : "not-required",
        replacement: work?.native.some(path => path.replacement !== null) ? "pending" : "not-required" } : {}) };
    return { kind: "reply", reply: { v: 1, id: request.transportId, ok: true, data } };
  }
  if (terminal.reason === "W") return { kind: "reply", reply: { v: 1, id: request.transportId, ok: false,
    error: { code: "failed-precondition", message: `reissue budget, rate or share check failed; nothing stored; member write budget window ends at ${terminal.windowEnd}`,
      outcome: "not-executed", details: [refusedDetail("15.5")] } } };
  if (terminal.reason !== "B") return terminal.reason;
  const { blocker } = terminal;
  if (!isFrozenRulePresent(readChannelTagPolicy(snapshot.head), blocker)
    || evidence.readRule(blocker, cut, terminal.ceiling) !== true) return "U";
  return { kind: "reply", reply: { v: 1, id: request.transportId, ok: false,
    error: { code: "permission-denied", message: `tag edit blocked by rule ${blocker.id}`, outcome: "not-executed",
      details: [refusedDetail("15.2"), { kind: "ai.cotal.access.tag-edit-rule", ruleId: blocker.id }] } } };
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
    if (input.some((value, index) => value !== stored[index])) {
      return projectTargets(authority, current, request, input[1], stored[1], row.ceiling, "handoff") ?? "C";
    }
    const terminal = verifiedTagTerminal(outcome, current);
    if (terminal && terminal !== "unknown" && terminal.phase === "projected") {
      return reportTerminal(authority, current, request, writer, outcome, terminal, "observe");
    }
    const projection = projectTargets(authority, current, request, input[1], stored[1], row.ceiling, "handoff");
    if (projection) return projection;
    if (terminal === "unknown") return "U";
    if (terminal) return reportTerminal(authority, current, request, writer, outcome, terminal, "observe");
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
      || !authority.store.preparedTerminals && Object.keys(head.registrations).length >= capacity) {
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
    const moved = await store.read();
    if (store.preparedTerminals && moved && moved.revision <= snapshot.revision) {
      authority.relinquish({ key: coordinate, attempt, basis: snapshot.revision });
      return handoff(authority, request, phase, () => "U");
    }
    snapshot = moved;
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
  if (requestInput === "spelling") return entry("G");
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
  cut?: "failed-projection" | "silent" | "unresolved" | "expired" | "prior"
    | TerminalHandoff, observeRefusal?: (refusal: "A" | "F" | "P") => void,
): Promise<EntryResult> {
  const phase = { phase: "original", writer: original.writer } as const;
  if (authority.store.preparedTerminals) {
    const proof = firstCreatorProof(original);
    if (proof?.authority !== authority || proof.store !== authority.store) return silent;
  }
  if (cut === "silent") return handoff(authority, original, { phase: "silent-original" }, () => silent);
  if (cut === "unresolved") return handoff(authority, original, phase, () => "U");
  const pending = typeof cut === "object" ? cut : undefined;
  let observed: ChannelTagTerminal | "unknown" | undefined;
  let observedRow: Registration | undefined;
  if (cut === "failed-projection" || pending?.failedProjection) {
    const snapshot = await authority.store.read().catch((cause: unknown) => {
      if (cause instanceof ChannelTagStoreUnavailable) return undefined;
      throw cause;
    });
    const row = !snapshot ? undefined : pending ? creatorRow(authority, original, snapshot)
      : authority.store.historyProved(snapshot) ? snapshot.head.registrations[original.key] : undefined;
    const terminal = row && snapshot && verifiedTagTerminal(row, snapshot);
    const selected = row?.attempt === original.attempt && (row.stop === "F" && terminal === undefined
      || terminal && terminal !== "unknown" && terminal.phase === "failed-target")
      && typeof boundInput(row, original.writer, row.operationId) !== "string" ? "F" : "U";
    if (selected === "F" && terminal && terminal !== "unknown") pending?.observeTerminal(terminal);
    return handoff(authority, original, phase, current => {
      if (!authority.store.preparedTerminals) return selected;
      const currentRow = creatorRow(authority, original, current);
      if (!row || !currentRow || !isDeepStrictEqual(row, currentRow)) return "U";
      if (selected === "F" && row.stop === "F" && terminal === undefined) observeRefusal?.("F");
      return selected;
    });
  }
  const verifyCreator = cut === "expired" || cut === "prior" || pending !== undefined;
  return handoff(authority, original, phase, (snapshot) => {
    if (pending?.silentAtCut) return silent;
    if (!pending && !authority.store.historyProved(snapshot)) return "U";
    const row = pending ? observedRow : verifyCreator ? creatorRow(authority, original, snapshot) : snapshot.head.registrations[original.key];
    if (!row || row.attempt !== original.attempt) return "U";
    if (!usableStanding(row.writer) || !sameStanding(row.writer, original.writer)) return "U";
    const terminal = pending ? observed : verifiedTagTerminal(row, snapshot);
    if (terminal === "unknown") return pending ? silent : "U";
    if (terminal) {
      return reportTerminal(authority, snapshot, original, original.writer, row, terminal, "original");
    }
    if (pending) return "U";
    const refusal = terminalRefusal(row, snapshot);
    if (row.decision?.phase === "continuity" && (refusal === "A" || refusal === "K")) return silent;
    if (refusal === "A" || refusal === "P") {
      observeRefusal?.(refusal);
      return refusal;
    }
    if (refusal !== undefined || cut === "prior") return "U";
    const stamp = operationStamp(row.operationId)!;
    const time = rejectStamp(snapshot.head, stamp);
    if (time === "I" || time === "V") return "U";
    if (time === "T") return cut === "expired" && stamp >= snapshot.head.floor ? "U" : "T";
    return cut === "expired" ? "U" : silent;
  }, pending && ((snapshot) => {
    observedRow = creatorRow(authority, original, snapshot);
    if (!observedRow) return;
    observed = verifiedTagTerminal(observedRow, snapshot);
    if (observed && observed !== "unknown") pending.observeTerminal(observed);
  }));
}
