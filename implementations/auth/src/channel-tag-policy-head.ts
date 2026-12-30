import { isDeepStrictEqual } from "node:util";
import { EpEnvelopeError, isDerivedOwner, isWellFormedUnicode, parseAgentUid } from "@cotal-ai/core";
import type { AccessRule } from "./access-evaluator.js";
import { parseRule } from "./access-records.js";
import { assertLiteralReadTarget, type PersonReadForbid } from "./access-rule-record.js";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { parsePolicyLifecycleRun, type PolicyLifecycleRun } from "./policy-lifecycle-run.js";
import {
  encodePolicyChangeDocument, openRecord, parsePolicyChangeDocument,
  policyDocumentName, readPolicyChangeDocument, readPolicyPlanDocument,
  type EndChangeDocument, type EndKey, type PolicyChangeDocument, type PolicyChangeKind, type PolicyDocumentBytes, type PolicyDocumentLocator,
  type PolicyEntity, type PolicyObligation, type PolicyPlanDocument,
} from "./policy-change-document.js";
import type { ActiveRoots, ObligationOwners } from "./policy-root-reading.js";

export const POLICY_HEAD_CAPS = { rules: 8, personReadForbids: 8, receipts: 8, reservations: 8, intents: 8, cuts: 64, owners: 16 } as const;
export const KEPT_FINISHED_ENDS = 8;
export const MAX_REVISION_DIGITS = 20;
// An abandoned attempt must not block a membership end indefinitely.
const MAX_ATTEMPT_MS = 3_600_000;

type CutAudit = { v: 1; seq: number; op: "write"; writer: PolicyEntity; at: number; before: null; after: AccessRule };
type CutRule = { rule: AccessRule; audit: CutAudit };
type PersonForbidEntry = {
  rule: PersonReadForbid;
  audit: { v: 1; seq: number; op: "write"; writer: "local operator"; at: number; before: null; after: PersonReadForbid };
  removal?: { v: 1; seq: number; op: "remove"; writer: "local operator"; at: number; before: PersonReadForbid; after: null };
};
type CutReceipt = {
  v: 1; caller: PolicyEntity; requestId: string; inputDigest: string; target: string; ruleId: string; revision: string;
  changed: boolean; affected: number; at: number;
};
type Attempt = {
  v: 1; changeId: string; attempt: string; receiptKey: string; base: string; deadline: number;
};
type Reservation = Attempt & ({ kind: "cut" } | { kind: "start" } | { kind: "end-membership"; person: string; interval: string });
type IntentChange = { kind: "cut"; rule: AccessRule };
type Intent = (Extract<Reservation, { kind: "cut" }> & { change: IntentChange }
  | Extract<Reservation, { kind: "end-membership" | "start" }>) & { plan: PolicyDocumentLocator };
export type PolicyChangeEntry = {
  kind: PolicyChangeKind; revision: string; document: PolicyDocumentLocator; open: boolean; person?: string; later?: true;
};
export type PolicyHeadState = {
  forbidWrite?: true; start?: { changeId: string; done?: true };
  rules: Record<string, CutRule>;
  personReadForbids?: Record<string, PersonForbidEntry>;
  receipts: Record<string, CutReceipt>;
  reservations: Record<string, Reservation>;
  intents: Record<string, Intent>;
  changes: Record<string, PolicyChangeEntry>;
};

/** `full` stores nothing and removes nobody's access. */
export type Built =
  | { status: "next"; head: RegistrationHead; documents: Readonly<Record<string, Uint8Array>> }
  | { status: "restart" | "replay" | "no-commit" | "unchanged" | "replan" | "full" }
  | { status: "unreadable"; changeId: string }
  | { status: "attempted" | "started" | "open-key"; changeId: string }
  | { status: "member" | "old-access" };

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ID32 = /^[0-9a-f]{32}$/;
const START_INTERVAL = /^[0-9a-f]{32}\.[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const fail = (what: string): never => { throw new Error(`policy-head: ${what}`); };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!object(value)) return fail("expected an object");
  const keys = Object.keys(value);
  if (!required.every(key => keys.includes(key)) || !keys.every(key => required.includes(key) || optional.includes(key))) return fail(`expected ${required.join(", ")}`);
  return value;
}

const text = (value: unknown, pattern: RegExp, what: string): string => typeof value === "string" && pattern.test(value) ? value : fail(`${what} is malformed`);
const positive = (value: unknown, what: string): number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fail(`${what} is malformed`);
const count = (value: unknown, what: string): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail(`${what} is malformed`);
const flag = (value: unknown, what: string): boolean => typeof value === "boolean" ? value : fail(`${what} is malformed`);
const revision = (value: unknown): string => typeof value === "string" && value.length <= MAX_REVISION_DIGITS && isTagPolicyRevision(value) ? value : fail("revision must be canonical decimal at most 20 digits");
const below = (left: string, right: string): boolean => BigInt(left) < BigInt(right);

function entity(value: unknown): PolicyEntity {
  const row = exact(value, ["kind", "id"]);
  if (row.kind === "person") return { kind: "person", id: typeof row.id === "string" && isDerivedOwner(row.id) ? row.id : fail("person is malformed") };
  if (row.kind !== "agent") return fail("entity is malformed");
  try { return { kind: "agent", id: parseAgentUid(row.id) }; }
  catch (cause) { throw new Error("policy-head: agent is malformed", { cause }); }
}

const sameEntity = (left: PolicyEntity, right: PolicyEntity): boolean => left.kind === right.kind && left.id === right.id;
const sameEntities = (left: readonly PolicyEntity[], right: readonly PolicyEntity[]): boolean => left.length === right.length && left.every(item => right.some(other => sameEntity(item, other)));

function locator(value: unknown): PolicyDocumentLocator {
  const row = exact(value, ["token", "sha256"]);
  return { token: text(row.token, ID32, "token"), sha256: text(row.sha256, DIGEST, "sha256") };
}

function table<T>(value: unknown, maximum: number, parse: (key: string, row: unknown) => T, counted: (row: T) => boolean = () => true): Record<string, T> {
  if (!object(value)) return fail("expected a table");
  const parsed = Object.fromEntries(Object.entries(value).map(([key, row]) => [key, parse(key, row)]));
  if (Object.values(parsed).filter(counted).length > maximum) return fail(`a table holds at most ${maximum} counted records`);
  return parsed;
}

function targetOf(rule: AccessRule): string {
  return rule.who.kind === "agent" && "id" in rule.who && typeof rule.who.id === "string" ? rule.who.id : fail("a cut names one agent");
}

function cutRule(value: unknown): AccessRule {
  const rule = parseRule(value);
  if (!isDeepStrictEqual(rule, value) || rule.effect !== "may-not") return fail("a rule is not a closed forbid");
  targetOf(rule);
  return rule;
}

function parseAudit(value: unknown): CutAudit {
  const row = exact(value, ["v", "seq", "op", "writer", "at", "before", "after"]);
  if (row.v !== 1 || row.op !== "write" || row.before !== null) return fail("audit is malformed");
  return { v: 1, seq: positive(row.seq, "seq"), op: "write", writer: entity(row.writer), at: positive(row.at, "at"), before: null, after: cutRule(row.after) };
}

function parseRuleEntry(value: unknown): CutRule {
  const row = exact(value, ["rule", "audit"]), rule = cutRule(row.rule), audit = parseAudit(row.audit);
  return isDeepStrictEqual(rule, audit.after) ? { rule, audit } : fail("audit names another rule");
}

function personReadForbid(value: unknown): PersonReadForbid {
  const row = exact(value, ["v", "id", "who", "action", "which", "effect", "createdAt"]);
  const who = exact(row.who, ["kind", "id"]), which = exact(row.which, ["kind", "id"]);
  if (row.v !== 1 || row.action !== "read" || row.effect !== "may-not" || who.kind !== "person" || which.kind !== "channel"
    || typeof who.id !== "string" || typeof which.id !== "string") return fail("a local forbid names one person and channel");
  assertLiteralReadTarget(who.id, which.id);
  const id = text(row.id, ID32, "id");
  if (id.length !== 32) return fail("id is malformed");
  const parsed: PersonReadForbid = { v: 1, id, who: { kind: "person", id: who.id }, action: "read",
    which: { kind: "channel", id: which.id }, effect: "may-not", createdAt: positive(row.createdAt, "createdAt") };
  return isDeepStrictEqual(parsed, value) ? parsed : fail("a local forbid is not a closed record");
}

function parsePersonForbidEntry(value: unknown): PersonForbidEntry {
  const row = exact(value, ["rule", "audit"], ["removal"]), rule = personReadForbid(row.rule);
  const audit = exact(row.audit, ["v", "seq", "op", "writer", "at", "before", "after"]);
  if (audit.v !== 1 || audit.op !== "write" || audit.writer !== "local operator" || audit.before !== null
    || !isDeepStrictEqual(rule, audit.after) || audit.at !== rule.createdAt) return fail("audit does not match the local forbid");
  const seq = positive(audit.seq, "seq");
  const entry: PersonForbidEntry = { rule, audit: { v: 1, seq, op: "write", writer: audit.writer, at: rule.createdAt, before: null, after: rule } };
  if (Object.hasOwn(row, "removal")) {
    const removal = exact(row.removal, ["v", "seq", "op", "writer", "at", "before", "after"]);
    const removedSeq = positive(removal.seq, "seq");
    if (removal.v !== 1 || removal.op !== "remove" || removal.writer !== "local operator" || removal.after !== null
      || removedSeq <= seq || !isDeepStrictEqual(rule, removal.before)) return fail("removal audit does not match the local forbid");
    entry.removal = { v: 1, seq: removedSeq, op: "remove", writer: removal.writer, at: positive(removal.at, "at"), before: rule, after: null };
  }
  return entry;
}

