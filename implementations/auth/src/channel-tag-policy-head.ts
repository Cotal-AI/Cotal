import { isDeepStrictEqual } from "node:util";
import { isDerivedOwner, parseAgentUid } from "@cotal-ai/core";
import type { AccessRule } from "./access-evaluator.js";
import { parseRule } from "./access-records.js";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { parsePolicyLifecycleRun, type PolicyLifecycleRun } from "./policy-lifecycle-run.js";
import {
  encodePolicyChangeDocument, openRecord, parsePolicyChangeDocument,
  readPolicyChangeDocument, readPolicyPlanDocument,
  type PolicyChangeDocument, type PolicyDocumentBytes, type PolicyDocumentLocator,
  type PolicyEntity, type PolicyObligation, type PolicyPlanDocument,
} from "./policy-change-document.js";

export const POLICY_HEAD_CAPS = { rules: 8, receipts: 8, reservations: 8, intents: 8, changes: 80, cuts: 64, owners: 16 } as const;
const MAX_REVISION_DIGITS = 20;

type CutAudit = { v: 1; seq: number; op: "write"; writer: PolicyEntity; at: number; before: null; after: AccessRule };
type CutRule = { rule: AccessRule; audit: CutAudit };
type CutReceipt = {
  v: 1; caller: PolicyEntity; requestId: string; inputDigest: string; target: string; ruleId: string; revision: string;
  changed: boolean; affected: number; at: number;
};
type Reservation = {
  v: 1; changeId: string; attempt: string; kind: "cut" | "end-membership"; receiptKey: string; base: string; deadline: number;
};
export type IntentChange = { kind: "cut"; rule: AccessRule } | { kind: "end-membership"; person: string };
type Intent = Reservation & { plan: PolicyDocumentLocator; change: IntentChange };
export type PolicyChangeEntry = {
  kind: "cut" | "end-membership"; revision: string; document: PolicyDocumentLocator; open: boolean; person?: string; later?: true;
};
export type PolicyHeadState = {
  forbidWrite?: true; started?: true;
  rules: Record<string, CutRule>;
  receipts: Record<string, CutReceipt>;
  reservations: Record<string, Reservation>;
  intents: Record<string, Intent>;
  changes: Record<string, PolicyChangeEntry>;
};

/** `full` stores nothing and removes nobody's access. A live membership-end writer needs a path that does not depend on available change-entry room. */
export type Built =
  | { status: "next"; head: RegistrationHead; documents: Readonly<Record<string, Uint8Array>> }
  | { status: "restart" | "replay" | "no-commit" | "unchanged" | "replan" | "full" }
  | { status: "unreadable"; changeId: string };

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ID32 = /^[0-9a-f]{32}$/;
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

function table<T>(value: unknown, maximum: number, parse: (key: string, row: unknown) => T): Record<string, T> {
  if (!object(value)) return fail("expected a table");
  const entries = Object.entries(value);
  if (entries.length > maximum) return fail(`a table holds at most ${maximum} records`);
  return Object.fromEntries(entries.map(([key, row]) => [key, parse(key, row)]));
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
  const row = exact(value, ["v", "changeId", "attempt", "kind", "receiptKey", "base", "deadline"]);
  if (row.v !== 1 || (row.kind !== "cut" && row.kind !== "end-membership")) return fail("reservation is malformed");
  const changeId = text(row.changeId, ID32, "changeId");
  const receipt = typeof row.receiptKey === "string" ? row.receiptKey : fail("receiptKey is malformed");
  if (row.kind === "cut") cutReceiptCaller(receipt);
  else if (receipt !== endKey(changeId)) return fail("an end receipt key is malformed");
  return { v: 1, changeId, attempt: text(row.attempt, REQUEST_ID, "attempt"), kind: row.kind, receiptKey: receipt,
    base: revision(row.base), deadline: positive(row.deadline, "deadline") };
}

