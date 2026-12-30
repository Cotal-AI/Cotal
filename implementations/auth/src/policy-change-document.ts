import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson, assertLifecycleToken, isDerivedOwner, parseAgentUid } from "@cotal-ai/core";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import type { AccessRule } from "./access-evaluator.js";
import { parseRule } from "./access-records.js";
import { policyDocumentLines, readPolicyDocumentLines } from "./policy-document-lines.js";
import { documentPieceRoom, isPolicyPiece, legacyPolicyBytes, packPolicyPieces, readPolicyPieceRows,
  type BoundedDocumentBytes, type EncodedPieces, type PieceRoom } from "./policy-document-pieces.js";

export type PolicyEntity = { readonly kind: "person" | "agent"; readonly id: string };
export type PolicyChangeKind = "cut" | "end-membership" | "start";
export type PolicyDocumentLocator = { readonly token: string; readonly sha256: string };
export type PolicyDocumentBytes = BoundedDocumentBytes;

export type PolicyPlanDocument = {
  readonly v: 1;
  readonly space: string;
  readonly incarnation: string;
  readonly changeId: string;
  readonly base: string;
  readonly altered: readonly PolicyEntity[];
  readonly reach: readonly PolicyEntity[];
  readonly unresolved: readonly PolicyEntity[];
} & ({ readonly kind: "cut"; readonly rule: AccessRule } | { readonly kind: "end-membership" | "start" });

export type ObligationMark =
  | { readonly state: "open" }
  | { readonly state: "confirmed"; readonly targetMissed: boolean }
  | { readonly state: "closed"; readonly targetMissed: boolean; readonly close: string; readonly replacement: "refused" | "allowed" | "made" };

export type PolicyObligation = {
  readonly id: string;
  readonly principal: PolicyEntity;
  readonly lifecycle: string;
  readonly superseded: readonly string[];
  readonly replace: boolean;
  readonly readSteps: boolean;
  readonly from: "commit" | "resolution" | "sweep";
  readonly mark: ObligationMark;
};

export type PolicyDecision = { readonly principal: PolicyEntity; readonly from: "commit" | "resolution" };
export type CutWaits = {
  readonly records: readonly { readonly lifecycle: string; readonly ids: readonly string[] }[];
  readonly unresolved: readonly { readonly endId: string; readonly principal: PolicyEntity }[];
};

type ChangeCommon = {
  readonly v: 1;
  readonly space: string;
  readonly incarnation: string;
  readonly changeId: string;
  readonly kind: PolicyChangeKind;
  readonly base: string;
  readonly revision: string;
  readonly at: number;
  readonly affected: number;
  readonly obligations: readonly PolicyObligation[];
  readonly decisions: readonly PolicyDecision[];
  readonly decisionsServed: boolean;
  readonly unresolved: readonly PolicyEntity[];
  readonly inputs?: PolicyDocumentLocator;
};

export type CutChangeDocument = ChangeCommon & { readonly kind: "cut"; readonly waits: CutWaits };
export type EndKey = { readonly person: string; readonly open: boolean; readonly swept: boolean };
export type EndChangeDocument = ChangeCommon & { readonly kind: "end-membership" | "start"; readonly keys: readonly EndKey[] };
export type PolicyChangeDocument = CutChangeDocument | EndChangeDocument;

export type OpenPolicyRecord = {
  readonly lifecycle: string;
  readonly principal: PolicyEntity;
  readonly ids: readonly string[];
  readonly target: string;
  readonly enforced: string;
  readonly superseded: readonly string[];
  readonly replace: boolean;
  readonly readSteps: boolean;
};

export type DocumentExpectation = {
  readonly space: string;
  readonly incarnation: string;
  readonly changeId: string;
  readonly kind: PolicyChangeKind;
  readonly revision: string;
  readonly plan?: boolean;
};

export type PolicyDocumentRead<T extends PolicyPlanDocument | PolicyChangeDocument> =
  | { readonly status: "read"; readonly document: T }
  | { readonly status: "unreadable"; readonly changeId: string };