function parseReceipt(value: unknown): CutReceipt {
  const row = exact(value, ["v", "caller", "requestId", "inputDigest", "target", "ruleId", "revision", "changed", "affected", "at"]);
  if (row.v !== 1) return fail("receipt version is malformed");
  let target: string;
  try { target = parseAgentUid(row.target); } catch (cause) { throw new Error("policy-head: target is malformed", { cause }); }
  return { v: 1, caller: entity(row.caller), requestId: text(row.requestId, REQUEST_ID, "requestId"), inputDigest: text(row.inputDigest, DIGEST, "inputDigest"),
    target, ruleId: text(row.ruleId, ID32, "ruleId"), revision: revision(row.revision), changed: flag(row.changed, "changed"),
    affected: count(row.affected, "affected"), at: positive(row.at, "at") };
}

function receiptName(value: PolicyEntity, requestId: string): string {
  return `cutreq.${value.kind}.${value.id}.${text(requestId, REQUEST_ID, "requestId")}`;
}

export const receiptKey = (caller: PolicyEntity, requestId: string): string => receiptName(entity(caller), requestId);
export const reservationKey = (changeId: string): string => `cutreservation.${text(changeId, ID32, "changeId")}`;
export const intentKey = (changeId: string): string => `cutintent.${text(changeId, ID32, "changeId")}`;
export const changeKey = (changeId: string): string => `policychange.${text(changeId, ID32, "changeId")}`;
export const endKey = (changeId: string): string => `memberend.${text(changeId, ID32, "changeId")}`;
export const ownerKey = (person: string): string => JSON.stringify(typeof person === "string" && isDerivedOwner(person) ? person : fail("person is malformed"));

function parseReservation(value: unknown): Reservation {
  const fields = ["v", "changeId", "attempt", "kind", "receiptKey", "base", "deadline"];
  const row = exact(value, object(value) && value.kind === "end-membership" ? [...fields, "person", "interval"] : fields);
  if (row.v !== 1 || (row.kind !== "cut" && row.kind !== "end-membership" && row.kind !== "start")) return fail("reservation is malformed");
  const changeId = text(row.changeId, ID32, "changeId");
  const receipt = typeof row.receiptKey === "string" ? row.receiptKey : fail("receiptKey is malformed");
  const attempt = { v: 1 as const, changeId, attempt: text(row.attempt, REQUEST_ID, "attempt"), kind: row.kind, receiptKey: receipt,
    base: revision(row.base), deadline: positive(row.deadline, "deadline") };
  if (row.kind === "cut") {
    cutReceiptCaller(receipt);
    return { ...attempt, kind: "cut" };
  }
  if (receipt !== endKey(changeId)) return fail("an end receipt key is malformed");
  if (row.kind === "start") return { ...attempt, kind: "start" };
  if (typeof row.person !== "string" || !isDerivedOwner(row.person)) return fail("end person is malformed");
  if (typeof row.interval !== "string" || row.interval.length === 0 || !isWellFormedUnicode(row.interval)) return fail("end interval is malformed");
  return { ...attempt, kind: "end-membership", person: row.person, interval: row.interval };
}

function parseIntent(value: unknown): Intent {
  if (!object(value)) return fail("expected an intent object");
  const { plan, ...row } = value;
  if (row.kind !== "cut") {
    const reservation = parseReservation(row);
    if (reservation.kind === "cut") return fail("intent kind is malformed");
    return { ...reservation, plan: locator(plan) };
  }
  const { change: rawChange, ...rawReservation } = row;
  const reservation = parseReservation(rawReservation), change = exact(rawChange, ["kind", "rule"]);
  if (reservation.kind !== "cut" || change.kind !== "cut") return fail("intent change kind differs");
  const rule = cutRule(change.rule);
  if (rule.id !== reservation.changeId) return fail("intent rule names another change");
  return { ...reservation, plan: locator(plan), change: { kind: "cut", rule } };
}

function parseChangeEntry(value: unknown): PolicyChangeEntry {
  const row = exact(value, ["kind", "revision", "document", "open"], ["person", "later"]);
  if (row.kind !== "cut" && row.kind !== "end-membership" && row.kind !== "start") return fail("change kind is malformed");
  if (row.kind !== "end-membership" && (Object.hasOwn(row, "person") || Object.hasOwn(row, "later"))) return fail("only an ordinary end has end fields");
  if (Object.hasOwn(row, "later") && row.later !== true) return fail("later is true or absent");
  if (row.kind !== "end-membership") return { kind: row.kind, revision: revision(row.revision), document: locator(row.document), open: flag(row.open, "open") };
  const person = typeof row.person === "string" && isDerivedOwner(row.person) ? row.person : fail("an end has a person");
  return { kind: "end-membership", revision: revision(row.revision), document: locator(row.document), open: flag(row.open, "open"), person,
    ...(row.later === true ? { later: true } : {}) };
}

const isCut = (row: { kind: string }): boolean => row.kind === "cut";
const cutCount = (rows: Record<string, { kind: string }>): number => Object.values(rows).filter(isCut).length;

function uniqueAttempts(reservations: Record<string, Reservation>, intents: Record<string, Intent>): void {
  const rows = [...Object.values(reservations), ...Object.values(intents)];
  if (new Set(rows.map(row => row.receiptKey)).size !== rows.length) return fail("a receipt key names more than one open attempt");
  const people = rows.flatMap(row => row.kind === "end-membership" ? [row.person] : []);
  if (new Set(people).size !== people.length) return fail("a person has more than one open end attempt");
}

function parseState(value: unknown): PolicyHeadState {
  const row = exact(value, ["rules", "receipts", "reservations", "intents", "changes"], ["forbidWrite", "start", "personReadForbids"]);
  if (Object.hasOwn(row, "forbidWrite") && row.forbidWrite !== true) return fail("forbidWrite is malformed");
  const state: PolicyHeadState = {
    ...(row.forbidWrite === true ? { forbidWrite: true as const } : {}),
    ...(Object.hasOwn(row, "start") ? { start: parseStartMark(row.start) } : {}),
    rules: table(row.rules, POLICY_HEAD_CAPS.rules, (key, entry) => { const parsed = parseRuleEntry(entry); return parsed.rule.id === key ? parsed : fail("rule key mismatch"); }),
    receipts: table(row.receipts, POLICY_HEAD_CAPS.receipts, (key, entry) => { const parsed = parseReceipt(entry); return receiptKey(parsed.caller, parsed.requestId) === key ? parsed : fail("receipt key mismatch"); }),
    reservations: table(row.reservations, POLICY_HEAD_CAPS.reservations, (key, entry) => { const parsed = parseReservation(entry); return reservationKey(parsed.changeId) === key ? parsed : fail("reservation key mismatch"); }, isCut),
    intents: table(row.intents, POLICY_HEAD_CAPS.intents, (key, entry) => { const parsed = parseIntent(entry); return intentKey(parsed.changeId) === key ? parsed : fail("intent key mismatch"); }, isCut),
    changes: table(row.changes, POLICY_HEAD_CAPS.cuts, (key, entry) => { const id = key.startsWith("policychange.") ? key.slice("policychange.".length) : ""; text(id, ID32, "change key"); return parseChangeEntry(entry); }, isCut),
  };
  uniqueAttempts(state.reservations, state.intents);
  proveStartState(state);
  if (!Object.hasOwn(row, "personReadForbids")) return state;
  const personReadForbids = table(row.personReadForbids, POLICY_HEAD_CAPS.personReadForbids, (key, entry) => {
    const parsed = parsePersonForbidEntry(entry);
    return parsed.rule.id === key && personForbidIdFree(state, key) ? parsed : fail("person forbid key mismatch or shared policy ID");
  });
  return { ...state, personReadForbids };
}

function parseStartMark(value: unknown): NonNullable<PolicyHeadState["start"]> {
  const row = exact(value, ["changeId"], ["done"]), changeId = text(row.changeId, ID32, "start changeId");
  if (Object.hasOwn(row, "done") && row.done !== true) return fail("start completion is true or absent");
  return row.done === true ? { changeId, done: true } : { changeId };
}

function startEntry(state: PolicyHeadState): PolicyChangeEntry | undefined {
  return state.start && state.changes[changeKey(state.start.changeId)];
}

function proveStartState(state: PolicyHeadState) {
  const { start } = state, committed = startEntry(state);
  if (Object.entries(state.changes).some(([key, row]) => row.kind === "start" && (!start || key !== changeKey(start.changeId)))
    || committed && (committed.kind !== "start" || committed.open === (start?.done === true))) return fail("start entry disagrees with its mark");
  const attempts = [...Object.values(state.reservations), ...Object.values(state.intents)];
  if (attempts.some(row => row.kind === "start"
    ? !start || row.changeId !== start.changeId || start.done === true || committed !== undefined
    : row.changeId === start?.changeId)) return fail("start attempt disagrees with its mark");
}

function parseOwners(value: unknown): Record<string, true> {
  return table(value, POLICY_HEAD_CAPS.owners, (key, row) => {
    if (row !== true) return fail("owner is not true");
    let person: unknown;
    try { person = JSON.parse(key); } catch { return fail("owner key is malformed"); }
    if (typeof person !== "string" || ownerKey(person) !== key) return fail("owner key is malformed");
    return true as const;
  });
}

export function policyFieldsReadable(raw: Record<string, unknown>): boolean {
  if (!Object.hasOwn(raw, "owners") && !Object.hasOwn(raw, "cut")) return true;
  try { if (Object.hasOwn(raw, "owners")) parseOwners(raw.owners); if (Object.hasOwn(raw, "cut")) parseState(raw.cut); return true; }
  catch { return false; }
}

