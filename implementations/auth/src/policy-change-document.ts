import { createHash } from "node:crypto";
import { canonicalJson, assertLifecycleToken, isDerivedOwner, parseAgentUid } from "@cotal-ai/core";
import { isTagPolicyRevision } from "./channel-tag-input.js";

export type PolicyEntity = { readonly kind: "person" | "agent"; readonly id: string };
export type PolicyChangeKind = "cut" | "end-membership";
export type PolicyDocumentLocator = { readonly token: string; readonly sha256: string };
export type PolicyDocumentBytes = Readonly<Record<string, Uint8Array>>;

export type PolicyPlanDocument = {
  readonly v: 1;
  readonly space: string;
  readonly incarnation: string;
  readonly changeId: string;
  readonly kind: PolicyChangeKind;
  readonly base: string;
  readonly altered: readonly PolicyEntity[];
  readonly reach: readonly PolicyEntity[];
  readonly unresolved: readonly PolicyEntity[];
};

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
export type EndChangeDocument = ChangeCommon & { readonly kind: "end-membership"; readonly person: string; readonly swept: boolean };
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
const OBLIGATION = /^([0-9a-f]{32})\.([1-9][0-9]*)$/;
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

function distinct<T>(value: unknown, parse: (item: unknown) => T, what: string): T[] {
  if (!Array.isArray(value)) return fail(`${what} is not a list`);
  const rows = value.map(parse);
  if (new Set(rows.map(row => canonicalJson(row))).size !== rows.length) return fail(`${what} repeats an entry`);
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
    id: text(row.id, OBLIGATION, "obligation id"), principal: entity(row.principal), lifecycle: lifecycle(row.lifecycle),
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
    const ids = distinct(record.ids, id => text(id, OBLIGATION, "obligation id"), "wait ids").sort();
    if (ids.length === 0) return fail("a wait record has ids");
    return { lifecycle: lifecycle(record.lifecycle), ids };
  }, "wait records");
  if (new Set(records.map(record => record.lifecycle)).size !== records.length) return fail("one wait record names each lifecycle");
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
  const obligations = distinct(value.obligations, obligation, "obligations");
  if (new Set(obligations.map(item => item.id)).size !== obligations.length) return fail("obligation ids are distinct");
  const decisions = distinct(value.decisions, decision, "decisions");
  if (new Set(decisions.map(item => canonicalJson(item.principal))).size !== decisions.length) return fail("a principal has one decision");
  if (decisions.some(item => obligations.some(open => open.from !== "sweep" && sameEntity(open.principal, item.principal)))) return fail("a principal has one result form");
  if (unresolved.some(item => obligations.some(open => sameEntity(open.principal, item)) || decisions.some(open => sameEntity(open.principal, item)))) {
    return fail("an unresolved principal has no result");
  }
  const base = revision(value.base), next = revision(value.revision);
  if (BigInt(next) <= BigInt(base)) return fail("revision is not above base");
  const principals = new Map<string, string>();
  for (const item of obligations) {
    const key = canonicalJson(item.principal), previous = principals.get(item.lifecycle);
    if (previous !== undefined && previous !== key) return fail("one lifecycle names one principal");
    principals.set(item.lifecycle, key);
  }
  return {
    v: 1, space: nonempty(value.space, "space"), incarnation: nonempty(value.incarnation, "incarnation"),
    changeId: text(value.changeId, ID32, "changeId"), kind, base, revision: next,
    at: positive(value.at, "at"), affected: count(value.affected, "affected"), obligations, decisions,
    decisionsServed: flag(value.decisionsServed, "decisionsServed"), unresolved,
    ...(hasInputs ? { inputs: locator(value.inputs) } : {}),
  };
}

export function parsePolicyPlanDocument(value: unknown): PolicyPlanDocument {
  const row = exact(value, ["v", "space", "incarnation", "changeId", "kind", "base", "altered", "reach", "unresolved"]);
  if (row.v !== 1 || (row.kind !== "cut" && row.kind !== "end-membership")) return fail("plan version or kind is malformed");
  const altered = distinct(row.altered, entity, "altered"), reach = distinct(row.reach, entity, "reach"), unresolved = distinct(row.unresolved, entity, "unresolved");
  if (altered.some(item => hasEntity(unresolved, item))) return fail("altered and unresolved are disjoint");
  if (row.kind === "cut" && unresolved.length > 0) return fail("a cut plan has no unresolved principals");
  if (row.kind === "end-membership" && unresolved.some(item => hasEntity(reach, item))) return fail("an end narrows every principal in its reach");
  return { v: 1, space: nonempty(row.space, "space"), incarnation: nonempty(row.incarnation, "incarnation"), changeId: text(row.changeId, ID32, "changeId"),
    kind: row.kind, base: revision(row.base), altered, reach, unresolved };
}

export function parsePolicyChangeDocument(value: unknown): PolicyChangeDocument {
  if (!object(value) || (value.kind !== "cut" && value.kind !== "end-membership")) return fail("change kind is malformed");
  if (value.kind === "cut") {
    const row = exact(value, ["v", "space", "incarnation", "changeId", "kind", "base", "revision", "at", "affected", "obligations", "decisions", "decisionsServed", "unresolved", "waits"], ["inputs"]);
    const parsed = common(row, "cut");
    if (parsed.unresolved.length > 0) return fail("a cut has no unresolved principals");
    return { ...parsed, kind: "cut", waits: waits(row.waits) };
  }
  const row = exact(value, ["v", "space", "incarnation", "changeId", "kind", "base", "revision", "at", "affected", "obligations", "decisions", "decisionsServed", "unresolved", "person", "swept"], ["inputs"]);
  const parsed = common(row, "end-membership");
  const person = typeof row.person === "string" && isDerivedOwner(row.person) ? row.person : fail("person is malformed");
  if (parsed.unresolved.some(item => item.kind === "person" && item.id === person)) return fail("an end resolves its own person");
  return { ...parsed, kind: "end-membership", person, swept: flag(row.swept, "swept") };
}

