import { isDeepStrictEqual } from "node:util";
import { assertLifecycleToken, isDerivedOwner, parseAgentUid } from "@cotal-ai/core";
import type { AccessRule } from "./access-evaluator.js";
import { parseRule } from "./access-records.js";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { positiveInteger } from "./tag-store-records.js";

/**
 * Counts a head may hold. A table past its count is refused whole. With every table at its count and every field at its longest legal value,
 * including 4096-character channels, the cut fields stay within one 262144-byte record; the rest of the head is not bounded here.
 */
export const POLICY_HEAD_CAPS = { rules: 8, receipts: 8, intents: 4, enforce: 8, ends: 8, owners: 16, list: 8 } as const;
const MAX_REVISION_DIGITS = 20;

type Entity = { kind: "person" | "agent"; id: string };
type Step = "revoke" | "evict" | "purge" | "complete";
type CutAudit = { v: 1; seq: number; op: "write"; writer: Entity; at: number; before: null; after: AccessRule };
type CutRule = { rule: AccessRule; audit: CutAudit };
type CutReceipt = {
  v: 1; caller: Entity; requestId: string; inputDigest: string; target: string; ruleId: string; revision: string; changed: boolean;
  affected: number; reissued: number; lifecycles: string[]; decisionOnly: Entity[]; waitsFor: string[]; at: number;
};
type CutIntent = {
  v: 1; cutId: string; attempt: string; expiresAt: number; receiptKey: string; baseRevision: string;
  change: { kind: "cut"; rule: AccessRule } | { kind: "end-membership"; person: string };
  principals: Entity[]; reach: Entity[]; unresolved?: Entity[]; at: number;
};
export type Enforcement = {
  v: 1; principal: Entity; targetRevision: string; enforcedRevision: string; holders: string[]; targets: string[];
  superseded: string[]; replace: boolean; readNarrowed: boolean; ackAt: number | null; step: Step;
};
type EndRecord = {
  v: 1; endId: string; person: string; baseRevision: string; revision: string; lifecycles: string[]; decisionOnly: Entity[];
  waitsFor: string[]; swept: boolean; at: number; unresolved?: Entity[];
  /** Digest of both revisions' comparison inputs, which the end's writer stored durably before commit and keeps until every unresolved principal is resolved. */
  inputs?: string;
};
export type PolicyHeadState = {
  forbidWrite?: true; started?: true;
  rules: Record<string, CutRule>; receipts: Record<string, CutReceipt>; intents: Record<string, CutIntent>;
  enforce: Record<string, Enforcement>; ends: Record<string, EndRecord>;
};

/** `next` carries the successor head; every other status leaves the head as it was. */
export type Built = { status: "next"; head: RegistrationHead } | { status: "restart" | "replay" | "no-commit" | "unchanged" };

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ID32 = /^[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const CREDENTIAL = /^sha256-[0-9a-f]{64}$/;
const STEPS: readonly Step[] = ["revoke", "evict", "purge", "complete"];

const fail = (what: string): never => { throw new Error(`policy-head: ${what}`); };
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function exact(raw: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isObject(raw)) return fail("expected an object");
  const keys = Object.keys(raw);
  if (!required.every(key => keys.includes(key)) || !keys.every(key => required.includes(key) || optional.includes(key)))
    return fail(`expected the fields ${required.join(", ")}`);
  return raw;
}

const matches = (value: unknown, pattern: RegExp, what: string): string => typeof value === "string" && pattern.test(value) ? value : fail(`${what} is malformed`);
const positive = (value: unknown, what: string): number => positiveInteger(value) ? value : fail(`${what}: expected a positive safe integer`);
const count = (value: unknown, what: string): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail(`${what}: expected a count`);
const flag = (value: unknown, what: string): boolean => typeof value === "boolean" ? value : fail(`${what}: expected a boolean`);
const revision = (value: unknown): string => isTagPolicyRevision(value) && value.length <= MAX_REVISION_DIGITS ? value
  : fail(`a revision is a decimal string without leading zeros of at most ${MAX_REVISION_DIGITS} digits`);