export function nextPolicyRevision(current: string): string {
  return revision(String(BigInt(revision(current)) + 1n));
}

export function policyOf(head: RegistrationHead): Record<string, unknown> & { revision: string } {
  const value: unknown = "policy" in head ? head.policy : undefined;
  if (!object(value) || value.v !== 1) return fail("the head carries no policy revision");
  return { ...value, revision: revision(value.revision) };
}

const withoutHeadPolicyFields = (head: RegistrationHead): Record<string, unknown> => Object.fromEntries(Object.entries(head)
  .filter(([name]) => !["cut", "owners", "members", "auditSeq", "policy"].includes(name)));
const without = <T>(rows: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(rows).filter(([name]) => name !== key));
const oneChangedKey = <T>(previous: Record<string, T>, next: Record<string, T>): string | undefined => {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  const changed = [...keys].filter(key => !isDeepStrictEqual(previous[key], next[key]));
  return changed.length === 1 ? changed[0] : undefined;
};
const addedKey = <T>(previous: Record<string, T>, next: Record<string, T>): string | undefined => {
  const added = Object.keys(next).filter(key => !Object.hasOwn(previous, key));
  return added.length === 1 ? added[0] : undefined;
};
const equalExcept = <T extends object>(previous: T, next: T, fields: readonly (keyof T)[]): boolean => {
  const omitted = new Set<PropertyKey>(fields);
  const left = Object.entries(previous).filter(([key]) => !omitted.has(key));
  const right = Object.entries(next).filter(([key]) => !omitted.has(key));
  return isDeepStrictEqual(Object.fromEntries(left), Object.fromEntries(right));
};

function policyRaised(previous: RegistrationHead, next: RegistrationHead): boolean {
  const before = policyOf(previous), after = policyOf(next);
  return after.revision !== before.revision && after.revision === nextPolicyRevision(before.revision);
}

const policyRevisionOnly = (previous: RegistrationHead, next: RegistrationHead): boolean =>
  isDeepStrictEqual({ ...policyOf(previous), revision: policyOf(next).revision }, policyOf(next));

function policyUnchanged(previous: RegistrationHead, next: RegistrationHead): boolean {
  return isDeepStrictEqual(policyOf(previous), policyOf(next));
}

type PolicyTransition = "policy" | "end";
const transitionKind = (row: Pick<Reservation, "kind">): PolicyTransition => row.kind === "cut" ? "policy" : "end";
const currentMembership = (head: RegistrationHead, row: Reservation): boolean =>
  row.kind !== "end-membership" || head.members[ownerKey(row.person)] === row.interval;

const activeMember = (head: RegistrationHead, key: string): boolean => {
  const interval = head.members[key];
  return typeof interval === "string" && interval.length > 0;
};

function mayMarkStart(head: RegistrationHead, state: PolicyHeadState, id: string): boolean {
  return !Object.values(head.members).some(interval => typeof interval === "string" && START_INTERVAL.test(interval))
    && personForbidIdFree(state, id);
}

function intervalAttempt(state: PolicyHeadState, key: string): boolean {
  return [...Object.values(state.reservations), ...Object.values(state.intents)]
    .some(row => row.kind === "end-membership" && ownerKey(row.person) === key);
}

function admissionTransition(previous: RegistrationHead, next: RegistrationHead, state: PolicyHeadState): boolean {
  const key = oneChangedKey(previous.members, next.members);
  if (key === undefined || previous.members[key] !== undefined && previous.members[key] !== null || intervalAttempt(state, key)) return false;
  const person: unknown = JSON.parse(key);
  if (typeof person !== "string" || ownerKey(person) !== key) return false;
  const interval = next.members[key];
  return typeof interval === "string" && (state.start === undefined ? ID32.test(interval)
    : START_INTERVAL.test(interval) && interval.startsWith(`${state.start.changeId}.`));
}

function reservationTransition(head: RegistrationHead, before: PolicyHeadState, after: PolicyHeadState): PolicyTransition | undefined {
  const key = oneChangedKey(before.reservations, after.reservations);
  if (key === undefined || !equalExcept(before, after, ["reservations"])) return undefined;
  const old = before.reservations[key], next = after.reservations[key];
  if (next === undefined) return old === undefined ? undefined : transitionKind(old);
  if (!currentMembership(head, next) || next.base !== policyOf(head).revision) return undefined;
  if (old !== undefined && !isDeepStrictEqual({ ...old, base: next.base, deadline: next.deadline }, next)) return undefined;
  return transitionKind(next);
}

function intentTransition(head: RegistrationHead, before: PolicyHeadState, after: PolicyHeadState): PolicyTransition | undefined {
  const key = oneChangedKey(before.intents, after.intents);
  if (key === undefined) return undefined;
  const old = before.intents[key], next = after.intents[key];
  if (next === undefined) return old !== undefined && equalExcept(before, after, ["intents"]) ? transitionKind(old) : undefined;
  if (!currentMembership(head, next) || next.base !== policyOf(head).revision) return undefined;
  const reservation = reservationKey(next.changeId), hadReservation = before.reservations[reservation];
  if (old !== undefined) return equalExcept(before, after, ["intents"])
    && isDeepStrictEqual({ ...old, base: next.base, plan: next.plan }, next) ? transitionKind(next) : undefined;
  if (hadReservation === undefined || !isDeepStrictEqual(without(before.reservations, reservation), after.reservations)
    || !equalExcept(before, after, ["reservations", "intents"])) return undefined;
  const expected = { ...hadReservation, base: next.base, plan: next.plan, ...(next.kind === "cut" ? { change: next.change } : {}) };
  return isDeepStrictEqual(expected, next) ? transitionKind(next) : undefined;
}

function cutCommitTransition(previous: RegistrationHead, next: RegistrationHead, before: PolicyHeadState, after: PolicyHeadState): boolean {
  if (before.start && !before.start.done) return false;
  const rule = oneChangedKey(before.rules, after.rules), receipt = oneChangedKey(before.receipts, after.receipts);
  const change = oneChangedKey(before.changes, after.changes), intent = oneChangedKey(before.intents, after.intents);
  if (rule === undefined || receipt === undefined || change === undefined || intent === undefined
    || before.rules[rule] !== undefined || before.receipts[receipt] !== undefined || before.changes[change] !== undefined
    || after.intents[intent] !== undefined || before.intents[intent] === undefined || change !== changeKey(rule) || intent !== intentKey(rule)) return false;
  const entry = after.changes[change], addedRule = after.rules[rule], addedReceipt = after.receipts[receipt];
  if (entry?.kind !== "cut" || addedRule === undefined || addedReceipt === undefined
    || before.intents[intent].kind !== "cut" || before.intents[intent].base !== policyOf(previous).revision
    || !isDeepStrictEqual(before.intents[intent].change.rule, addedRule.rule)
    || receipt !== before.intents[intent].receiptKey || addedReceipt.ruleId !== rule
    || entry.revision !== addedReceipt.revision || entry.revision !== policyOf(next).revision || addedRule.audit.seq !== (previous.auditSeq ?? 0) + 1
    || next.auditSeq !== addedRule.audit.seq) return false;
  return equalExcept(before, after, ["rules", "receipts", "intents", "changes"])
    && policyRevisionOnly(previous, next);
}

function recordedMember(head: RegistrationHead, person: string): boolean {
  const key = ownerKey(person), interval = head.members[key];
  return Object.hasOwn(head.members, key) && (interval === null || typeof interval === "string" && interval.length > 0 && isWellFormedUnicode(interval));
}

function personForbidIdFree(state: PolicyHeadState, id: string): boolean {
  return id !== state.start?.changeId && !Object.hasOwn(state.personReadForbids ?? {}, id) && !Object.hasOwn(state.rules, id)
    && !Object.values(state.receipts).some(receipt => receipt.ruleId === id)
    && held(state.reservations, reservationKey(id)) === undefined && held(state.intents, intentKey(id)) === undefined
    && held(state.changes, changeKey(id)) === undefined;
}

function activePersonForbid(rules: PolicyHeadState["personReadForbids"], person: string, channel: string): PersonForbidEntry | undefined {
  return Object.values(rules ?? {}).find(entry => entry.removal === undefined && entry.rule.who.id === person && entry.rule.which.id === channel);
}

function personForbidTransition(previous: RegistrationHead, next: RegistrationHead, before: PolicyHeadState, after: PolicyHeadState): boolean {
  const oldRules = before.personReadForbids ?? {}, newRules = after.personReadForbids ?? {};
  const key = oneChangedKey(oldRules, newRules);
  if (key === undefined || !before.forbidWrite || !equalExcept(before, after, ["personReadForbids"]) || !policyRevisionOnly(previous, next)) return false;
  const entry = newRules[key], old = oldRules[key], seq = (previous.auditSeq ?? 0) + 1;
  if (entry === undefined || next.auditSeq !== seq) return false;
  if (old !== undefined) return old.removal === undefined && entry.removal?.seq === seq && isDeepStrictEqual({ ...old, removal: entry.removal }, entry);
  return entry.removal === undefined && entry.audit.seq === seq && personForbidIdFree(before, key)
    && recordedMember(previous, entry.rule.who.id) && activePersonForbid(oldRules, entry.rule.who.id, entry.rule.which.id) === undefined;
}