const ID32 = /^[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const CREDENTIAL = /^sha256-[0-9a-f]{64}$/;
/** Change id, token of the write, number in the document. The change id keeps two changes written with one token apart, the token keeps a repeated write apart from a lost one. */
export const OBLIGATION_ID = /^[0-9a-f]{32}\.[0-9a-f]{32}\.[1-9][0-9]{0,15}$/;
export const obligationChangeId = (id: string): string => id.slice(0, 32);
const MAX_REVISION_DIGITS = 20;

const fail = (what: string): never => { throw new Error(`policy-document: ${what}`); };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!object(value)) return fail("expected an object");
  const keys = Object.keys(value);
  if (!required.every(key => keys.includes(key)) || !keys.every(key => required.includes(key) || optional.includes(key))) {
    return fail(`expected the fields ${required.join(", ")}`);
  }
  return value;
}

function text(value: unknown, pattern: RegExp, what: string): string {
  return typeof value === "string" && pattern.test(value) ? value : fail(`${what} is malformed`);
}

function nonempty(value: unknown, what: string): string {
  return typeof value === "string" && value.length > 0 ? value : fail(`${what} is empty`);
}

function count(value: unknown, what: string): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail(`${what} is not a count`);
}

function positive(value: unknown, what: string): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fail(`${what} is not positive`);
}

function flag(value: unknown, what: string): boolean {
  return typeof value === "boolean" ? value : fail(`${what} is not boolean`);
}

function revision(value: unknown): string {
  return typeof value === "string" && value.length <= MAX_REVISION_DIGITS && isTagPolicyRevision(value)
    ? value : fail("revision is malformed");
}

function entity(value: unknown): PolicyEntity {
  const row = exact(value, ["kind", "id"]);
  if (row.kind === "person") return { kind: "person", id: typeof row.id === "string" && isDerivedOwner(row.id) ? row.id : fail("person is malformed") };
  if (row.kind !== "agent") return fail("entity kind is malformed");
  try { return { kind: "agent", id: parseAgentUid(row.id) }; }
  catch (cause) { throw new Error("policy-document: agent is malformed", { cause }); }
}

function lifecycle(value: unknown): string {
  if (typeof value !== "string") return fail("lifecycle is malformed");
  try { return assertLifecycleToken(value); }
  catch (cause) { throw new Error("policy-document: lifecycle is malformed", { cause }); }
}

function distinct<T>(value: unknown, parse: (item: unknown) => T, what: string, key: (item: T) => string = canonicalJson): T[] {
  if (!Array.isArray(value)) return fail(`${what} is not a list`);
  const rows = value.map(parse);
  if (new Set(rows.map(key)).size !== rows.length) return fail(`${what} repeats an entry`);
  return rows;
}

const sameEntity = (left: PolicyEntity, right: PolicyEntity): boolean => left.kind === right.kind && left.id === right.id;
const hasEntity = (list: readonly PolicyEntity[], item: PolicyEntity): boolean => list.some(candidate => sameEntity(candidate, item));

function locator(value: unknown): PolicyDocumentLocator {
  const row = exact(value, ["token", "sha256"]);
  return { token: text(row.token, ID32, "token"), sha256: text(row.sha256, DIGEST, "sha256") };
}

function parseMark(value: unknown): ObligationMark {
  if (!object(value)) return fail("mark is malformed");
  if (value.state === "open") { exact(value, ["state"]); return { state: "open" }; }
  if (value.state === "confirmed") {
    const row = exact(value, ["state", "targetMissed"]);
    return { state: "confirmed", targetMissed: flag(row.targetMissed, "targetMissed") };
  }
  if (value.state === "closed") {
    const row = exact(value, ["state", "targetMissed", "close", "replacement"]);
    if (row.replacement !== "refused" && row.replacement !== "allowed" && row.replacement !== "made") return fail("replacement is malformed");
    return { state: "closed", targetMissed: flag(row.targetMissed, "targetMissed"), close: text(row.close, ID32, "close"), replacement: row.replacement };
  }
  return fail("mark state is malformed");
}