const below = (earlier: string, later: string): boolean => BigInt(earlier) < BigInt(later);

function personKey(value: unknown): string {
  return typeof value === "string" && isDerivedOwner(value) ? value : fail("expected a u_ person key");
}

function agentUid(value: unknown): string {
  try { return parseAgentUid(value); }
  catch (cause) { throw new Error("policy-head: expected an ag_ agent ID", { cause }); }
}

function lifecycle(value: unknown): string {
  if (typeof value !== "string") return fail("expected a lifecycle uid");
  try { return assertLifecycleToken(value); }
  catch (cause) { throw new Error("policy-head: expected a lifecycle uid", { cause }); }
}

function entity(raw: unknown): Entity {
  const o = exact(raw, ["kind", "id"]);
  if (o.kind === "person") return { kind: "person", id: personKey(o.id) };
  if (o.kind === "agent") return { kind: "agent", id: agentUid(o.id) };
  return fail("an entity is a person or an agent");
}

function list<T>(raw: unknown, parse: (value: unknown) => T): T[] {
  if (!Array.isArray(raw) || raw.length > POLICY_HEAD_CAPS.list) return fail(`expected at most ${POLICY_HEAD_CAPS.list} entries`);
  const out = raw.map(parse);
  if (new Set(out.map(item => JSON.stringify(item))).size !== out.length) return fail("entries must be distinct");
  return out;
}

function unresolved(raw: Record<string, unknown>, person: string): Entity[] | undefined {
  if (!Object.hasOwn(raw, "unresolved")) return undefined;
  const names = list(raw.unresolved, entity);
  if (names.length === 0) return fail("unresolved is absent rather than empty");
  if (names.some(name => name.kind === "person" && name.id === person)) return fail("a membership end never leaves its own person unresolved");
  return names;
}

export const receiptKey = (caller: Entity, requestId: string): string => {
  const { kind, id } = entity(caller);
  return `cutreq.${kind}.${id}.${matches(requestId, REQUEST_ID, "requestId")}`;
};
const CUT_KEY = /^cutreq\.(person|agent)\.([^.]+)\.([A-Za-z0-9_-]{1,64})$/;

/** The caller a cut receipt key names, read with the entity grammar that `receiptKey` builds it from. */
function cutCaller(key: string): Entity {
  const found = CUT_KEY.exec(key);
  if (found === null) return fail("a cut receipt key is cutreq.<kind>.<id>.<requestId>");
  const caller = entity({ kind: found[1], id: found[2] });
  return receiptKey(caller, matches(found[3], REQUEST_ID, "requestId")) === key ? caller : fail("a cut receipt key is the one its caller and request id build");
}

export const intentKey = (cutId: string): string => `cutintent.${matches(cutId, ID32, "cutId")}`;
export const enforceKey = (lifecycleUid: string): string => `enforce.${lifecycle(lifecycleUid)}`;
export const endKey = (endId: string): string => `memberend.${matches(endId, ID32, "endId")}`;
export const ownerKey = (person: string): string => JSON.stringify(personKey(person));

function targetOf(rule: AccessRule): string {
  const { who } = rule;
  return who.kind === "agent" && "id" in who && typeof who.id === "string" ? who.id : fail("a stored rule names one agent by its ID");
}

function cutRuleBody(raw: unknown): AccessRule {
  const rule = parseRule(raw);
  if (!isDeepStrictEqual(rule, raw) || rule.effect !== "may-not") return fail("a stored rule is a forbid in its closed form");
  targetOf(rule);
  return rule;
}

function parseAudit(raw: unknown): CutAudit {
  const o = exact(raw, ["v", "seq", "op", "writer", "at", "before", "after"]);
  if (o.v !== 1 || o.op !== "write" || o.before !== null) return fail("an audit entry is a creation");
  return { v: 1, seq: positive(o.seq, "seq"), op: "write", writer: entity(o.writer), at: positive(o.at, "at"), before: null, after: cutRuleBody(o.after) };
}