function endCommitTransition(previous: RegistrationHead, next: RegistrationHead, before: PolicyHeadState, after: PolicyHeadState): boolean {
  const change = addedKey(before.changes, after.changes), intentKeyChanged = oneChangedKey(before.intents, after.intents);
  if (change === undefined || intentKeyChanged === undefined || after.intents[intentKeyChanged] !== undefined) return false;
  const intent = before.intents[intentKeyChanged];
  const entry = after.changes[change];
  if (intent?.kind !== "end-membership" || !currentMembership(previous, intent)
    || entry?.kind !== "end-membership" || change !== changeKey(intent.changeId) || entry.person !== intent.person
    || entry.revision !== policyOf(next).revision || intent.base !== policyOf(previous).revision) return false;
  const expectedChanges = nameLaterEnds(before.changes, new Set([intent.person]));
  expectedChanges[change] = entry;
  return isDeepStrictEqual(expectedChanges, after.changes)
    && equalExcept(before, after, ["intents", "changes"])
    && isDeepStrictEqual({ ...previous.members, [ownerKey(intent.person)]: null }, next.members)
    && policyRevisionOnly(previous, next);
}

function startCommitTransition(head: RegistrationHead, before: PolicyHeadState, after: PolicyHeadState): boolean {
  const start = before.start;
  if (!start) return false;
  const key = changeKey(start.changeId), attempt = intentKey(start.changeId);
  const intent = before.intents[attempt], entry = after.changes[key];
  if (intent?.kind !== "start" || entry?.kind !== "start" || intent.base !== policyOf(head).revision || entry.revision !== intent.base
    || !isDeepStrictEqual(without(before.intents, attempt), after.intents)
    || !isDeepStrictEqual(completedStart({ ...before, changes: after.changes }).start, after.start)
    || !equalExcept(before, after, ["start", "changes", "intents"])) return false;
  const afterEnds = without(after.changes, key);
  return Object.keys(afterEnds).length === Object.keys(before.changes).length
    && Object.entries(before.changes).every(([name, old]) => {
      const next = afterEnds[name];
      return isDeepStrictEqual(old, next) || old.kind === "end-membership" && old.open && isDeepStrictEqual({ ...old, later: true }, next);
    });
}

/** Newest end first; starting the space at revision R follows any ordinary end at R. */
function compareEnds(left: PolicyChangeEntry, right: PolicyChangeEntry): number {
  if (left.revision !== right.revision) return below(left.revision, right.revision) ? 1 : -1;
  return Number(right.kind === "start") - Number(left.kind === "start");
}

function workTransition(before: PolicyHeadState, after: PolicyHeadState): boolean {
  if (!isDeepStrictEqual(completedStart({ ...before, changes: after.changes }).start, after.start)
    || !equalExcept(before, after, ["start", "changes"])) return false;
  for (const [key, old] of Object.entries(before.changes)) {
    if (after.changes[key] !== undefined) continue;
    if (old.kind === "cut" || old.open) return false;
    const newer = Object.values(after.changes).filter(row => row.kind !== "cut" && !row.open && compareEnds(row, old) < 0);
    if (newer.length < KEPT_FINISHED_ENDS) return false;
  }
  for (const [key, next] of Object.entries(after.changes)) {
    const old = before.changes[key];
    if (old === undefined || old.kind !== next.kind || old.revision !== next.revision || old.person !== next.person || old.later !== next.later
      || old.open === false && next.open || old.document.sha256 === next.document.sha256 && old.open !== next.open
      || !isDeepStrictEqual({ ...old, document: next.document, open: next.open }, next)) return false;
  }
  return !isDeepStrictEqual(before.changes, after.changes);
}

/** Checks every stored policy successor before append and again while reading retained history. */
export function policyTransition(previous: RegistrationHead, next: RegistrationHead): PolicyTransition | undefined {
  try {
    if (!isDeepStrictEqual(withoutHeadPolicyFields(previous), withoutHeadPolicyFields(next))) return undefined;
    const before = stateOf(previous), after = stateOf(next);
    if (next.owners !== undefined) parseOwners(next.owners);
    if (Object.keys(before.rules).some(key => after.rules[key] === undefined)
      || Object.keys(before.receipts).some(key => after.receipts[key] === undefined)) return undefined;
    const ownersChanged = !isDeepStrictEqual(previous.owners, next.owners), membersChanged = !isDeepStrictEqual(previous.members, next.members);
    const auditChanged = previous.auditSeq !== next.auditSeq, raised = policyRaised(previous, next), unchanged = policyUnchanged(previous, next);
    if (ownersChanged) {
      const owner = oneChangedKey(previous.owners ?? {}, next.owners ?? {});
      return owner !== undefined && !membersChanged && !auditChanged && raised && isDeepStrictEqual(before, after) && policyRevisionOnly(previous, next) ? "policy" : undefined;
    }
    if (!membersChanged && !auditChanged && unchanged) {
      const attempt = reservationTransition(previous, before, after) ?? intentTransition(previous, before, after);
      if (attempt !== undefined) return attempt;
      if (startCommitTransition(previous, before, after)) return "end";
      if (workTransition(before, after)) return Object.entries(before.changes)
        .some(([key, row]) => row.kind !== "cut" && !isDeepStrictEqual(row, after.changes[key])) ? "end" : "policy";
    }
    if (!membersChanged && !auditChanged) {
      if (!before.start && after.start && !after.start.done && unchanged && equalExcept(before, after, ["start"])
        && mayMarkStart(previous, before, after.start.changeId)) return "policy";
      if (!before.forbidWrite && after.forbidWrite && before.start?.done && raised && policyRevisionOnly(previous, next)
        && equalExcept(before, after, ["forbidWrite"])) return "policy";
    }
    if (!raised) return undefined;
    if (membersChanged && !auditChanged && isDeepStrictEqual(before, after) && policyRevisionOnly(previous, next)
      && admissionTransition(previous, next, before)) return "policy";
    if (!membersChanged && cutCommitTransition(previous, next, before, after)) return "policy";
    if (!membersChanged && personForbidTransition(previous, next, before, after)) return "policy";
    return !auditChanged && endCommitTransition(previous, next, before, after) ? "end" : undefined;
  } catch { return undefined; }
}

const emptyState = (): PolicyHeadState => ({ rules: {}, receipts: {}, reservations: {}, intents: {}, changes: {} });
const stateOf = (head: RegistrationHead): PolicyHeadState => head.cut === undefined ? emptyState() : parseState(head.cut);
const held = <T>(rows: Record<string, T>, key: string): T | undefined => Object.hasOwn(rows, key) ? rows[key] : undefined;
const incarnationOf = (head: RegistrationHead): string => {
  const value: unknown = "incarnation" in head ? head.incarnation : undefined;
  return typeof value === "string" && value.length > 0 ? value : fail("head incarnation is malformed");
};

type Patch = Partial<Pick<RegistrationHead, "cut" | "owners" | "members" | "auditSeq">>;

function completedStart(state: PolicyHeadState): PolicyHeadState {
  const { start } = state;
  return start && !start.done && startEntry(state)?.open === false ? { ...state, start: { ...start, done: true } } : state;
}

function withState(head: RegistrationHead, state: PolicyHeadState, raise: boolean, patch: Patch = {}, documents: Readonly<Record<string, Uint8Array>> = {}): Built {
  const next: RegistrationHead & { policy?: unknown } = { ...head, ...patch, cut: parseState(completedStart(state)) };
  if (raise) next.policy = { ...policyOf(head), revision: nextPolicyRevision(policyOf(head).revision) };
  return { status: "next", head: next, documents };
}

export function personReadForbidden(head: RegistrationHead, person: string, channel: string): boolean {
  return activePersonForbid(stateOf(head).personReadForbids, person, channel) !== undefined;
}

export function commitPersonReadForbid(head: RegistrationHead, input: PersonReadForbid, expectedRevision: string): Built {
  const state = stateOf(head), rule = personReadForbid(input);
  if (!state.forbidWrite) throw new EpEnvelopeError("failed-precondition", "the space's forbid-write marker is unset");
  if (!recordedMember(head, rule.who.id)) throw new EpEnvelopeError("failed-precondition", "the target has no readable space membership binding");
  if (policyOf(head).revision !== expectedRevision) return { status: "restart" };
  if (activePersonForbid(state.personReadForbids, rule.who.id, rule.which.id)) return { status: "unchanged" };
  if (!personForbidIdFree(state, rule.id)) return { status: "no-commit" };
  if (Object.keys(state.personReadForbids ?? {}).length >= POLICY_HEAD_CAPS.personReadForbids) return { status: "full" };
  const auditSeq = (head.auditSeq ?? 0) + 1;
  const entry: PersonForbidEntry = { rule, audit: { v: 1, seq: auditSeq, op: "write", writer: "local operator", at: rule.createdAt, before: null, after: rule } };
  return withState(head, { ...state, personReadForbids: { ...state.personReadForbids, [rule.id]: entry } }, true, { auditSeq });
}

export function removePersonReadForbid(head: RegistrationHead, person: string, channel: string, expectedRevision: string, at: number): Built {
  const state = stateOf(head);
  assertLiteralReadTarget(person, channel);
  if (!state.forbidWrite) throw new EpEnvelopeError("failed-precondition", "the space's forbid-write marker is unset");
  if (policyOf(head).revision !== expectedRevision) return { status: "restart" };
  const entry = activePersonForbid(state.personReadForbids, person, channel);
  if (entry === undefined) throw new EpEnvelopeError("not-found", "the person read forbid is not stored");
  const auditSeq = (head.auditSeq ?? 0) + 1;
  // Keep the removed entry's audit in its existing slot, even when the table is full.
  const removal: NonNullable<PersonForbidEntry["removal"]> = { v: 1, seq: auditSeq, op: "remove", writer: "local operator", at, before: entry.rule, after: null };
  return withState(head, { ...state, personReadForbids: { ...state.personReadForbids, [entry.rule.id]: { ...entry, removal } } }, true, { auditSeq });
}