function parseIntent(value: unknown): Intent {
  const row = exact(value, ["v", "changeId", "attempt", "kind", "receiptKey", "base", "deadline", "plan", "change"]);
  const reservation = parseReservation({ v: row.v, changeId: row.changeId, attempt: row.attempt, kind: row.kind, receiptKey: row.receiptKey, base: row.base, deadline: row.deadline });
  const change = exact(row.change, ["kind"], reservation.kind === "cut" ? ["rule"] : ["person"]);
  if (change.kind !== reservation.kind) return fail("intent change kind differs");
  const parsedChange: IntentChange = reservation.kind === "cut"
    ? { kind: "cut", rule: cutRule(change.rule) }
    : { kind: "end-membership", person: typeof change.person === "string" && isDerivedOwner(change.person) ? change.person : fail("person is malformed") };
  if (parsedChange.kind === "cut" && parsedChange.rule.id !== reservation.changeId) return fail("intent rule names another change");
  return { ...reservation, plan: locator(row.plan), change: parsedChange };
}

function parseChangeEntry(value: unknown): PolicyChangeEntry {
  const row = exact(value, ["kind", "revision", "document", "open"], ["person", "later"]);
  if (row.kind !== "cut" && row.kind !== "end-membership") return fail("change kind is malformed");
  if (row.kind === "cut" && (Object.hasOwn(row, "person") || Object.hasOwn(row, "later"))) return fail("a cut has no end fields");
  if (row.kind === "end-membership" && (typeof row.person !== "string" || !isDerivedOwner(row.person))) return fail("an end has a person");
  if (Object.hasOwn(row, "later") && row.later !== true) return fail("later is true or absent");
  if (row.kind === "cut") return { kind: "cut", revision: revision(row.revision), document: locator(row.document), open: flag(row.open, "open") };
  const person = typeof row.person === "string" && isDerivedOwner(row.person) ? row.person : fail("an end has a person");
  return { kind: "end-membership", revision: revision(row.revision), document: locator(row.document), open: flag(row.open, "open"), person,
    ...(row.later === true ? { later: true } : {}) };
}

function uniqueReceiptKeys(reservations: Record<string, Reservation>, intents: Record<string, Intent>): void {
  const rows = [...Object.values(reservations), ...Object.values(intents)];
  if (new Set(rows.map(row => row.receiptKey)).size !== rows.length) return fail("a receipt key names more than one open attempt");
}