function parseCutRule(raw: unknown): CutRule {
  const o = exact(raw, ["rule", "audit"]);
  const rule = cutRuleBody(o.rule), audit = parseAudit(o.audit);
  return isDeepStrictEqual(audit.after, rule) ? { rule, audit } : fail("the audit entry names another rule");
}

function parseReceipt(raw: unknown): CutReceipt {
  const o = exact(raw, ["v", "caller", "requestId", "inputDigest", "target", "ruleId", "revision", "changed", "affected", "reissued",
    "lifecycles", "decisionOnly", "waitsFor", "at"]);
  if (o.v !== 1) return fail("a receipt is v 1");
  return { v: 1, caller: entity(o.caller), requestId: matches(o.requestId, REQUEST_ID, "requestId"), inputDigest: matches(o.inputDigest, DIGEST, "inputDigest"),
    target: agentUid(o.target), ruleId: matches(o.ruleId, ID32, "ruleId"), revision: revision(o.revision), changed: flag(o.changed, "changed"),
    affected: count(o.affected, "affected"), reissued: count(o.reissued, "reissued"), lifecycles: list(o.lifecycles, lifecycle),
    decisionOnly: list(o.decisionOnly, entity), waitsFor: list(o.waitsFor, lifecycle), at: positive(o.at, "at") };
}

function parseChange(raw: unknown): CutIntent["change"] {
  const kind = isObject(raw) ? raw.kind : undefined;
  if (kind === "cut") return { kind, rule: cutRuleBody(exact(raw, ["kind", "rule"]).rule) };
  if (kind === "end-membership") return { kind, person: personKey(exact(raw, ["kind", "person"]).person) };
  return fail("a change is a cut or a membership end");
}

function namesChange(change: CutIntent["change"], cutId: string, key: string): boolean {
  if (change.kind === "end-membership") return key === endKey(cutId);
  cutCaller(key);
  return change.rule.id === cutId;
}

function parseIntent(raw: unknown): CutIntent {
  const o = exact(raw, ["v", "cutId", "attempt", "expiresAt", "receiptKey", "baseRevision", "change", "principals", "reach", "at"], ["unresolved"]);
  if (o.v !== 1) return fail("an intent is v 1");
  const cutId = matches(o.cutId, ID32, "cutId"), key = matches(o.receiptKey, /^(?:cutreq|memberend)\..+$/, "receiptKey"), change = parseChange(o.change);
  if (!namesChange(change, cutId, key)) return fail("the intent's id and receipt key name another change");
  if (change.kind === "cut" && Object.hasOwn(o, "unresolved")) return fail("only a membership end can leave a principal unresolved");
  const pending = change.kind === "end-membership" ? unresolved(o, change.person) : undefined;
  return { v: 1, cutId, attempt: matches(o.attempt, REQUEST_ID, "attempt"), expiresAt: positive(o.expiresAt, "expiresAt"), receiptKey: key,
    baseRevision: revision(o.baseRevision), change, principals: list(o.principals, entity), reach: list(o.reach, entity),
    ...(pending === undefined ? {} : { unresolved: pending }), at: positive(o.at, "at") };
}

function parseEnforcement(raw: unknown): Enforcement {
  const o = exact(raw, ["v", "principal", "targetRevision", "enforcedRevision", "holders", "targets", "superseded", "replace", "readNarrowed", "ackAt", "step"]);
  const targetRevision = revision(o.targetRevision), enforcedRevision = revision(o.enforcedRevision);
  const step = STEPS.find(candidate => candidate === o.step);
  if (o.v !== 1 || step === undefined || below(targetRevision, enforcedRevision) || (o.ackAt !== null && !positiveInteger(o.ackAt))) return fail("an enforcement record is closed");
  const holders = list(o.holders, value => matches(value, ID32, "holder"));
  if (holders.length === 0) return fail("an enforcement record has a holder");
  return { v: 1, principal: entity(o.principal), targetRevision, enforcedRevision, holders, targets: list(o.targets, agentUid),
    superseded: list(o.superseded, value => matches(value, CREDENTIAL, "credential id")), replace: flag(o.replace, "replace"),
    readNarrowed: flag(o.readNarrowed, "readNarrowed"), ackAt: o.ackAt === null ? null : positive(o.ackAt, "ackAt"), step };
}