/** Reserves one attempt. A reservation authorizes its writer but fences and commits nothing. */
export function reserveChange(head: RegistrationHead, value: unknown, now: number): Built {
  const state = stateOf(head), reservation = parseReservation(value), key = reservationKey(reservation.changeId);
  if (reservation.kind === "start") {
    const { start } = state;
    if (!start || reservation.changeId !== start.changeId) return { status: "no-commit" };
    if (start.done || startEntry(state)) return { status: "replay" };
    const other = state.reservations[key] ?? state.intents[intentKey(reservation.changeId)];
    if (other && other.attempt !== reservation.attempt) return { status: "attempted", changeId: start.changeId };
    if (other && "plan" in other) return { status: "unchanged" };
  } else if (reservation.changeId === state.start?.changeId) return { status: "no-commit" };
  if (!currentMembership(head, reservation) || reservation.deadline - positive(now, "time") > MAX_ATTEMPT_MS) return { status: "no-commit" };
  if (reservation.base !== policyOf(head).revision) return { status: "restart" };
  if (held(state.receipts, reservation.receiptKey) !== undefined) return { status: "replay" };
  const stored = held(state.reservations, key);
  const attempts = [...Object.values(state.reservations), ...Object.values(state.intents)];
  if (reservation.kind === "end-membership") {
    const active = attempts.find(row => row.kind === "end-membership" && row.person === reservation.person);
    if (active !== undefined && (active.changeId !== reservation.changeId || active.attempt !== reservation.attempt)) {
      return { status: "attempted", changeId: active.changeId };
    }
  }
  const atReceipt = attempts.find(row => row.receiptKey === reservation.receiptKey);
  if (atReceipt !== undefined && atReceipt.changeId !== reservation.changeId && atReceipt.attempt === reservation.attempt) return { status: "no-commit" };
  if (atReceipt !== undefined && (atReceipt.changeId !== reservation.changeId || atReceipt.attempt !== reservation.attempt)) return { status: "replay" };
  const oldIntent = held(state.intents, intentKey(reservation.changeId));
  if (oldIntent !== undefined || stored !== undefined && stored.attempt !== reservation.attempt) return { status: "replay" };
  if (Object.values(state.rules).some(row => row.rule.id === reservation.changeId)
    || Object.hasOwn(state.personReadForbids ?? {}, reservation.changeId)
    || Object.values(state.receipts).some(row => row.ruleId === reservation.changeId)
    || held(state.changes, changeKey(reservation.changeId)) !== undefined) return { status: "replay" };
  if (stored !== undefined) {
    if (isDeepStrictEqual(stored, reservation)) return { status: "unchanged" };
    if (stored.receiptKey !== reservation.receiptKey || stored.kind !== reservation.kind) return { status: "replay" };
    if (!isDeepStrictEqual({ ...stored, base: reservation.base, deadline: reservation.deadline }, reservation)) return { status: "no-commit" };
  }
  if (stored === undefined && reservation.kind === "cut" && cutCount(state.reservations) >= POLICY_HEAD_CAPS.reservations) return { status: "full" };
  return withState(head, { ...state, reservations: { ...state.reservations, [key]: reservation } }, false);
}

/** Installs a stored plan and removes the same attempt's reservation in one head. */
export function installIntent(head: RegistrationHead, documents: PolicyDocumentBytes, input: { changeId: string; attempt: string; plan: PolicyDocumentLocator;
  change: IntentChange | { kind: "start" } | { kind: "end-membership"; person: string } }): Built {
  const state = stateOf(head), id = text(input.changeId, ID32, "changeId"), key = reservationKey(id), own = held(state.reservations, key), old = held(state.intents, intentKey(id));
  const authority = own ?? old;
  if (authority === undefined || authority.attempt !== input.attempt || !currentMembership(head, authority)
    || authority.kind !== input.change.kind
    || (authority.kind === "end-membership" && (input.change.kind !== "end-membership" || authority.person !== input.change.person))) return { status: "no-commit" };
  const base = policyOf(head).revision;
  const read = readPolicyPlanDocument(documents, locator(input.plan), { space: head.space, incarnation: incarnationOf(head), changeId: id, kind: authority.kind, revision: base });
  if (read.status === "unreadable") return read;
  if (old?.kind === "cut" && !isDeepStrictEqual(old.change, input.change)) return { status: "no-commit" };
  const intent = parseIntent({ ...authority, base, plan: input.plan, ...(input.change.kind === "cut" ? { change: input.change } : {}) });
  if (old !== undefined && isDeepStrictEqual(old, intent)) return { status: "unchanged" };
  if (old === undefined && intent.kind === "cut" && cutCount(state.intents) >= POLICY_HEAD_CAPS.intents) return { status: "full" };
  const { [key]: _removed, ...reservations } = state.reservations;
  return withState(head, { ...state, reservations, intents: { ...state.intents, [intentKey(id)]: intent } }, false);
}

/** Whoever holds the attempt ID can drop it at any time; recovery must wait until after the stored deadline. */
export function dropAttempt(head: RegistrationHead, input: { changeId: string } & ({ attempt: string } | { now: number })): Built {
  const state = stateOf(head), reservation = reservationKey(input.changeId), intent = intentKey(input.changeId);
  const row = held(state.reservations, reservation) ?? held(state.intents, intent);
  if (row === undefined || !("attempt" in input ? input.attempt === row.attempt : positive(input.now, "time") > row.deadline)) {
    return { status: "no-commit" };
  }
  return withState(head, state.reservations[reservation] !== undefined
    ? { ...state, reservations: without(state.reservations, reservation) }
    : { ...state, intents: without(state.intents, intent) }, false);
}

export function installIntentDocuments(input: { changeId: string; plan: PolicyDocumentLocator }): string[] {
  return [policyDocumentName(input.changeId, input.plan)];
}

type Unreadable = { status: "unreadable"; changeId: string };

/** The documents of the changes the head names, all of them or the wanted ones. One that does not read refuses them all. */
function readChanges(head: RegistrationHead, state: PolicyHeadState, documents: PolicyDocumentBytes, wanted: (changeId: string, entry: PolicyChangeEntry) => boolean = () => true): PolicyChangeDocument[] | Unreadable {
  const found: PolicyChangeDocument[] = [];
  for (const [key, entry] of Object.entries(state.changes)) {
    const changeId = key.slice("policychange.".length);
    if (!wanted(changeId, entry)) continue;
    const read = readPolicyChangeDocument(documents, entry.document, { space: head.space, incarnation: incarnationOf(head), changeId, kind: entry.kind, revision: entry.revision });
    if (read.status === "unreadable") return read;
    if (read.document.kind === "end-membership" && read.document.keys[0]?.person !== entry.person) return { status: "unreadable", changeId };
    found.push(read.document);
  }
  return found;
}

function intentPlan(head: RegistrationHead, documents: PolicyDocumentBytes, intent: Intent): PolicyPlanDocument | Unreadable {
  const read = readPolicyPlanDocument(documents, intent.plan, { space: head.space, incarnation: incarnationOf(head), changeId: intent.changeId, kind: intent.kind, revision: intent.base });
  return read.status === "read" ? read.document : read;
}

type ObligationInput = Omit<PolicyObligation, "id" | "mark" | "from">;
type DecisionInput = PolicyEntity;

/** `held` is how many obligations the document has already, so the numbers go on. */
function nextObligations(changeId: string, token: string, value: readonly ObligationInput[], from: PolicyObligation["from"], held = 0): PolicyObligation[] {
  text(token, ID32, "token");
  return value.map((item, index) => ({ ...item, id: `${changeId}.${token}.${held + index + 1}`, from, mark: { state: "open" } }));
}

export function finished(document: PolicyChangeDocument): boolean {
  return document.obligations.every(row => row.mark.state === "closed") && document.unresolved.length === 0
    && document.decisionsServed && (document.kind === "cut" || document.keys.every(key => key.swept));
}

function waitSnapshot(documents: readonly PolicyChangeDocument[]): { records: { lifecycle: string; ids: string[] }[]; unresolved: { endId: string; principal: PolicyEntity }[] } {
  const lifecycles = [...new Set(documents.flatMap(document => document.obligations.filter(row => row.mark.state !== "closed").map(row => row.lifecycle)))];
  return {
    records: lifecycles.map(uid => ({ lifecycle: uid, ids: documents.flatMap(document => document.obligations.filter(row => row.lifecycle === uid && row.mark.state !== "closed").map(row => row.id)).sort() })),
    unresolved: documents.flatMap(document => document.kind === "end-membership" ? document.unresolved.map(principal => ({ endId: document.changeId, principal })) : []),
  };
}

/** Work of two principals on one lifecycle would fence every subject and could never be settled, so no builder joins them. */
function foreignRecord(documents: readonly PolicyChangeDocument[], obligations: readonly PolicyObligation[]): Unreadable | undefined {
  for (const obligation of obligations) {
    const record = openRecord(documents, obligation.lifecycle);
    if (record !== undefined && "status" in record) return record;
    if (record !== undefined && !sameEntity(record.principal, obligation.principal)) {
      const owner = documents.find(document => document.obligations.some(row => row.lifecycle === obligation.lifecycle && row.mark.state !== "closed"));
      return { status: "unreadable", changeId: owner?.changeId ?? fail("record has no change") };
    }
  }
  return undefined;
}

type CutCommit = {
  attempt: string; changeId: string; rule: unknown; audit: unknown; receipt: unknown; altered: readonly PolicyEntity[];
  obligations: readonly ObligationInput[]; decisions: readonly DecisionInput[]; token: string;
};

const openChange = (_changeId: string, entry: PolicyChangeEntry): boolean => entry.open;
const everyChange = (): boolean => true;