function parseState(value: unknown): PolicyHeadState {
  const row = exact(value, ["rules", "receipts", "reservations", "intents", "changes"], ["forbidWrite", "started"]);
  for (const name of ["forbidWrite", "started"]) if (Object.hasOwn(row, name) && row[name] !== true) return fail(`${name} is malformed`);
  const state = {
    ...(row.forbidWrite === true ? { forbidWrite: true as const } : {}), ...(row.started === true ? { started: true as const } : {}),
    rules: table(row.rules, POLICY_HEAD_CAPS.rules, (key, entry) => { const parsed = parseRuleEntry(entry); return parsed.rule.id === key ? parsed : fail("rule key mismatch"); }),
    receipts: table(row.receipts, POLICY_HEAD_CAPS.receipts, (key, entry) => { const parsed = parseReceipt(entry); return receiptKey(parsed.caller, parsed.requestId) === key ? parsed : fail("receipt key mismatch"); }),
    reservations: table(row.reservations, POLICY_HEAD_CAPS.reservations, (key, entry) => { const parsed = parseReservation(entry); return reservationKey(parsed.changeId) === key ? parsed : fail("reservation key mismatch"); }),
    intents: table(row.intents, POLICY_HEAD_CAPS.intents, (key, entry) => { const parsed = parseIntent(entry); return intentKey(parsed.changeId) === key ? parsed : fail("intent key mismatch"); }),
    changes: table(row.changes, POLICY_HEAD_CAPS.changes, (key, entry) => { const id = key.startsWith("policychange.") ? key.slice("policychange.".length) : ""; text(id, ID32, "change key"); return parseChangeEntry(entry); }),
  };
  uniqueReceiptKeys(state.reservations, state.intents);
  return state;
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

const emptyState = (): PolicyHeadState => ({ rules: {}, receipts: {}, reservations: {}, intents: {}, changes: {} });
const stateOf = (head: RegistrationHead): PolicyHeadState => head.cut === undefined ? emptyState() : parseState(head.cut);
const held = <T>(rows: Record<string, T>, key: string): T | undefined => Object.hasOwn(rows, key) ? rows[key] : undefined;
const incarnationOf = (head: RegistrationHead): string => {
  const value: unknown = "incarnation" in head ? head.incarnation : undefined;
  return typeof value === "string" && value.length > 0 ? value : fail("head incarnation is malformed");
};

type Patch = Partial<Pick<RegistrationHead, "cut" | "owners" | "members" | "auditSeq">>;

function withState(head: RegistrationHead, state: PolicyHeadState, raise: boolean, patch: Patch = {}, documents: Readonly<Record<string, Uint8Array>> = {}): Built {
  const next: RegistrationHead & { policy?: unknown } = { ...head, ...patch, cut: parseState(state) };
  if (raise) next.policy = { ...policyOf(head), revision: nextPolicyRevision(policyOf(head).revision) };
  return { status: "next", head: next, documents };
}

/** Reserves one attempt. A reservation authorizes its writer but fences and commits nothing. */
export function reserveChange(head: RegistrationHead, value: unknown): Built {
  const state = stateOf(head), reservation = parseReservation(value), key = reservationKey(reservation.changeId);
  if (reservation.base !== policyOf(head).revision) return { status: "restart" };
  if (held(state.receipts, reservation.receiptKey) !== undefined) return { status: "replay" };
  const stored = held(state.reservations, key);
  const atReceipt = [...Object.values(state.reservations), ...Object.values(state.intents)].find(row => row.receiptKey === reservation.receiptKey);
  if (atReceipt !== undefined && atReceipt.changeId !== reservation.changeId && atReceipt.attempt === reservation.attempt) return { status: "no-commit" };
  if (atReceipt !== undefined && (atReceipt.changeId !== reservation.changeId || atReceipt.attempt !== reservation.attempt)) return { status: "replay" };
  const oldIntent = held(state.intents, intentKey(reservation.changeId));
  if (oldIntent !== undefined || stored !== undefined && stored.attempt !== reservation.attempt) return { status: "replay" };
  if (Object.values(state.rules).some(row => row.rule.id === reservation.changeId)
    || Object.values(state.receipts).some(row => row.ruleId === reservation.changeId)
    || held(state.changes, changeKey(reservation.changeId)) !== undefined) return { status: "replay" };
  if (stored !== undefined) {
    if (isDeepStrictEqual(stored, reservation)) return { status: "unchanged" };
    if (stored.receiptKey !== reservation.receiptKey || stored.kind !== reservation.kind) return { status: "replay" };
    return withState(head, { ...state, reservations: { ...state.reservations, [key]: reservation } }, false);
  }
  if (Object.keys(state.reservations).length >= POLICY_HEAD_CAPS.reservations) return { status: "full" };
  return withState(head, { ...state, reservations: { ...state.reservations, [key]: reservation } }, false);
}

/** Installs a stored plan and removes the same attempt's reservation in one head. */
export function installIntent(head: RegistrationHead, documents: PolicyDocumentBytes, input: { changeId: string; attempt: string; plan: PolicyDocumentLocator; change: IntentChange }): Built {
  const state = stateOf(head), id = text(input.changeId, ID32, "changeId"), key = reservationKey(id), own = held(state.reservations, key), old = held(state.intents, intentKey(id));
  const authority = own ?? old;
  if (authority === undefined || authority.attempt !== input.attempt) return { status: "no-commit" };
  const base = policyOf(head).revision;
  const read = readPolicyPlanDocument(documents, locator(input.plan), { space: head.space, incarnation: incarnationOf(head), changeId: id, kind: authority.kind, revision: base });
  if (read.status === "unreadable") return read;
  if (old !== undefined && !isDeepStrictEqual(old.change, input.change)) return { status: "no-commit" };
  const intent = parseIntent({ ...authority, base, plan: locator(input.plan), change: input.change });
  if (old !== undefined && isDeepStrictEqual(old, intent)) return { status: "unchanged" };
  if (old === undefined && Object.keys(state.intents).length >= POLICY_HEAD_CAPS.intents) return { status: "full" };
  const { [key]: _removed, ...reservations } = state.reservations;
  return withState(head, { ...state, reservations, intents: { ...state.intents, [intentKey(id)]: intent } }, false);
}

function openDocuments(head: RegistrationHead, state: PolicyHeadState, documents: PolicyDocumentBytes): PolicyChangeDocument[] | { status: "unreadable"; changeId: string } {
  const found: PolicyChangeDocument[] = [];
  for (const [key, entry] of Object.entries(state.changes)) {
    if (!entry.open) continue;
    const changeId = key.slice("policychange.".length);
    const read = readPolicyChangeDocument(documents, entry.document, { space: head.space, incarnation: incarnationOf(head), changeId, kind: entry.kind, revision: entry.revision });
    if (read.status === "unreadable") return read;
    found.push(read.document);
  }
  return found;
}

function intentPlan(head: RegistrationHead, documents: PolicyDocumentBytes, intent: Intent): PolicyPlanDocument | { status: "unreadable"; changeId: string } {
  const read = readPolicyPlanDocument(documents, intent.plan, { space: head.space, incarnation: incarnationOf(head), changeId: intent.changeId, kind: intent.kind, revision: intent.base });
  return read.status === "read" ? read.document : read;
}

function allDocumentsFor(state: PolicyHeadState, documents: PolicyDocumentBytes, head: RegistrationHead, except?: string): PolicyChangeDocument[] | { status: "unreadable"; changeId: string } {
  const found: PolicyChangeDocument[] = [];
  for (const [key, entry] of Object.entries(state.changes)) {
    const changeId = key.slice("policychange.".length);
    if (changeId === except) continue;
    const read = readPolicyChangeDocument(documents, entry.document,
      { space: head.space, incarnation: incarnationOf(head), changeId, kind: entry.kind, revision: entry.revision });
    if (read.status === "unreadable") return read;
    found.push(read.document);
  }
  return found;
}

type ObligationInput = Omit<PolicyObligation, "id" | "mark" | "from">;
type DecisionInput = PolicyEntity;

function nextObligations(token: string, value: readonly ObligationInput[], from: PolicyObligation["from"]): PolicyObligation[] {
  text(token, ID32, "token");
  return value.map((item, index) => ({ ...item, id: `${token}.${index + 1}`, from, mark: { state: "open" } }));
}

function finished(document: PolicyChangeDocument): boolean {
  return document.obligations.every(row => row.mark.state === "closed") && document.unresolved.length === 0
    && document.decisionsServed && (document.kind === "cut" || document.swept);
}

function waitSnapshot(documents: readonly PolicyChangeDocument[]): { records: { lifecycle: string; ids: string[] }[]; unresolved: { endId: string; principal: PolicyEntity }[] } {
  const lifecycles = [...new Set(documents.flatMap(document => document.obligations.filter(row => row.mark.state !== "closed").map(row => row.lifecycle)))];
  return {
    records: lifecycles.map(uid => ({ lifecycle: uid, ids: documents.flatMap(document => document.obligations.filter(row => row.lifecycle === uid && row.mark.state !== "closed").map(row => row.id)).sort() })),
    unresolved: documents.flatMap(document => document.kind === "end-membership" ? document.unresolved.map(principal => ({ endId: document.changeId, principal })) : []),
  };
}

function unreadableContribution(documents: readonly PolicyChangeDocument[], obligations: readonly PolicyObligation[]): { status: "unreadable"; changeId: string } | undefined {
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

function admitted(head: RegistrationHead, state: PolicyHeadState, changeId: string, attempt: string): Intent | "restart" | "no-commit" {
  const intent = held(state.intents, intentKey(changeId));
  if (intent === undefined || intent.attempt !== attempt) return "no-commit";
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
  if (typeof intent === "string") return { status: intent };
  if (intent.kind !== "cut") return { status: "no-commit" };
  const entry = parseRuleEntry({ rule: input.rule, audit: input.audit }), receipt = parseReceipt(input.receipt), caller = cutReceiptCaller(intent.receiptKey);
  if (![receipt.caller, authorOf(entry.rule), entry.audit.writer].every(who => sameEntity(who, caller))) return fail("one identity must be the caller, receipt caller, rule author and audit writer");
  const key = receiptKey(receipt.caller, receipt.requestId), next = nextPolicyRevision(intent.base), auditSeq = (head.auditSeq ?? 0) + 1;
  if (held(state.receipts, key) !== undefined || intent.receiptKey !== key) return { status: "no-commit" };
  if (intent.change.kind !== "cut" || !isDeepStrictEqual(entry.rule, intent.change.rule)
    || entry.rule.id !== id || receipt.ruleId !== id || receipt.target !== targetOf(entry.rule) || receipt.revision !== next || entry.audit.seq !== auditSeq) return fail("cut commit is inconsistent");
  const plan = intentPlan(head, documents, intent); if ("status" in plan) return plan;
  if (!sameEntities(plan.altered, input.altered.map(entity))) return { status: "replan" };
  if (Object.keys(state.changes).length >= POLICY_HEAD_CAPS.cuts || Object.keys(state.rules).length >= POLICY_HEAD_CAPS.rules
    || Object.keys(state.receipts).length >= POLICY_HEAD_CAPS.receipts) return { status: "full" };
  const open = openDocuments(head, state, documents); if (!Array.isArray(open)) return open;
  const obligations = nextObligations(input.token, input.obligations, "commit"), decisions = input.decisions.map(principal => ({ principal: entity(principal), from: "commit" as const })), altered = plan.altered;
  if ([...obligations.map(row => row.principal), ...decisions.map(row => row.principal)].some(principal => !altered.some(item => sameEntity(item, principal)))) return fail("a cut result is not altered");
  const ambiguous = unreadableContribution(open, obligations); if (ambiguous !== undefined) return ambiguous;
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
  unresolved: readonly PolicyEntity[]; inputs?: PolicyDocumentLocator; token: string; at: number;
};

export function commitMembershipEnd(head: RegistrationHead, documents: PolicyDocumentBytes, input: EndCommit): Built {
  const state = stateOf(head), id = text(input.changeId, ID32, "changeId"), intent = admitted(head, state, id, input.attempt);
  if (typeof intent === "string") return { status: intent };
  if (intent.kind !== "end-membership") return { status: "no-commit" };
  if (intent.change.kind !== "end-membership") return { status: "no-commit" };
  if (Object.keys(state.changes).length >= POLICY_HEAD_CAPS.changes) return { status: "full" };
  const plan = intentPlan(head, documents, intent); if ("status" in plan) return plan;
  if (!sameEntities(plan.altered, input.altered.map(entity)) || !sameEntities(plan.unresolved, input.unresolved.map(entity))) return { status: "replan" };
  const person = intent.change.person, next = nextPolicyRevision(intent.base);
  const obligations = nextObligations(input.token, input.obligations, "commit"), decisions = input.decisions.map(principal => ({ principal: entity(principal), from: "commit" as const }));
  if ([...obligations.map(row => row.principal), ...decisions.map(row => row.principal)].some(principal => !plan.altered.some(item => sameEntity(item, principal)))) {
    return fail("an end result is not altered");
  }
  if (obligations.some(row => row.principal.kind === "person" && row.principal.id === person ? row.replace || !row.readSteps : plan.reach.some(reached => sameEntity(reached, row.principal)) && (row.replace || !row.readSteps))) return fail("ended reach obligations do not replace and need read steps");
  // A membership-end commit reads only its intent plan. Damage in another change cannot keep the person a member.
  const encoded = encodePolicyChangeDocument({ v: 1, space: head.space, incarnation: incarnationOf(head), changeId: id, kind: "end-membership", base: intent.base,
    revision: next, at: positive(input.at, "at"), affected: plan.altered.length, obligations, decisions, decisionsServed: decisions.length === 0,
    unresolved: input.unresolved, ...(input.unresolved.length > 0 ? { inputs: input.inputs ?? fail("unresolved end needs inputs") } : {}), person, swept: false }, input.token);
  const changes = Object.fromEntries(Object.entries(state.changes).map(([key, row]) => [key, row.kind === "end-membership" && row.person === person && row.open ? { ...row, later: true as const } : row]));
  const { [intentKey(id)]: _removed, ...intents } = state.intents;
  const memberKey = ownerKey(person), recorded = Object.hasOwn(head.members, memberKey) && head.members[memberKey] !== null;
  return withState(head, { ...state, intents, changes: { ...changes, [changeKey(id)]: { kind: "end-membership", revision: next, document: encoded.locator, open: !finished(encoded.document), person } } },
    true, recorded ? { members: { ...head.members, [memberKey]: null } } : {}, { [encoded.name]: encoded.bytes });
}

export type EndResult =
  | { readonly principal: PolicyEntity; readonly kind: "obligations"; readonly obligations: readonly ObligationInput[] }
  | { readonly principal: PolicyEntity; readonly kind: "decision" }
  | { readonly principal: PolicyEntity; readonly kind: "unchanged" };

type ExtendEndInput = { changeId: string; token: string; results?: readonly EndResult[]; sweep?: readonly ObligationInput[]; swept?: true };

export function extendEnd(head: RegistrationHead, documents: PolicyDocumentBytes, input: ExtendEndInput): Built {
  const state = stateOf(head), id = text(input.changeId, ID32, "changeId"), entry = held(state.changes, changeKey(id));
  if (entry === undefined || entry.kind !== "end-membership") return { status: "no-commit" };
  const read = readPolicyChangeDocument(documents, entry.document, { space: head.space, incarnation: incarnationOf(head), changeId: id, kind: entry.kind, revision: entry.revision });
  if (read.status === "unreadable") return read;
  if (read.document.kind !== "end-membership") return fail("end entry names a cut");
  if (input.sweep !== undefined && input.swept === true) return { status: "no-commit" };
  if (input.sweep !== undefined && input.sweep.length > 0 && read.document.swept) return { status: "no-commit" };
  let document = read.document;
  const results = input.results ?? [];
  if (results.some(result => !document.unresolved.some(item => sameEntity(item, entity(result.principal))))
    || new Set(results.map(result => JSON.stringify(entity(result.principal)))).size !== results.length) return { status: "no-commit" };
  const obligations = [...document.obligations], decisions = [...document.decisions];
  let nextNumber = obligations.length;
  for (const result of results) {
    if (result.kind === "obligations") {
      if (result.obligations.length === 0) return fail("an obligation result is empty");
      if (result.obligations.some(row => !sameEntity(entity(row.principal), entity(result.principal)))) return fail("an obligation result names another principal");
      const additions = nextObligations(input.token, result.obligations, "resolution").map(row => ({ ...row, id: `${input.token}.${++nextNumber}` }));
      obligations.push(...additions);
    }
    if (result.kind === "decision") decisions.push({ principal: entity(result.principal), from: "resolution" });
  }
  const unresolved = document.unresolved.filter(item => !results.some(result => sameEntity(item, entity(result.principal))));
  const otherDocuments = allDocumentsFor(state, documents, head, id);
  if (!Array.isArray(otherDocuments)) return otherDocuments;
  const resultObligations = obligations.slice(document.obligations.length);
  const ambiguousResult = unreadableContribution([...otherDocuments, document], resultObligations);
  if (ambiguousResult !== undefined) return ambiguousResult;
  if (input.sweep !== undefined && input.sweep.length > 0) {
    const membership = head.members[ownerKey(document.person)];
    if (entry.later === true || typeof membership === "string" && membership.length > 0) return { status: "no-commit" };
    const all = openDocuments(head, state, documents); if (!Array.isArray(all)) return all;
    const resultLifecycles = new Set(obligations.slice(document.obligations.length).map(row => row.lifecycle));
    if (new Set(input.sweep.map(row => row.lifecycle)).size !== input.sweep.length || input.sweep.some(row => resultLifecycles.has(row.lifecycle))) return { status: "no-commit" };
    for (const sweep of input.sweep) {
      const record = openRecord(all, sweep.lifecycle);
      if (record !== undefined && "status" in record) return record;
      if (record !== undefined && !sameEntity(record.principal, entity(sweep.principal))) {
        const owner = all.find(candidate => candidate.obligations.some(row => row.lifecycle === sweep.lifecycle && row.mark.state !== "closed"));
        return { status: "unreadable", changeId: owner?.changeId ?? fail("record has no change") };
      }
      if (record !== undefined || sweep.replace || !sweep.readSteps) return { status: "no-commit" };
    }
    for (const addition of nextObligations(input.token, input.sweep, "sweep")) obligations.push({ ...addition, id: `${input.token}.${++nextNumber}` });
  }
  const swept = input.swept === true ? true : document.swept;
  const withoutInputs = { ...document };
  Reflect.deleteProperty(withoutInputs, "inputs");
  const parsed = parsePolicyChangeDocument({ ...withoutInputs, obligations, decisions, decisionsServed: decisions.length > document.decisions.length ? false : document.decisionsServed, unresolved,
    ...(unresolved.length > 0 ? { inputs: document.inputs ?? fail("remaining unresolved needs inputs") } : {}), swept });
  if (parsed.kind !== "end-membership") return fail("end update became a cut");
  document = parsed;
  if (isDeepStrictEqual(document, read.document)) return { status: "unchanged" };
  const encoded = encodePolicyChangeDocument(document, input.token), retained = otherDocuments;
  const changes = { ...state.changes, [changeKey(id)]: { ...entry, document: encoded.locator, open: !finished(encoded.document) } };
  const nextDocuments = { [encoded.name]: encoded.bytes };
  const pruned = pruneChanges({ ...state, changes }, [...retained, encoded.document]);
  if ("status" in pruned) return pruned;
  return withState(head, pruned, false, {}, nextDocuments);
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
    const mark = closing.has(obligation.lifecycle)
      ? { state: "closed" as const, targetMissed: obligation.mark.state === "open" ? run.missed.includes(obligation.id) : obligation.mark.targetMissed || run.missed.includes(obligation.id),
          close, replacement: replacementAllowed.has(obligation.lifecycle) ? "allowed" as const : "refused" as const }
      : { state: "confirmed" as const, targetMissed: obligation.mark.state === "open" ? run.missed.includes(obligation.id) : obligation.mark.targetMissed || run.missed.includes(obligation.id) };
    return { ...obligation, mark };
  });
  return parsePolicyChangeDocument({ ...document, obligations });
}