function parseEnd(raw: unknown): EndRecord {
  const o = exact(raw, ["v", "endId", "person", "baseRevision", "revision", "lifecycles", "decisionOnly", "waitsFor", "swept", "at"], ["unresolved", "inputs"]);
  const baseRevision = revision(o.baseRevision), after = revision(o.revision);
  if (o.v !== 1 || !below(baseRevision, after)) return fail("an end record commits above the revision it was based on");
  const person = personKey(o.person), pending = unresolved(o, person), hasInputs = Object.hasOwn(o, "inputs");
  if ((pending === undefined) !== !hasInputs) return fail("comparison inputs are present exactly while an end has unresolved principals");
  const decisionOnly = list(o.decisionOnly, entity);
  if (pending?.some(name => decisionOnly.some(decision => isDeepStrictEqual(name, decision)))) return fail("an end cannot have both no result and a decision for one principal");
  return { v: 1, endId: matches(o.endId, ID32, "endId"), person, baseRevision, revision: after, lifecycles: list(o.lifecycles, lifecycle),
    decisionOnly, waitsFor: list(o.waitsFor, lifecycle), swept: flag(o.swept, "swept"), at: positive(o.at, "at"),
    ...(pending === undefined ? {} : { unresolved: pending, inputs: matches(o.inputs, DIGEST, "inputs") }) };
}

function table<T>(raw: unknown, max: number, parse: (key: string, value: unknown) => T): Record<string, T> {
  if (!isObject(raw)) return fail("expected a table");
  const entries = Object.entries(raw);
  if (entries.length > max) return fail(`a table holds at most ${max} records`);
  return Object.fromEntries(entries.map(([key, value]) => [key, parse(key, value)]));
}

const keyed = <T>(parse: (value: unknown) => T, keyOf: (item: T) => string) => (key: string, value: unknown): T => {
  const item = parse(value);
  return keyOf(item) === key ? item : fail(`the key ${key} names another record`);
};

function oneIntentPerReceiptKey(intents: Record<string, CutIntent>): Record<string, CutIntent> {
  const keys = Object.values(intents).map(intent => intent.receiptKey);
  return new Set(keys).size === keys.length ? intents : fail("a receipt key holds at most one intent");
}

function parseCutState(raw: unknown): PolicyHeadState {
  const o = exact(raw, ["rules", "receipts", "intents", "enforce", "ends"], ["forbidWrite", "started"]);
  for (const name of ["forbidWrite", "started"]) if (name in o && o[name] !== true) return fail(`${name} is true or absent`);
  const caps = POLICY_HEAD_CAPS;
  return {
    ...(o.forbidWrite === true ? { forbidWrite: true as const } : {}), ...(o.started === true ? { started: true as const } : {}),
    rules: table(o.rules, caps.rules, keyed(parseCutRule, item => item.rule.id)),
    receipts: table(o.receipts, caps.receipts, keyed(parseReceipt, item => receiptKey(item.caller, item.requestId))),
    intents: oneIntentPerReceiptKey(table(o.intents, caps.intents, keyed(parseIntent, item => intentKey(item.cutId)))),
    enforce: table(o.enforce, caps.enforce, (key, value) => { enforceKeyOf(key); return parseEnforcement(value); }),
    ends: table(o.ends, caps.ends, keyed(parseEnd, item => endKey(item.endId))),
  };
}