function changeDocumentNames(state: PolicyHeadState, wanted: (changeId: string, entry: PolicyChangeEntry) => boolean): string[] {
  return Object.entries(state.changes).filter(([key, entry]) => wanted(key.slice("policychange.".length), entry))
    .map(([key, entry]) => policyDocumentName(key.slice("policychange.".length), entry.document));
}

export function commitCutDocuments(head: RegistrationHead, changeId: string): string[] {
  const state = stateOf(head), intent = held(state.intents, intentKey(changeId));
  return [...(intent === undefined ? [] : [policyDocumentName(intent.changeId, intent.plan)]), ...changeDocumentNames(state, openChange)];
}

function admitted(head: RegistrationHead, state: PolicyHeadState, changeId: string, attempt: string): Intent | "restart" | "no-commit" {
  const intent = held(state.intents, intentKey(changeId));
  if (intent === undefined || intent.attempt !== attempt || !currentMembership(head, intent)) return "no-commit";
  return intent.base === policyOf(head).revision ? intent : "restart";
}

function cutReceiptCaller(key: string): PolicyEntity {
  const found = /^cutreq\.(person|agent)\.([^.]+)\.([A-Za-z0-9_-]{1,64})$/.exec(key);
  if (found === null) return fail("receipt key is malformed");
  const caller = entity({ kind: found[1], id: found[2] });
  return receiptKey(caller, found[3] ?? fail("receipt request is absent")) === key ? caller : fail("receipt key is malformed");
}

const authorOf = (rule: AccessRule): PolicyEntity => rule.author.kind === "person" ? { kind: "person", id: rule.author.id } : { kind: "agent", id: rule.author.agentUid };

/** Builders return document bytes for the caller to store and read back before appending the head at the exact log position it read. */
export function commitCut(head: RegistrationHead, documents: PolicyDocumentBytes, input: CutCommit): Built {
  const state = stateOf(head), id = text(input.changeId, ID32, "changeId"), intent = admitted(head, state, id, input.attempt);
  if (state.start && !state.start.done) return { status: "no-commit" };
  if (typeof intent === "string") return { status: intent };
  if (intent.kind !== "cut") return { status: "no-commit" };
  const entry = parseRuleEntry({ rule: input.rule, audit: input.audit }), receipt = parseReceipt(input.receipt), caller = cutReceiptCaller(intent.receiptKey);
  if (![receipt.caller, authorOf(entry.rule), entry.audit.writer].every(who => sameEntity(who, caller))) return fail("one identity must be the caller, receipt caller, rule author and audit writer");
  const key = receiptKey(receipt.caller, receipt.requestId), next = nextPolicyRevision(intent.base), auditSeq = (head.auditSeq ?? 0) + 1;
  if (held(state.receipts, key) !== undefined || intent.receiptKey !== key) return { status: "no-commit" };
  if (!isDeepStrictEqual(entry.rule, intent.change.rule)
    || entry.rule.id !== id || receipt.ruleId !== id || receipt.target !== targetOf(entry.rule) || receipt.revision !== next || entry.audit.seq !== auditSeq) return fail("cut commit is inconsistent");
  const plan = intentPlan(head, documents, intent); if ("status" in plan) return plan;
  if (!sameEntities(plan.altered, input.altered.map(entity))) return { status: "replan" };
  if (cutCount(state.changes) >= POLICY_HEAD_CAPS.cuts || Object.keys(state.rules).length >= POLICY_HEAD_CAPS.rules
    || Object.keys(state.receipts).length >= POLICY_HEAD_CAPS.receipts) return { status: "full" };
  const open = readChanges(head, state, documents, openChange); if (!Array.isArray(open)) return open;
  const obligations = nextObligations(id, input.token, input.obligations, "commit"), decisions = input.decisions.map(principal => ({ principal: entity(principal), from: "commit" as const })), altered = plan.altered;
  if ([...obligations.map(row => row.principal), ...decisions.map(row => row.principal)].some(principal => !altered.some(item => sameEntity(item, principal)))) return fail("a cut result is not altered");
  const foreign = foreignRecord(open, obligations); if (foreign !== undefined) return foreign;
  const documentValue = { v: 1 as const, space: head.space, incarnation: incarnationOf(head), changeId: id, kind: "cut" as const, base: intent.base, revision: next,
    at: receipt.at, affected: receipt.affected, obligations, decisions, decisionsServed: decisions.length === 0, unresolved: [],
    waits: { records: [], unresolved: [] } };
  const document = encodePolicyChangeDocument({ ...documentValue, waits: waitSnapshot([...open, documentValue]) }, input.token);
  const { [intentKey(id)]: _removed, ...intents } = state.intents;
  const openEntry = !finished(document.document);
  return withState(head, { ...state, rules: { ...state.rules, [id]: entry }, receipts: { ...state.receipts, [key]: receipt }, intents,
    changes: { ...state.changes, [changeKey(id)]: { kind: "cut", revision: next, document: document.locator, open: openEntry } } }, true, { auditSeq }, { [document.name]: document.bytes });
}

type EndCommit = {
  attempt: string; changeId: string; altered: readonly PolicyEntity[];
  obligations: readonly ObligationInput[]; decisions: readonly DecisionInput[];
  unresolved: readonly PolicyEntity[]; inputs?: PolicyDocumentLocator; token: string; at: number; open?: true;
};

function nameLaterEnds(changes: PolicyHeadState["changes"], people: ReadonlySet<string>) {
  return Object.fromEntries(Object.entries(changes).map(([key, row]) => [key,
    row.kind === "end-membership" && row.person !== undefined && people.has(row.person) && row.open ? { ...row, later: true as const } : row]));
}

export function commitMembershipEnd(head: RegistrationHead, documents: PolicyDocumentBytes, input: EndCommit): Built {
  const state = stateOf(head), id = text(input.changeId, ID32, "changeId"), intent = admitted(head, state, id, input.attempt);
  if (typeof intent === "string") return { status: intent };
  if (intent.kind !== "end-membership") return { status: "no-commit" };
  const plan = intentPlan(head, documents, intent); if ("status" in plan) return plan;
  if (!sameEntities(plan.altered, input.altered.map(entity)) || !sameEntities(plan.unresolved, input.unresolved.map(entity))) return { status: "replan" };
  const { person } = intent, next = nextPolicyRevision(intent.base);
  const obligations = nextObligations(id, input.token, input.obligations, "commit"), decisions = input.decisions.map(principal => ({ principal: entity(principal), from: "commit" as const }));
  if ([...obligations.map(row => row.principal), ...decisions.map(row => row.principal)].some(principal => !plan.altered.some(item => sameEntity(item, principal)))) {
    return fail("an end result is not altered");
  }
  if (obligations.some(row => row.principal.kind === "person" && row.principal.id === person ? row.replace || !row.readSteps : plan.reach.some(reached => sameEntity(reached, row.principal)) && (row.replace || !row.readSteps))) return fail("ended reach obligations do not replace and need read steps");
  // A membership-end commit reads only its intent plan. Damage in another change cannot keep the person a member.
  const encoded = encodePolicyChangeDocument({ v: 1, space: head.space, incarnation: incarnationOf(head), changeId: id, kind: "end-membership", base: intent.base,
    revision: next, at: positive(input.at, "at"), affected: plan.altered.length, obligations, decisions, decisionsServed: decisions.length === 0,
    unresolved: input.unresolved, ...(input.unresolved.length > 0 ? { inputs: input.inputs ?? fail("unresolved end needs inputs") } : {}),
    keys: [{ person, open: input.open === true, swept: false }] }, input.token);
  const changes = nameLaterEnds(state.changes, new Set([person]));
  const { [intentKey(id)]: _removed, ...intents } = state.intents;
  return withState(head, { ...state, intents, changes: { ...changes, [changeKey(id)]: { kind: "end-membership", revision: next, document: encoded.locator, open: !finished(encoded.document), person } } },
    true, { members: { ...head.members, [ownerKey(person)]: null } }, { [encoded.name]: encoded.bytes });
}

function obligationsBelong(person: string, obligations: readonly ObligationInput[], owners: ObligationOwners | undefined): boolean {
  if (!owners) return obligations.length === 0;
  return obligations.every(row => !row.replace && row.readSteps && owners.lifecycles.get(row.lifecycle) === person
    && (row.principal.kind === "person" ? row.principal.id === person : owners.agents.get(row.principal.id) === person));
}

function coversRoots(person: string, obligations: readonly ObligationInput[], roots: ActiveRoots): boolean {
  return (roots.get(person) ?? []).every(root => obligations.some(row => row.lifecycle === root.lifecycle && row.superseded.includes(root.credentialId)));
}

type StartCommit = { changeId: string; attempt: string; token: string; at: number;
  keys: readonly { person: string; open: boolean; obligations: readonly ObligationInput[] }[] };