export function policyDocumentLocator(token: string, bytes: Uint8Array): PolicyDocumentLocator {
  return { token: text(token, ID32, "token"), sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function policyDocumentName(changeId: string, value: PolicyDocumentLocator): string {
  const id = text(changeId, ID32, "changeId"), parsed = locator(value);
  return `${id}.${parsed.token}.${parsed.sha256}`;
}

function encodeParsed(value: PolicyPlanDocument | PolicyChangeDocument): Uint8Array {
  return new TextEncoder().encode(canonicalJson(value));
}

export function encodePolicyPlanDocument(value: unknown, token: string): { readonly document: PolicyPlanDocument; readonly locator: PolicyDocumentLocator; readonly name: string; readonly bytes: Uint8Array } {
  const document = parsePolicyPlanDocument(value), bytes = encodeParsed(document), found = policyDocumentLocator(token, bytes);
  return { document, locator: found, name: policyDocumentName(document.changeId, found), bytes };
}

export function encodePolicyChangeDocument(value: unknown, token: string): { readonly document: PolicyChangeDocument; readonly locator: PolicyDocumentLocator; readonly name: string; readonly bytes: Uint8Array } {
  const document = parsePolicyChangeDocument(value), bytes = encodeParsed(document), found = policyDocumentLocator(token, bytes);
  return { document, locator: found, name: policyDocumentName(document.changeId, found), bytes };
}

function readBytes<T extends PolicyPlanDocument | PolicyChangeDocument>(documents: PolicyDocumentBytes, found: PolicyDocumentLocator, expectation: DocumentExpectation,
  parse: (value: unknown) => T): PolicyDocumentRead<T> {
  const bytes = documents[policyDocumentName(expectation.changeId, found)];
  if (bytes === undefined || policyDocumentLocator(found.token, bytes).sha256 !== found.sha256) return { status: "unreadable", changeId: expectation.changeId };
  try {
    const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const document = parse(decoded);
    const storedRevision = expectation.plan ? document.base : "revision" in document ? document.revision : "";
    if (canonicalJson(document) !== new TextDecoder().decode(bytes) || document.space !== expectation.space || document.incarnation !== expectation.incarnation
      || document.changeId !== expectation.changeId || document.kind !== expectation.kind || storedRevision !== expectation.revision) {
      return { status: "unreadable", changeId: expectation.changeId };
    }
    return { status: "read", document };
  } catch { return { status: "unreadable", changeId: expectation.changeId }; }
}

export function readPolicyPlanDocument(documents: PolicyDocumentBytes, found: PolicyDocumentLocator, expectation: DocumentExpectation): PolicyDocumentRead<PolicyPlanDocument> {
  return readBytes(documents, found, { ...expectation, plan: true }, parsePolicyPlanDocument);
}

export function readPolicyChangeDocument(documents: PolicyDocumentBytes, found: PolicyDocumentLocator, expectation: DocumentExpectation): PolicyDocumentRead<PolicyChangeDocument> {
  return readBytes(documents, found, { ...expectation, plan: false }, parsePolicyChangeDocument);
}

export function openRecord(documents: readonly PolicyChangeDocument[], lifecycleUid: string): OpenPolicyRecord | { readonly status: "unreadable"; readonly changeId: string } | undefined {
  const uid = lifecycle(lifecycleUid);
  const obligations = documents.flatMap(document => document.obligations.filter(item => item.lifecycle === uid && item.mark.state !== "closed"));
  if (obligations.length === 0) return undefined;
  const principal = obligations[0]?.principal ?? fail("record has no principal");
  const ambiguous = obligations.find(item => !sameEntity(item.principal, principal));
  if (ambiguous !== undefined) {
    const document = documents.find(candidate => candidate.obligations.some(item => item.id === ambiguous.id));
    return { status: "unreadable", changeId: document?.changeId ?? fail("obligation has no document") };
  }
  const revisions = obligations.map(item => documents.find(document => document.obligations.some(candidate => candidate.id === item.id))?.revision ?? fail("obligation has no document"));
  const open = obligations.filter(item => item.mark.state === "open");
  const target = revisions.reduce((highest, value) => BigInt(value) > BigInt(highest) ? value : highest);
  const enforced = open.length === 0 ? target : open.map(item => {
    const value = documents.find(document => document.obligations.some(candidate => candidate.id === item.id))?.revision ?? fail("obligation has no revision");
    return String(BigInt(value) - 1n);
  }).reduce((lowest, value) => BigInt(value) < BigInt(lowest) ? value : lowest);
  return {
    lifecycle: uid, principal, ids: obligations.map(item => item.id).sort(), target, enforced,
    superseded: [...new Set(obligations.flatMap(item => item.superseded))].sort(),
    replace: obligations.every(item => item.replace), readSteps: obligations.some(item => item.readSteps),
  };
}