const enforceKeyOf = (key: string): string => key.startsWith("enforce.") ? lifecycle(key.slice("enforce.".length)) : fail("an enforcement key is enforce.<lifecycleUid>");

function parseOwners(raw: unknown): Record<string, true> {
  return table(raw, POLICY_HEAD_CAPS.owners, (key, value) => {
    if (value !== true || ownerKey(personKey(JSON.parse(key))) !== key) return fail("an owner entry is a person key set to true");
    return true as const;
  });
}

/** Whether the optional `owners` and `cut` fields are readable when present. A head with neither is read as it always was. */
export function policyFieldsReadable(raw: Record<string, unknown>): boolean {
  if (!Object.hasOwn(raw, "owners") && !Object.hasOwn(raw, "cut")) return true;
  try {
    if (Object.hasOwn(raw, "owners")) parseOwners(raw.owners);
    if (Object.hasOwn(raw, "cut")) parseCutState(raw.cut);
    return true;
  } catch { return false; }
}

/** The policy revision after `current`: refuses one that is not a decimal string without leading zeros, otherwise adds one. */
export function nextPolicyRevision(current: string): string {
  if (!isTagPolicyRevision(current)) return fail("a policy revision is a decimal string without leading zeros");
  return String(BigInt(current) + 1n);
}

export function policyOf(head: RegistrationHead): Record<string, unknown> & { revision: string } {
  const raw: unknown = "policy" in head ? head.policy : undefined;
  const current = isObject(raw) ? raw.revision : undefined;
  if (isObject(raw) && raw.v === 1 && isTagPolicyRevision(current)) return { ...raw, revision: revision(current) };
  return fail("the head carries no policy revision");
}

const emptyState = (): PolicyHeadState => ({ rules: {}, receipts: {}, intents: {}, enforce: {}, ends: {} });
const stateOf = (head: RegistrationHead): PolicyHeadState => head.cut === undefined ? emptyState() : parseCutState(head.cut);
const held = <T>(table: Record<string, T>, key: string): T | undefined => Object.hasOwn(table, key) ? table[key] : undefined;

type Patch = Partial<Pick<RegistrationHead, "cut" | "owners" | "members" | "auditSeq">>;

function advance(head: RegistrationHead, patch: Patch, raise: boolean): Built {
  const policy = policyOf(head);
  const next: RegistrationHead & { policy?: unknown } = { ...head, ...patch };
  if (raise) next.policy = { ...policy, revision: revision(nextPolicyRevision(policy.revision)) };
  return { status: "next", head: next };
}

function withState(head: RegistrationHead, state: PolicyHeadState, raise: boolean, patch: Patch = {}): Built {
  return advance(head, { ...patch, cut: parseCutState(state) }, raise);
}

/**
 * Records the attempt's intent. A foreign intent at the receipt key, or a stored receipt or end record, sends the caller to replay.
 * The attempt's own stored intent, repeated whole, leaves the head unchanged; a changed one replaces it. A receipt key holds one intent,
 * so the same attempt under a second change id at that key commits nothing.
 */
export function openIntent(head: RegistrationHead, raw: unknown): Built {
  const state = stateOf(head), intent = parseIntent(raw), key = intentKey(intent.cutId);
  if (intent.baseRevision !== policyOf(head).revision) return { status: "restart" };
  if (held(state.receipts, intent.receiptKey) !== undefined || held(state.ends, intent.receiptKey) !== undefined) return { status: "replay" };
  const rows = Object.entries(state.intents);
  if (rows.some(([other, row]) => row.attempt !== intent.attempt && (other === key || row.receiptKey === intent.receiptKey))) return { status: "replay" };
  if (rows.some(([other, row]) => other !== key && row.receiptKey === intent.receiptKey)) return { status: "no-commit" };
  const stored = held(state.intents, key);
  if (stored !== undefined && isDeepStrictEqual(stored, intent)) return { status: "unchanged" };
  return withState(head, { ...state, intents: { ...state.intents, [key]: intent } }, false);
}