function obligation(value: unknown): PolicyObligation {
  const row = exact(value, ["id", "principal", "lifecycle", "superseded", "replace", "readSteps", "from", "mark"]);
  if (row.from !== "commit" && row.from !== "resolution" && row.from !== "sweep") return fail("obligation source is malformed");
  return {
    id: text(row.id, OBLIGATION_ID, "obligation id"), principal: entity(row.principal), lifecycle: lifecycle(row.lifecycle),
    superseded: distinct(row.superseded, item => text(item, CREDENTIAL, "credential id"), "superseded"),
    replace: flag(row.replace, "replace"), readSteps: flag(row.readSteps, "readSteps"), from: row.from, mark: parseMark(row.mark),
  };
}

function decision(value: unknown): PolicyDecision {
  const row = exact(value, ["principal", "from"]);
  if (row.from !== "commit" && row.from !== "resolution") return fail("decision source is malformed");
  return { principal: entity(row.principal), from: row.from };
}

function waits(value: unknown): CutWaits {
  const row = exact(value, ["records", "unresolved"]);
  const records = distinct(row.records, item => {
    const record = exact(item, ["lifecycle", "ids"]);
    const ids = distinct(record.ids, id => text(id, OBLIGATION_ID, "obligation id"), "wait ids").sort();
    if (ids.length === 0) return fail("a wait record has ids");
    return { lifecycle: lifecycle(record.lifecycle), ids };
  }, "wait records", record => record.lifecycle);
  const unresolved = distinct(row.unresolved, item => {
    const pending = exact(item, ["endId", "principal"]);
    return { endId: text(pending.endId, ID32, "end id"), principal: entity(pending.principal) };
  }, "unresolved waits");
  return { records, unresolved };
}

function common(value: Record<string, unknown>, kind: PolicyChangeKind): ChangeCommon {
  const unresolved = distinct(value.unresolved, entity, "unresolved");
  const hasInputs = Object.hasOwn(value, "inputs");
  if ((unresolved.length > 0) !== hasInputs) return fail("inputs are present exactly while unresolved is not empty");
  const changeId = text(value.changeId, ID32, "changeId"), obligations = distinct(value.obligations, obligation, "obligations", item => item.id);
  if (obligations.some(item => !item.id.startsWith(`${changeId}.`))) return fail("an obligation id names another change");
  const decisions = distinct(value.decisions, decision, "decisions");
  if (new Set(decisions.map(item => canonicalJson(item.principal))).size !== decisions.length) return fail("a principal has one decision");
  if (decisions.some(item => obligations.some(open => open.from !== "sweep" && sameEntity(open.principal, item.principal)))) return fail("a principal has one result form");
  if (unresolved.some(item => obligations.some(open => sameEntity(open.principal, item)) || decisions.some(open => sameEntity(open.principal, item)))) {
    return fail("an unresolved principal has no result");
  }
  const base = revision(value.base), next = revision(value.revision);
  if (kind === "start" ? next !== base : BigInt(next) <= BigInt(base)) return fail("revision differs from the change kind");
  const principals = new Map<string, string>(), nonclosed = new Set<string>();
  for (const item of obligations) {
    const key = canonicalJson(item.principal), previous = principals.get(item.lifecycle);
    if (previous !== undefined && previous !== key) return fail("one lifecycle names one principal");
    principals.set(item.lifecycle, key);
    if (item.mark.state !== "closed") {
      if (nonclosed.has(item.lifecycle)) return fail("one nonclosed obligation per lifecycle");
      nonclosed.add(item.lifecycle);
    }
  }
  return {
    v: 1, space: nonempty(value.space, "space"), incarnation: nonempty(value.incarnation, "incarnation"),
    changeId, kind, base, revision: next,
    at: positive(value.at, "at"), affected: count(value.affected, "affected"), obligations, decisions,
    decisionsServed: flag(value.decisionsServed, "decisionsServed"), unresolved,
    ...(hasInputs ? { inputs: locator(value.inputs) } : {}),
  };
}

export function parseCutRule(value: unknown): AccessRule {
  const rule = parseRule(value);
  if (!isDeepStrictEqual(rule, value) || rule.effect !== "may-not" || !ID32.test(rule.id)
    || rule.who.kind !== "agent" || !("id" in rule.who) || typeof rule.who.id !== "string") return fail("a cut names one agent with a closed forbid");
  return rule;
}