/** The fence stops new sign-ins and renewals; an existing sign-in ends at expiry or when this end's work closes it. */
export function commitStart(head: RegistrationHead, documents: PolicyDocumentBytes, input: StartCommit, roots: ActiveRoots, owners: ObligationOwners): Built {
  const state = stateOf(head), id = text(input.changeId, ID32, "changeId"), intent = admitted(head, state, id, input.attempt);
  if (typeof intent === "string") return { status: intent };
  if (intent.kind !== "start") return { status: "no-commit" };
  const people = new Set(input.keys.map(key => key.person));
  const missingMembers = [...roots].filter(([person, rows]) => rows.length > 0 && !activeMember(head, ownerKey(person)));
  if (input.keys.length !== people.size || people.size !== missingMembers.length || missingMembers.some(([person]) => !people.has(person))) return { status: "no-commit" };
  const plan = intentPlan(head, documents, intent); if ("status" in plan) return plan;
  const reach = new Set(plan.reach.map(item => item.id));
  if (input.keys.some(key => !reach.has(key.person))) return { status: "replan" };
  if (input.keys.some(key => !coversRoots(key.person, key.obligations, roots) || !obligationsBelong(key.person, key.obligations, owners))) return { status: "no-commit" };
  const keys = input.keys.map(({ person, open }) => ({ person, open, swept: false }));
  const obligations = nextObligations(id, input.token, input.keys.flatMap(key => key.obligations), "commit");
  const encoded = encodePolicyChangeDocument({ v: 1, space: head.space, incarnation: incarnationOf(head), changeId: id, kind: "start",
    base: intent.base, revision: intent.base, at: input.at, affected: keys.length, obligations, decisions: [], decisionsServed: true, unresolved: [], keys }, input.token);
  const changes = nameLaterEnds(state.changes, people);
  changes[changeKey(id)] = { kind: "start", revision: intent.base, document: encoded.locator, open: !finished(encoded.document) };
  return withState(head, { ...state, intents: without(state.intents, intentKey(id)), changes }, false, {}, { [encoded.name]: encoded.bytes });
}

export function admissionNeedsRoots(head: RegistrationHead): boolean {
  const state = stateOf(head);
  return state.start !== undefined && !state.start.done && !startEntry(state);
}

const openEnd = (_id: string, entry: PolicyChangeEntry): boolean => entry.open && entry.kind !== "cut";

export function admitMemberDocuments(head: RegistrationHead): string[] {
  return changeDocumentNames(stateOf(head), openEnd);
}

export function admitMember(head: RegistrationHead, documents: PolicyDocumentBytes, input: { person: string; fresh: string }, roots?: ActiveRoots): Built {
  const person = ownerKey(input.person), state = stateOf(head);
  if (activeMember(head, person)) return { status: "member" };
  const ends = readChanges(head, state, documents, openEnd); if (!Array.isArray(ends)) return ends;
  const open = ends.find(row => row.kind !== "cut" && row.keys.some(key => key.open && key.person === input.person));
  if (open) return { status: "open-key", changeId: open.changeId };
  if (admissionNeedsRoots(head) && (!roots || (roots.get(input.person)?.length ?? 0) > 0)) return { status: "old-access" };
  if (intervalAttempt(state, person)) return { status: "no-commit" };
  const fresh = text(input.fresh, ID32, "interval"), interval = state.start ? `${state.start.changeId}.${fresh}` : fresh;
  return withState(head, state, true, { members: { ...head.members, [person]: interval } });
}

export function commitMembershipEndDocuments(head: RegistrationHead, changeId: string): string[] {
  const intent = held(stateOf(head).intents, intentKey(changeId));
  return intent === undefined ? [] : [policyDocumentName(intent.changeId, intent.plan)];
}

export type EndResult =
  | { readonly principal: PolicyEntity; readonly kind: "obligations"; readonly obligations: readonly ObligationInput[] }
  | { readonly principal: PolicyEntity; readonly kind: "decision" }
  | { readonly principal: PolicyEntity; readonly kind: "unchanged" };

type EndKeyUpdate = { person: string; sweep?: readonly ObligationInput[]; swept?: true };
type ExtendEndInput = { changeId: string; token: string; results?: readonly EndResult[]; keys?: readonly EndKeyUpdate[] };

function laterThanKey(head: RegistrationHead, state: PolicyHeadState, entry: PolicyChangeEntry, person: string): boolean {
  return activeMember(head, ownerKey(person)) || entry.later === true || entry.kind === "start" && Object.values(state.changes)
    .some(row => row.kind === "end-membership" && row.person === person && compareEnds(row, entry) < 0);
}

function resolveEnd(document: EndChangeDocument, results: readonly EndResult[], token: string) {
  if (results.some(result => !document.unresolved.some(item => sameEntity(item, entity(result.principal))))
    || new Set(results.map(result => JSON.stringify(entity(result.principal)))).size !== results.length) return undefined;
  const obligations = [...document.obligations], decisions = [...document.decisions];
  for (const result of results) {
    if (result.kind === "obligations") {
      if (result.obligations.length === 0) return fail("an obligation result is empty");
      if (result.obligations.some(row => !sameEntity(entity(row.principal), entity(result.principal)))) return fail("an obligation result names another principal");
      obligations.push(...nextObligations(document.changeId, token, result.obligations, "resolution", obligations.length));
    }
    if (result.kind === "decision") decisions.push({ principal: entity(result.principal), from: "resolution" });
  }
  const unresolved = document.unresolved.filter(item => !results.some(result => sameEntity(item, entity(result.principal))));
  const { inputs, ...kept } = document;
  return { ...kept, obligations, decisions, decisionsServed: decisions.length === document.decisions.length && document.decisionsServed, unresolved,
    ...(unresolved.length > 0 ? { inputs: inputs ?? fail("remaining unresolved needs inputs") } : {}) };
}

function updateEndKey(key: EndKey, update: EndKeyUpdate, later: boolean, roots: ActiveRoots | undefined, owners: ObligationOwners | undefined): EndKey | undefined {
  if (update.sweep !== undefined && update.swept) return undefined;
  if (update.sweep !== undefined && (key.open || key.swept || later || !obligationsBelong(key.person, update.sweep, owners))) return undefined;
  if (!update.swept) return key;
  if (key.open || !later && (!roots || (roots.get(key.person)?.length ?? 0) > 0)) return undefined;
  return { ...key, swept: true };
}

function replaceEnd(head: RegistrationHead, state: PolicyHeadState, entry: PolicyChangeEntry, document: EndChangeDocument, token: string): Built {
  const encoded = encodePolicyChangeDocument(document, token), key = changeKey(document.changeId);
  return withState(head, { ...state, changes: { ...state.changes, [key]: { ...entry, document: encoded.locator, open: !finished(encoded.document) } } },
    false, {}, { [encoded.name]: encoded.bytes });
}

export function extendEnd(head: RegistrationHead, documents: PolicyDocumentBytes, input: ExtendEndInput, roots?: ActiveRoots, owners?: ObligationOwners): Built {
  const state = stateOf(head), id = text(input.changeId, ID32, "changeId"), entry = state.changes[changeKey(id)];
  if (!entry || entry.kind === "cut") return { status: "no-commit" };
  const all = readChanges(head, state, documents); if (!Array.isArray(all)) return all;
  const document = all.find(row => row.changeId === id);
  if (!document || document.kind === "cut") return fail("end document disappeared");
  const next = resolveEnd(document, input.results ?? [], input.token);
  if (!next) return { status: "no-commit" };
  const opened = next.obligations.slice(document.obligations.length), foreign = foreignRecord(all, opened);
  if (foreign) return foreign;
  const busy = new Set(opened.map(row => row.lifecycle));
  const keys = new Map(document.keys.map(key => [key.person, key])), seen = new Set<string>();
  for (const update of input.keys ?? []) {
    const key = keys.get(update.person);
    if (!key || seen.has(update.person)) return { status: "no-commit" };
    seen.add(update.person);
    const updated = updateEndKey(key, update, laterThanKey(head, state, entry, key.person), roots, owners);
    if (!updated) return { status: "no-commit" };
    keys.set(key.person, updated);
    const additions = nextObligations(id, input.token, update.sweep ?? [], "sweep", next.obligations.length);
    const foreignSweep = foreignRecord(all, additions); if (foreignSweep) return foreignSweep;
    for (const addition of additions) {
      if (busy.has(addition.lifecycle) || openRecord(all, addition.lifecycle) !== undefined) return { status: "no-commit" };
      busy.add(addition.lifecycle);
      next.obligations.push(addition);
    }
  }
  const updated = { ...next, keys: [...keys.values()] };
  return isDeepStrictEqual(updated, document) ? { status: "unchanged" } : replaceEnd(head, state, entry, updated, input.token);
}

export function closeKey(head: RegistrationHead, documents: PolicyDocumentBytes,
  input: { changeId: string; person: string; obligations: readonly ObligationInput[]; token: string }, roots: ActiveRoots, owners: ObligationOwners): Built {
  const state = stateOf(head), entry = state.changes[changeKey(input.changeId)];
  if (!entry?.open || entry.kind === "cut") return { status: "no-commit" };
  const all = readChanges(head, state, documents, openChange); if (!Array.isArray(all)) return all;
  const document = all.find(row => row.changeId === input.changeId);
  if (!document || document.kind === "cut") return fail("end document disappeared");
  const held = document.obligations.filter(row => row.mark.state !== "closed");
  if (!document.keys.some(key => key.person === input.person && key.open) || !obligationsBelong(input.person, input.obligations, owners)
    || !coversRoots(input.person, [...held, ...input.obligations], roots)) return { status: "no-commit" };
  const additions = nextObligations(input.changeId, input.token, input.obligations, "commit", document.obligations.length);
  const foreign = foreignRecord(all, additions); if (foreign) return foreign;
  const keys = document.keys.map(key => key.person === input.person ? { ...key, open: false } : key);
  return replaceEnd(head, state, entry, { ...document, keys, obligations: [...document.obligations, ...additions] }, input.token);
}

export function extendEndDocuments(head: RegistrationHead): string[] {
  return changeDocumentNames(stateOf(head), everyChange);
}

export const settleDocuments = extendEndDocuments;

export function policyHeadDocuments(head: RegistrationHead): string[] {
  const state = stateOf(head);
  return [...Object.values(state.intents).map(intent => policyDocumentName(intent.changeId, intent.plan)), ...changeDocumentNames(state, everyChange)];
}