function mergeEnforcement(state: PolicyHeadState, updates: Record<string, unknown>): Record<string, Enforcement> {
  const merged = { ...state.enforce };
  for (const [uid, record] of Object.entries(updates)) merged[enforceKey(uid)] = parseEnforcement(record);
  return merged;
}

const sameEntity = (left: Entity, right: Entity): boolean => left.kind === right.kind && left.id === right.id;
const sameEntities = (left: Entity[], right: Entity[]): boolean => left.length === right.length && left.every(item => right.some(other => sameEntity(item, other)));

/** The checks both commits make before they read any commit material: the base revision, this attempt's own intent, then the revision that intent was opened at. */
function admitted(head: RegistrationHead, state: PolicyHeadState, base: string, cutId: string, attempt: string): "restart" | "no-commit" | CutIntent {
  if (policyOf(head).revision !== base) return "restart";
  const intent = held(state.intents, intentKey(cutId));
  if (intent === undefined || intent.attempt !== attempt) return "no-commit";
  return intent.baseRevision === base ? intent : "restart";
}

const authorOf = (rule: AccessRule): Entity => rule.author.kind === "person" ? { kind: "person", id: rule.author.id } : { kind: "agent", id: rule.author.agentUid };

type CutCommit = {
  attempt: string; cutId: string; baseRevision: string; rule: unknown; audit: unknown; receipt: unknown; enforcement: Record<string, unknown>;
};

/** The commit of a cut: one head carrying the rule, its audit entry, the receipt and the enforcement updates, with the intent gone and the revision raised once. */
export function commitCut(head: RegistrationHead, input: CutCommit): Built {
  const state = stateOf(head), base = revision(input.baseRevision);
  const intent = admitted(head, state, base, input.cutId, input.attempt);
  if (typeof intent === "string") return { status: intent };
  if (intent.change.kind !== "cut") return { status: "no-commit" };
  const entry = parseCutRule({ rule: input.rule, audit: input.audit }), receipt = parseReceipt(input.receipt), caller = cutCaller(intent.receiptKey);
  if (![receipt.caller, authorOf(entry.rule), entry.audit.writer].every(who => isDeepStrictEqual(who, caller)))
    return fail("the intent's caller, the receipt's caller, the rule's author and the audit's writer are one identity");
  const key = receiptKey(receipt.caller, receipt.requestId);
  if (held(state.receipts, key) !== undefined || intent.receiptKey !== key) return { status: "no-commit" };
  const auditSeq = (head.auditSeq ?? 0) + 1;
  if (entry.rule.id !== input.cutId || !isDeepStrictEqual(intent.change.rule, entry.rule) || receipt.ruleId !== entry.rule.id || receipt.target !== targetOf(entry.rule)
    || entry.audit.seq !== auditSeq || receipt.revision !== nextPolicyRevision(base)) return fail("the cut does not match its intent, audit sequence or revision");
  const { [intentKey(entry.rule.id)]: _closed, ...intents } = state.intents;
  return withState(head, { ...state, rules: { ...state.rules, [entry.rule.id]: entry }, receipts: { ...state.receipts, [key]: receipt },
    intents, enforce: mergeEnforcement(state, input.enforcement) }, true, { auditSeq });
}

type EndCommit = { attempt: string; endId: string; baseRevision: string; end: unknown; enforcement: Record<string, unknown> };