export function parsePolicyPlanDocument(value: unknown): PolicyPlanDocument {
  const cut = object(value) && value.kind === "cut";
  const fields = ["v", "space", "incarnation", "changeId", "kind", "base", "altered", "reach", "unresolved"];
  const row = exact(value, cut ? [...fields, "rule"] : fields);
  if (row.v !== 1 || (row.kind !== "cut" && row.kind !== "end-membership" && row.kind !== "start")) return fail("plan version or kind is malformed");
  const altered = distinct(row.altered, entity, "altered"), reach = distinct(row.reach, entity, "reach"), unresolved = distinct(row.unresolved, entity, "unresolved");
  if (altered.some(item => hasEntity(unresolved, item))) return fail("altered and unresolved are disjoint");
  if (row.kind === "cut" && unresolved.length > 0) return fail("a cut plan has no unresolved principals");
  if (row.kind === "end-membership" && unresolved.some(item => hasEntity(reach, item))) return fail("an end narrows every principal in its reach");
  if (row.kind === "start" && (unresolved.length > 0 || !reach.every(item => item.kind === "person")
    || altered.length !== reach.length || !altered.every(item => hasEntity(reach, item)))) return fail("a start plan names the same persons in altered and reach");
  const common = { v: 1 as const, space: nonempty(row.space, "space"), incarnation: nonempty(row.incarnation, "incarnation"),
    changeId: text(row.changeId, ID32, "changeId"), base: revision(row.base), altered, reach, unresolved };
  if (row.kind !== "cut") return { ...common, kind: row.kind };
  const rule = parseCutRule(row.rule);
  if (rule.id !== common.changeId) return fail("cut plan names a different rule");
  return { ...common, kind: "cut", rule };
}

export function parsePolicyChangeDocument(value: unknown): PolicyChangeDocument {
  if (!object(value) || (value.kind !== "cut" && value.kind !== "end-membership" && value.kind !== "start")) return fail("change kind is malformed");
  if (value.kind === "cut") {
    const row = exact(value, ["v", "space", "incarnation", "changeId", "kind", "base", "revision", "at", "affected", "obligations", "decisions", "decisionsServed", "unresolved", "waits"], ["inputs"]);
    const parsed = common(row, "cut");
    if (parsed.unresolved.length > 0) return fail("a cut has no unresolved principals");
    return { ...parsed, kind: "cut", waits: waits(row.waits) };
  }
  const row = exact(value, ["v", "space", "incarnation", "changeId", "kind", "base", "revision", "at", "affected", "obligations", "decisions", "decisionsServed", "unresolved", "keys"], ["inputs"]);
  const parsed = common(row, value.kind);
  const keys = distinct(row.keys, item => {
    const key = exact(item, ["person", "open", "swept"]);
    const person = typeof key.person === "string" && isDerivedOwner(key.person) ? key.person : fail("person is malformed");
    const open = flag(key.open, "open"), swept = flag(key.swept, "swept");
    if (open && swept) return fail("an open key is not swept");
    return { person, open, swept };
  }, "end keys");
  if (new Set(keys.map(key => key.person)).size !== keys.length) return fail("an end names each key once");
  if (value.kind === "end-membership" && (keys.length !== 1 || parsed.unresolved.some(item => item.kind === "person" && item.id === keys[0]?.person))) {
    return fail("an ordinary end resolves its one person");
  }
  if (value.kind === "start" && (parsed.decisions.length > 0 || !parsed.decisionsServed || parsed.unresolved.length > 0
    || parsed.obligations.some(row => row.replace || !row.readSteps))) return fail("a start end has only narrowing obligations");
  return { ...parsed, kind: value.kind, keys };
}