export function settle(head: RegistrationHead, documents: PolicyDocumentBytes, input: SettleInput): Built {
  const state = stateOf(head), open = openDocuments(head, state, documents); if (!Array.isArray(open)) return open;
  text(input.token, ID32, "token");
  const allDocuments: PolicyChangeDocument[] = [];
  for (const [key, entry] of Object.entries(state.changes)) {
    const changeId = key.slice("policychange.".length), read = readPolicyChangeDocument(documents, entry.document,
      { space: head.space, incarnation: incarnationOf(head), changeId, kind: entry.kind, revision: entry.revision });
    if (read.status === "unreadable") return read;
    allDocuments.push(read.document);
  }
  if (allDocuments.some(document => document.obligations.some(row => {
    const mark = row.mark;
    return mark.state === "closed" && mark.close === input.token;
  }))) return { status: "restart" };
  const parsedRuns = input.runs.map(parsePolicyLifecycleRun), seen = new Set<string>();
  for (const parsedRun of parsedRuns) {
    if (seen.has(parsedRun.lifecycle)) return { status: "restart" }; seen.add(parsedRun.lifecycle);
    const record = openRecord(open, parsedRun.lifecycle);
    if (record !== undefined && "status" in record) return record;
    const own = open.flatMap(document => document.obligations).filter(row => parsedRun.ids.includes(row.id));
    if (record === undefined || parsedRun.step !== "complete" || parsedRun.ids.some(id => !record.ids.includes(id))
      || own.some(row => row.readSteps) && !parsedRun.readSteps) return { status: "restart" };
    const confirmed = open.flatMap(document => document.obligations).filter(row => row.lifecycle === parsedRun.lifecycle && row.mark.state === "confirmed").map(row => row.id);
    if (!confirmed.every(id => parsedRun.ids.includes(id))) return { status: "restart" };
  }
  const replacements = input.replaced ?? [];
  const replacementKeys = replacements.map(result => `${result.lifecycle}\u0000${result.close}`);
  if (new Set(replacementKeys).size !== replacementKeys.length) return { status: "restart" };
  for (const result of replacements) {
    openRecord([], result.lifecycle);
    text(result.close, ID32, "close");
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
  if (input.runs.length === 0 && servedRevision === undefined && replacements.length === 0) return { status: "unchanged" };
  const closing = new Set(parsedRuns.flatMap(run => {
    const record = openRecord(open, run.lifecycle) ?? fail("settlement record disappeared");
    if ("status" in record) return [];
    return record.ids.length === run.ids.length && record.ids.every((id, index) => id === [...run.ids].sort()[index]) ? [run.lifecycle] : [];
  }));
  const replacementAllowed = new Set([...closing].filter(lifecycle => {
    const record = openRecord(open, lifecycle);
    return record !== undefined && !("status" in record) && record.replace;
  }));
  const nextDocuments: Record<string, Uint8Array> = {}, changes = { ...state.changes };
  for (const document of allDocuments) {
    let updated = updateForSettlements(document, parsedRuns, closing, replacementAllowed, replacements, input.token);
    if (servedRevision !== undefined && !below(servedRevision, updated.revision)) updated = parsePolicyChangeDocument({ ...updated, decisionsServed: true });
    if (isDeepStrictEqual(updated, document)) continue;
    const encoded = encodePolicyChangeDocument(updated, input.token), key = changeKey(updated.changeId), entry = changes[key] ?? fail("change disappeared");
    changes[key] = { ...entry, document: encoded.locator, open: !finished(updated) };
    nextDocuments[encoded.name] = encoded.bytes;
  }
  if (Object.keys(nextDocuments).length === 0) return { status: "unchanged" };
  const pruned = pruneChanges({ ...state, changes }, allDocuments);
  if ("status" in pruned) return pruned;
  return withState(head, pruned, false, {}, nextDocuments);
}

function pruneChanges(state: PolicyHeadState, documents: readonly PolicyChangeDocument[]): PolicyHeadState | { status: "unreadable"; changeId: string } {
  const needed = new Set<string>();
  for (const receipt of Object.values(state.receipts)) needed.add(receipt.ruleId);
  const finishedEnds = Object.entries(state.changes).filter(([, row]) => row.kind === "end-membership" && !row.open).sort((a, b) => BigInt(a[1].revision) < BigInt(b[1].revision) ? 1 : -1);
  for (const [key] of finishedEnds.slice(0, 8)) needed.add(key.slice("policychange.".length));
  let changed = true;
  while (changed) {
    changed = false;
    for (const document of documents) {
      const entry = state.changes[changeKey(document.changeId)];
      if (entry?.open !== true && !needed.has(document.changeId)) continue;
      if (document.kind !== "cut") continue;
      for (const wait of document.waits.unresolved) if (!needed.has(wait.endId)) { needed.add(wait.endId); changed = true; }
      for (const wait of document.waits.records) for (const id of wait.ids) {
        const owner = documents.find(candidate => candidate.obligations.some(row => row.id === id));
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

export function setStartedMark(head: RegistrationHead): Built {
  const state = stateOf(head); return state.started ? { status: "unchanged" } : withState(head, { ...state, started: true }, false);
}

export function setForbidMarker(head: RegistrationHead): Built {
  const state = stateOf(head); return state.forbidWrite ? { status: "unchanged" } : withState(head, { ...state, forbidWrite: true }, true);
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