/** The commit of a membership end: the person's membership value turns null when one was recorded, and the end record takes the receipt's place. */
export function commitMembershipEnd(head: RegistrationHead, input: EndCommit): Built {
  const state = stateOf(head), base = revision(input.baseRevision);
  const intent = admitted(head, state, base, input.endId, input.attempt);
  if (typeof intent === "string") return { status: intent };
  const end = parseEnd(input.end), key = endKey(end.endId);
  if (end.endId !== input.endId) return fail("the end record names another change");
  if (held(state.ends, key) !== undefined || intent.receiptKey !== key || intent.change.kind !== "end-membership" || intent.change.person !== end.person) return { status: "no-commit" };
  if (end.baseRevision !== base || end.revision !== nextPolicyRevision(base)) return fail("the end record does not match its revisions");
  if (!sameEntities(intent.unresolved ?? [], end.unresolved ?? [])) return fail("the end record keeps exactly the intent's unresolved principals");
  const updates = mergeEnforcement(state, input.enforcement);
  const incoming = Object.values(input.enforcement).map(parseEnforcement);
  if (end.unresolved?.some(name => incoming.some(record => sameEntity(record.principal, name))))
    return fail("an unresolved principal has no enforcement result");
  const recorded = Object.hasOwn(head.members, ownerKey(end.person)) && head.members[ownerKey(end.person)] !== null;
  const { [intentKey(end.endId)]: _closed, ...intents } = state.intents;
  return withState(head, { ...state, ends: { ...state.ends, [key]: end }, intents, enforce: updates }, true,
    recorded ? { members: { ...head.members, [ownerKey(end.person)]: null } } : {});
}

type EndResolution = { endId: string; principal: Entity; decisionOnly: boolean; enforcement: Record<string, unknown> };

function resolutionRecord(end: EndRecord, principal: Entity, lifecycleUid: string, raw: unknown): Enforcement {
  lifecycle(lifecycleUid);
  const record = parseEnforcement(raw);
  if (!sameEntity(record.principal, principal) || record.holders.length !== 1 || record.holders[0] !== end.endId || record.targetRevision !== end.revision
    || !below(record.enforcedRevision, end.revision) || record.step !== "revoke" || record.ackAt !== null)
    return fail("a resolution record names its principal and end, starts below the end revision, and has not run");
  return record;
}

function joinResolution(open: Enforcement | undefined, incoming: Enforcement): Enforcement {
  if (open === undefined) return incoming;
  const targetRevision = below(incoming.targetRevision, open.targetRevision) ? open.targetRevision : incoming.targetRevision;
  const joined = coalesceEnforcement(open, { ...incoming, targetRevision });
  const enforcedRevision = below(incoming.enforcedRevision, open.enforcedRevision) ? incoming.enforcedRevision : open.enforcedRevision;
  return parseEnforcement({ ...joined, enforcedRevision, step: "revoke", ackAt: null });
}

/** Replaces one unresolved principal with its comparison result without raising the policy revision or changing membership. */
export function resolveEndPrincipal(head: RegistrationHead, input: EndResolution): Built {
  const state = stateOf(head), key = endKey(input.endId), end = held(state.ends, key), principal = entity(input.principal);
  if (end === undefined || !end.unresolved?.some(name => sameEntity(name, principal))) return { status: "no-commit" };
  const records = Object.entries(input.enforcement).map(([uid, raw]) => [uid, resolutionRecord(end, principal, uid, raw)] as const);
  if (input.decisionOnly && records.length > 0) return fail("a decision-only resolution opens no enforcement record");
  const enforce = { ...state.enforce };
  for (const [uid, record] of records) {
    const recordKey = enforceKey(uid);
    enforce[recordKey] = joinResolution(held(enforce, recordKey), record);
  }
  const unresolved = end.unresolved.filter(name => !sameEntity(name, principal));
  const lifecycles = [...new Set([...end.lifecycles, ...records.map(([uid]) => uid)])];
  const decisionOnly = input.decisionOnly && !end.decisionOnly.some(name => sameEntity(name, principal)) ? [...end.decisionOnly, principal] : end.decisionOnly;
  const { unresolved: _pending, inputs, ...settled } = end;
  const resolved: EndRecord = unresolved.length === 0 ? { ...settled, lifecycles, decisionOnly }
    : { ...settled, lifecycles, decisionOnly, unresolved, inputs: inputs ?? fail("an unresolved end retains its comparison inputs") };
  return withState(head, { ...state, ends: { ...state.ends, [key]: resolved }, enforce }, false);
}