export type ReplacementResult = { readonly lifecycle: string; readonly close: string };
type SettleInput = { token: string; runs: readonly PolicyLifecycleRun[]; servedRevision?: string; replaced?: readonly ReplacementResult[] };

function updateForSettlements(document: PolicyChangeDocument, runs: readonly PolicyLifecycleRun[], closing: ReadonlySet<string>, replacementAllowed: ReadonlySet<string>, replacements: readonly ReplacementResult[], close: string): PolicyChangeDocument {
  const obligations = document.obligations.map(obligation => {
    const run = runs.find(candidate => candidate.lifecycle === obligation.lifecycle && candidate.ids.includes(obligation.id));
    const storedMark = obligation.mark;
    if (storedMark.state === "closed" && storedMark.replacement === "allowed"
      && replacements.some(result => result.lifecycle === obligation.lifecycle && result.close === storedMark.close)) {
      return { ...obligation, mark: { ...storedMark, replacement: "made" as const } };
    }
    if (run === undefined || obligation.mark.state === "closed") return obligation;
    // A confirmed obligation has its answer. A later run on the lifecycle works for another change and cannot make it late.
    const targetMissed = obligation.mark.state === "open" ? run.missed.includes(obligation.id) : obligation.mark.targetMissed;
    const mark = closing.has(obligation.lifecycle)
      ? { state: "closed" as const, targetMissed, close, replacement: replacementAllowed.has(obligation.lifecycle) ? "allowed" as const : "refused" as const }
      : { state: "confirmed" as const, targetMissed };
    return { ...obligation, mark };
  });
  return parsePolicyChangeDocument({ ...document, obligations });
}

/** Takes finished runs, served decisions and replacements into the head. With nothing to take in, it still removes finished ends that may leave. */
export function settle(head: RegistrationHead, documents: PolicyDocumentBytes, input: SettleInput): Built {
  const state = stateOf(head), allDocuments = readChanges(head, state, documents); if (!Array.isArray(allDocuments)) return allDocuments;
  text(input.token, ID32, "token");
  if (allDocuments.some(document => document.obligations.some(row => {
    const mark = row.mark;
    return mark.state === "closed" && mark.close === input.token;
  }))) return { status: "restart" };
  const parsedRuns = input.runs.map(parsePolicyLifecycleRun), seen = new Set<string>();
  for (const parsedRun of parsedRuns) {
    if (seen.has(parsedRun.lifecycle)) return { status: "restart" }; seen.add(parsedRun.lifecycle);
    const record = openRecord(allDocuments, parsedRun.lifecycle);
    if (record !== undefined && "status" in record) return record;
    const own = allDocuments.flatMap(document => document.obligations).filter(row => row.lifecycle === parsedRun.lifecycle && parsedRun.ids.includes(row.id));
    if (record === undefined || parsedRun.step !== "complete" || parsedRun.ids.some(id => !record.ids.includes(id))
      || own.some(row => row.readSteps) && !parsedRun.readSteps) return { status: "restart" };
    const confirmed = allDocuments.flatMap(document => document.obligations).filter(row => row.lifecycle === parsedRun.lifecycle && row.mark.state === "confirmed").map(row => row.id);
    if (!confirmed.every(id => parsedRun.ids.includes(id))) return { status: "restart" };
  }
  const replacements = input.replaced ?? [];
  const replacementKeys = replacements.map(result => `${result.lifecycle}\u0000${result.close}`);
  if (new Set(replacementKeys).size !== replacementKeys.length) return { status: "restart" };
  for (const result of replacements) {
    const matching = allDocuments.flatMap(document => document.obligations).filter(row => {
      const mark = row.mark;
      return row.lifecycle === result.lifecycle && mark.state === "closed" && mark.close === result.close;
    });
    if (matching.length === 0 || matching.some(row => {
      const mark = row.mark;
      return mark.state === "closed" && mark.replacement === "refused";
    })) return { status: "restart" };
  }
  const servedRevision = input.servedRevision === undefined ? undefined : revision(input.servedRevision);
  if (servedRevision !== undefined && below(policyOf(head).revision, servedRevision)) return { status: "restart" };
  const closing = new Set(parsedRuns.flatMap(run => {
    const record = openRecord(allDocuments, run.lifecycle) ?? fail("settlement record disappeared");
    if ("status" in record) return [];
    return record.ids.length === run.ids.length && record.ids.every((id, index) => id === [...run.ids].sort()[index]) ? [run.lifecycle] : [];
  }));
  const replacementAllowed = new Set([...closing].filter(lifecycle => {
    const record = openRecord(allDocuments, lifecycle);
    return record !== undefined && !("status" in record) && record.replace;
  }));
  const nextDocuments: Record<string, Uint8Array> = {}, changes = { ...state.changes }, updatedDocuments: PolicyChangeDocument[] = [];
  for (const document of allDocuments) {
    let updated = updateForSettlements(document, parsedRuns, closing, replacementAllowed, replacements, input.token);
    if (servedRevision !== undefined && !below(servedRevision, updated.revision)) updated = parsePolicyChangeDocument({ ...updated, decisionsServed: true });
    const key = changeKey(updated.changeId), entry = changes[key] ?? fail("change disappeared");
    if (updated.kind !== "cut") updated = { ...updated, keys: updated.keys.map(row => !row.open && !row.swept && laterThanKey(head, state, entry, row.person)
      ? { ...row, swept: true } : row) };
    updatedDocuments.push(updated);
    if (isDeepStrictEqual(updated, document)) continue;
    const encoded = encodePolicyChangeDocument(updated, input.token);
    changes[key] = { ...entry, document: encoded.locator, open: !finished(updated) };
    nextDocuments[encoded.name] = encoded.bytes;
  }
  const pruned = pruneChanges({ ...state, changes }, updatedDocuments, state.changes);
  if ("status" in pruned) return pruned;
  if (isDeepStrictEqual(pruned.changes, state.changes)) return { status: "unchanged" };
  const referenced = new Set(changeDocumentNames(pruned, everyChange));
  return withState(head, pruned, false, {}, Object.fromEntries(Object.entries(nextDocuments).filter(([name]) => referenced.has(name))));
}

/** A change that was open before this step stays in it, with what it names. It can leave in a later step, once the stored head says it is closed. */
function pruneChanges(state: PolicyHeadState, documents: readonly PolicyChangeDocument[], before: PolicyHeadState["changes"]): PolicyHeadState | Unreadable {
  const needed = new Set(Object.entries(before).filter(([, row]) => row.open).map(([key]) => key.slice("policychange.".length)));
  for (const receipt of Object.values(state.receipts)) needed.add(receipt.ruleId);
  const finishedEnds = Object.entries(state.changes).filter(([, row]) => row.kind !== "cut" && !row.open).sort((a, b) => compareEnds(a[1], b[1]));
  for (const [key] of finishedEnds.slice(0, KEPT_FINISHED_ENDS)) needed.add(key.slice("policychange.".length));
  let changed = true;
  while (changed) {
    changed = false;
    for (const document of documents) {
      const entry = state.changes[changeKey(document.changeId)];
      if (entry?.open !== true && !needed.has(document.changeId)) continue;
      if (document.kind !== "cut") continue;
      for (const wait of document.waits.unresolved) if (!needed.has(wait.endId)) { needed.add(wait.endId); changed = true; }
      for (const wait of document.waits.records) for (const id of wait.ids) {
        const owner = documents.find(candidate => candidate.obligations.some(row => row.lifecycle === wait.lifecycle && row.id === id));
        if (owner === undefined) return { status: "unreadable", changeId: document.changeId };
        if (!needed.has(owner.changeId)) { needed.add(owner.changeId); changed = true; }
      }
    }
  }
  if ([...needed].some(changeId => held(state.changes, changeKey(changeId)) === undefined)) {
    const changeId = [...needed].find(id => held(state.changes, changeKey(id)) === undefined) ?? fail("needed change disappeared");
    return { status: "unreadable", changeId };
  }
  const changes = Object.fromEntries(Object.entries(state.changes).filter(([key, row]) => row.open || needed.has(key.slice("policychange.".length))));
  return { ...state, changes };
}

export function setStartedMark(head: RegistrationHead, changeId: string): Built {
  const state = stateOf(head);
  if (state.start) return { status: "started", changeId: state.start.changeId };
  const id = text(changeId, ID32, "start changeId");
  return mayMarkStart(head, state, id) ? withState(head, { ...state, start: { changeId: id } }, false) : { status: "no-commit" };
}

export function setForbidMarker(head: RegistrationHead): Built {
  const state = stateOf(head);
  if (!state.start?.done) return { status: "no-commit" };
  return state.forbidWrite ? { status: "unchanged" } : withState(head, { ...state, forbidWrite: true }, true);
}

function advanceOwners(head: RegistrationHead, owners: Record<string, true>): Built {
  const next: RegistrationHead & { policy?: unknown } = { ...head, owners: parseOwners(owners), policy: { ...policyOf(head), revision: nextPolicyRevision(policyOf(head).revision) } };
  return { status: "next", head: next, documents: {} };
}

export function setOwner(head: RegistrationHead, person: string): Built {
  const owners = head.owners === undefined ? {} : parseOwners(head.owners), key = ownerKey(person);
  return Object.hasOwn(owners, key) ? { status: "unchanged" } : advanceOwners(head, { ...owners, [key]: true });
}

export function clearOwner(head: RegistrationHead, person: string): Built {
  const owners = head.owners === undefined ? {} : parseOwners(head.owners), key = ownerKey(person);
  if (!Object.hasOwn(owners, key)) return { status: "unchanged" };
  const { [key]: _removed, ...rest } = owners;
  return advanceOwners(head, rest);
}