export function policyDocumentLocator(token: string, bytes: Uint8Array): PolicyDocumentLocator {
  return { token: text(token, ID32, "token"), sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function policyDocumentName(changeId: string, value: PolicyDocumentLocator): string {
  const id = text(changeId, ID32, "changeId"), parsed = locator(value);
  return `${id}.${parsed.token}.${parsed.sha256}`;
}

type EncodedDocument<T> = EncodedPieces & { readonly document: T; readonly locator: PolicyDocumentLocator };

function encodeParsed<T extends PolicyPlanDocument | PolicyChangeDocument>(document: T, token: string, room: PieceRoom): EncodedDocument<T> {
  const bytes = legacyPolicyBytes(document, room.body);
  if (bytes) {
    const locator = policyDocumentLocator(token, bytes), name = policyDocumentName(document.changeId, locator);
    return { document, locator, name, bytes, pieces: { [name]: bytes } };
  }
  const packed = packPolicyPieces(`${document.changeId}.${token}.`, [...policyDocumentLines(document)], room);
  return { ...packed, document, locator: { token, sha256: packed.name.slice(-64) } };
}

export function encodePolicyPlanDocument(value: unknown, token: string, room = documentPieceRoom({})): EncodedDocument<PolicyPlanDocument> {
  return encodeParsed(parsePolicyPlanDocument(value), token, room);
}

export function encodePolicyChangeDocument(value: unknown, token: string, room = documentPieceRoom({})): EncodedDocument<PolicyChangeDocument> {
  return encodeParsed(parsePolicyChangeDocument(value), token, room);
}

function readBytes<T extends PolicyPlanDocument | PolicyChangeDocument>(documents: PolicyDocumentBytes, found: PolicyDocumentLocator, expectation: DocumentExpectation,
  parse: (value: unknown) => T): PolicyDocumentRead<T> {
  const name = policyDocumentName(expectation.changeId, found), bytes = documents[name];
  const unreadable = { status: "unreadable" as const, changeId: expectation.changeId };
  if (!bytes) return unreadable;
  try {
    let document: T;
    if (isPolicyPiece(bytes)) {
      const source = readPolicyDocumentLines(readPolicyPieceRows(name, documents), expectation.plan === true);
      document = parse(source);
      if (!isDeepStrictEqual(document, source)) return unreadable;
    }
    else {
      if (policyDocumentLocator(found.token, bytes).sha256 !== found.sha256) return unreadable;
      const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      document = parse(JSON.parse(source));
      const expected = legacyPolicyBytes(document, bytes.byteLength);
      if (!expected || !Buffer.from(expected).equals(bytes)) return unreadable;
    }
    const storedRevision = expectation.plan ? document.base : "revision" in document ? document.revision : "";
    if (document.space !== expectation.space || document.incarnation !== expectation.incarnation
      || document.changeId !== expectation.changeId || document.kind !== expectation.kind || storedRevision !== expectation.revision) {
      return unreadable;
    }
    return { status: "read", document };
  } catch { return unreadable; }
}

export function readPolicyPlanDocument(documents: PolicyDocumentBytes, found: PolicyDocumentLocator, expectation: DocumentExpectation): PolicyDocumentRead<PolicyPlanDocument> {
  return readBytes(documents, found, { ...expectation, plan: true }, parsePolicyPlanDocument);
}

export function readPolicyChangeDocument(documents: PolicyDocumentBytes, found: PolicyDocumentLocator, expectation: DocumentExpectation): PolicyDocumentRead<PolicyChangeDocument> {
  return readBytes(documents, found, { ...expectation, plan: false }, parsePolicyChangeDocument);
}

export function openRecord(documents: readonly PolicyChangeDocument[], lifecycleUid: string): OpenPolicyRecord | { readonly status: "unreadable"; readonly changeId: string } | undefined {
  const uid = lifecycle(lifecycleUid);
  const rows = documents.flatMap(document => document.obligations.filter(item => item.lifecycle === uid && item.mark.state !== "closed").map(item => ({ item, document, revision: BigInt(document.revision) })));
  const principal = rows[0]?.item.principal;
  if (principal === undefined) return undefined;
  const ambiguous = rows.find(row => !sameEntity(row.item.principal, principal));
  if (ambiguous !== undefined) return { status: "unreadable", changeId: ambiguous.document.changeId };
  const obligations = rows.map(row => row.item), open = rows.filter(row => row.item.mark.state === "open");
  const highest = rows.map(row => row.revision).reduce((left, right) => right > left ? right : left);
  const enforced = open.length === 0 ? highest : open.map(row => row.revision - 1n).reduce((left, right) => right < left ? right : left);
  return {
    lifecycle: uid, principal, ids: obligations.map(item => item.id).sort(), target: String(highest), enforced: String(enforced),
    superseded: [...new Set(obligations.flatMap(item => item.superseded))].sort(),
    replace: obligations.every(item => item.replace), readSteps: obligations.some(item => item.readSteps),
  };
}