/** Enforcement evidence: replaces a stored record of the same principal and raises no revision. */
export function updateEnforcement(head: RegistrationHead, lifecycleUid: string, raw: unknown): Built {
  const state = stateOf(head), key = enforceKey(lifecycleUid), record = parseEnforcement(raw), old = held(state.enforce, key);
  if (old === undefined) return { status: "no-commit" };
  if (!isDeepStrictEqual(old.principal, record.principal) || below(record.targetRevision, old.targetRevision)) return fail("an update keeps its principal and never lowers its target");
  return withState(head, { ...state, enforce: { ...state.enforce, [key]: record } }, false);
}

/** Removes the record only when its target is still the one the run read; otherwise it writes nothing. */
export function completeEnforcement(head: RegistrationHead, lifecycleUid: string, readTarget: string): Built {
  const state = stateOf(head), key = enforceKey(lifecycleUid), old = held(state.enforce, key);
  if (old === undefined || old.targetRevision !== revision(readTarget)) return { status: "unchanged" };
  const { [key]: _done, ...enforce } = state.enforce;
  return withState(head, { ...state, enforce }, false);
}

const within = (part: string[], whole: string[]): boolean => part.every(item => whole.includes(item));

/** Whether the union of the two records is the open record: the same target, and nothing the incoming one carries is new. */
const represented = (before: Enforcement, next: Enforcement): boolean => next.targetRevision === before.targetRevision && within(next.holders, before.holders)
  && within(next.targets, before.targets) && within(next.superseded, before.superseded) && (!next.readNarrowed || before.readNarrowed) && (!before.replace || next.replace);

/** A later cut joining an open record: the target rises, holders, targets and superseded union, and the run starts again at its first step. An incoming record that adds nothing returns the open one. */
export function coalesceEnforcement(open: Enforcement | undefined, incoming: Enforcement): Enforcement {
  const next = parseEnforcement(incoming);
  if (open === undefined) return next;
  const before = parseEnforcement(open);
  if (below(next.targetRevision, before.targetRevision) || !isDeepStrictEqual(before.principal, next.principal)) return fail("a record is coalesced upward and for one principal");
  if (represented(before, next)) return before;
  const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])];
  return parseEnforcement({ ...before, targetRevision: next.targetRevision, holders: union(before.holders, next.holders), targets: union(before.targets, next.targets),
    superseded: union(before.superseded, next.superseded), readNarrowed: before.readNarrowed || next.readNarrowed, replace: before.replace && next.replace,
    ackAt: null, step: "revoke" });
}

/** The started mark raises no revision. */
export function setStartedMark(head: RegistrationHead): Built {
  const state = stateOf(head);
  return state.started ? { status: "unchanged" } : withState(head, { ...state, started: true }, false);
}

/** The forbid-write marker raises the revision. No builder clears it. */
export function setForbidMarker(head: RegistrationHead): Built {
  const state = stateOf(head);
  return state.forbidWrite ? { status: "unchanged" } : withState(head, { ...state, forbidWrite: true }, true);
}

/** Records a space owner in the sibling field, keyed like `members`. It touches no membership value. */
export function setOwner(head: RegistrationHead, person: string): Built {
  const owners: Record<string, true> = head.owners === undefined ? {} : parseOwners(head.owners), key = ownerKey(person);
  return Object.hasOwn(owners, key) ? { status: "unchanged" } : advance(head, { owners: parseOwners({ ...owners, [key]: true }) }, true);
}

export function clearOwner(head: RegistrationHead, person: string): Built {
  const owners: Record<string, true> = head.owners === undefined ? {} : parseOwners(head.owners), key = ownerKey(person);
  if (!Object.hasOwn(owners, key)) return { status: "unchanged" };
  const { [key]: _removed, ...rest } = owners;
  return advance(head, { owners: rest }, true);
}
