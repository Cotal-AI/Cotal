import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson, isDerivedOwner, parseAgentUid } from "@cotal-ai/core";
import type { AccessRule } from "./access-evaluator.js";
import { assertLiteralReadTarget, type PersonReadForbid } from "./access-rule-record.js";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { parseCutRule, policyDocumentLocator, policyDocumentName, type PolicyDocumentLocator, type PolicyEntity } from "./policy-change-document.js";
import type { PolicyStores } from "./policy-store-broker.js";

export type PolicyRecordTip = { n: number; changeId: string; document: PolicyDocumentLocator; forbids: number };
export type CutAudit = { v: 1; seq: number; op: "write"; writer: PolicyEntity; at: number; before: null; after: AccessRule };
export type CutReceipt = {
  v: 1; caller: PolicyEntity; requestId: string; inputDigest: string; target: string; ruleId: string; revision: string;
  changed: boolean; affected: number; at: number;
};
type ForbidAuditBase = { v: 1; seq: number; writer: "local operator"; at: number };
export type ForbidAudit = ForbidAuditBase & ({ op: "write"; before: null; after: PersonReadForbid } | { op: "remove"; before: PersonReadForbid; after: null });
export type LeftCut = { changeId: string; revision: string; document: PolicyDocumentLocator };
type RecordContents = { cut?: { audit: CutAudit; receipt: CutReceipt }; left?: readonly LeftCut[]; forbid?: { audit: ForbidAudit } };
type PolicyRecord = RecordContents & { v: 1; space: string; incarnation: string; n: number; previous: PolicyRecordTip | null };
type ForbidState = { rule: PersonReadForbid; removed: boolean };
export type PolicyRecords = {
  at: PolicyRecordTip | undefined; rules: ReadonlyMap<string, AccessRule>; receipts: ReadonlyMap<string, CutReceipt>;
  left: ReadonlyMap<string, LeftCut>; forbids: ReadonlyMap<string, ForbidState>;
  active: ReadonlyMap<string, PersonReadForbid>;
};

const ID = /^[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const REQUEST = /^[A-Za-z0-9_-]{1,64}$/;
const fail = (): never => { throw new Error("policy record is unreadable"); };
const text = (value: unknown, pattern: RegExp): string => typeof value === "string" && pattern.test(value) ? value : fail();
const count = (value: unknown, minimum = 0): number => typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : fail();
const nonempty = (value: unknown): string => typeof value === "string" && value.length > 0 ? value : fail();
const revision = (value: unknown): string => typeof value === "string" && value.length <= 20 && isTagPolicyRevision(value) ? value : fail();

function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const keys = Object.keys(value);
  if (!required.every(key => keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) return fail();
  return value as Record<string, unknown>;
}

function entity(value: unknown): PolicyEntity {
  const row = exact(value, ["kind", "id"]);
  if (row.kind === "person" && typeof row.id === "string" && isDerivedOwner(row.id)) return { kind: "person", id: row.id };
  return row.kind === "agent" ? { kind: "agent", id: parseAgentUid(row.id) } : fail();
}

function locator(value: unknown): PolicyDocumentLocator {
  const row = exact(value, ["token", "sha256"]);
  return { token: text(row.token, ID), sha256: text(row.sha256, DIGEST) };
}

export function parsePolicyRecordTip(value: unknown): PolicyRecordTip {
  const row = exact(value, ["n", "changeId", "document", "forbids"]);
  const n = count(row.n, 1), forbids = count(row.forbids);
  if (forbids > n) return fail();
  return { n, changeId: text(row.changeId, ID), document: locator(row.document), forbids };
}

function cutTarget(rule: AccessRule): string {
  return rule.who.kind === "agent" && "id" in rule.who && typeof rule.who.id === "string" ? rule.who.id : fail();
}

export const cutRuleDigest = (rule: AccessRule): string => createHash("sha256").update(canonicalJson(rule)).digest("hex");

export function parseCutAudit(value: unknown): CutAudit {
  const row = exact(value, ["v", "seq", "op", "writer", "at", "before", "after"]);
  if (row.v !== 1 || row.op !== "write" || row.before !== null) return fail();
  return { v: 1, seq: count(row.seq, 1), op: "write", writer: entity(row.writer), at: count(row.at, 1), before: null, after: parseCutRule(row.after) };
}

export function parseCutReceipt(value: unknown): CutReceipt {
  const row = exact(value, ["v", "caller", "requestId", "inputDigest", "target", "ruleId", "revision", "changed", "affected", "at"]);
  if (row.v !== 1 || typeof row.changed !== "boolean") return fail();
  return { v: 1, caller: entity(row.caller), requestId: text(row.requestId, REQUEST), inputDigest: text(row.inputDigest, DIGEST),
    target: parseAgentUid(row.target), ruleId: text(row.ruleId, ID), revision: revision(row.revision), changed: row.changed,
    affected: count(row.affected), at: count(row.at, 1) };
}

export function receiptKey(caller: PolicyEntity, requestId: string): string {
  const who = entity(caller);
  return `cutreq.${who.kind}.${who.id}.${text(requestId, REQUEST)}`;
}

export function parsePersonReadForbid(value: unknown): PersonReadForbid {
  const row = exact(value, ["v", "id", "who", "action", "which", "effect", "createdAt"]);
  const who = exact(row.who, ["kind", "id"]), which = exact(row.which, ["kind", "id"]);
  if (row.v !== 1 || row.action !== "read" || row.effect !== "may-not" || who.kind !== "person" || which.kind !== "channel"
    || typeof who.id !== "string" || typeof which.id !== "string") return fail();
  assertLiteralReadTarget(who.id, which.id);
  return { v: 1, id: text(row.id, ID), who: { kind: "person", id: who.id }, action: "read",
    which: { kind: "channel", id: which.id }, effect: "may-not", createdAt: count(row.createdAt, 1) };
}

function parseForbidAudit(value: unknown): ForbidAudit {
  const row = exact(value, ["v", "seq", "op", "writer", "at", "before", "after"]);
  if (row.v !== 1 || row.writer !== "local operator") return fail();
  const base: ForbidAuditBase = { v: 1, writer: row.writer, seq: count(row.seq, 1), at: count(row.at, 1) };
  if (row.op === "write" && row.before === null) {
    const rule = parsePersonReadForbid(row.after);
    return base.at === rule.createdAt ? { ...base, op: "write", before: null, after: rule } : fail();
  }
  return row.op === "remove" && row.after === null ? { ...base, op: "remove", before: parsePersonReadForbid(row.before), after: null } : fail();
}

function parseRecord(value: unknown): PolicyRecord {
  const row = exact(value, ["v", "space", "incarnation", "n", "previous"], ["cut", "left", "forbid"]);
  const n = count(row.n, 1), previous = row.previous === null ? null : parsePolicyRecordTip(row.previous);
  if (row.v !== 1 || (previous?.n ?? 0) !== n - 1) return fail();
  const base: PolicyRecord = { v: 1, space: nonempty(row.space), incarnation: nonempty(row.incarnation), n, previous };
  if (Object.hasOwn(row, "forbid")) {
    if (Object.hasOwn(row, "cut") || Object.hasOwn(row, "left")) return fail();
    return { ...base, forbid: { audit: parseForbidAudit(exact(row.forbid, ["audit"]).audit) } };
  }
  if (Object.hasOwn(row, "cut")) {
    const cut = exact(row.cut, ["audit", "receipt"]), audit = parseCutAudit(cut.audit), receipt = parseCutReceipt(cut.receipt);
    const rule = audit.after, author = rule.author.kind === "person" ? { kind: "person", id: rule.author.id } : { kind: "agent", id: rule.author.agentUid };
    if (receipt.ruleId !== rule.id || receipt.target !== cutTarget(rule) || !isDeepStrictEqual(receipt.caller, audit.writer)
      || !isDeepStrictEqual(receipt.caller, author)) return fail();
    base.cut = { audit, receipt };
  }
  if (Object.hasOwn(row, "left")) {
    if (!Array.isArray(row.left) || row.left.length === 0) return fail();
    base.left = row.left.map(value => {
      const item = exact(value, ["changeId", "revision", "document"]);
      return { changeId: text(item.changeId, ID), revision: revision(item.revision), document: locator(item.document) };
    });
  }
  return base.cut || base.left ? base : fail();
}

const forbidDelta = (record: PolicyRecord): number => !record.forbid ? 0 : record.forbid.audit.op === "write" ? 1 : -1;

export function readPolicyRecord(head: RegistrationHead, tip: PolicyRecordTip, bytes: Uint8Array): PolicyRecord {
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes), record = parseRecord(JSON.parse(decoded));
  const audit = record.forbid?.audit;
  const id = record.cut?.receipt.ruleId ?? (audit ? (audit.op === "write" ? audit.after : audit.before).id : record.left?.[0]?.changeId);
  if (canonicalJson(record) !== decoded || policyDocumentLocator(tip.document.token, bytes).sha256 !== tip.document.sha256
    || record.space !== head.space || !("incarnation" in head) || record.incarnation !== head.incarnation
    || record.n !== tip.n || id !== tip.changeId || tip.forbids !== (record.previous?.forbids ?? 0) + forbidDelta(record)) return fail();
  return record;
}

export function encodePolicyRecord(head: Pick<RegistrationHead, "space" | "cut"> & { incarnation?: unknown }, changeId: string, token: string, contents: RecordContents) {
  const previous = head.cut?.records ?? null, record = parseRecord({ v: 1, space: head.space,
    incarnation: "incarnation" in head ? head.incarnation : undefined, n: (previous?.n ?? 0) + 1, previous, ...contents });
  const bytes = new TextEncoder().encode(canonicalJson(record)), document = policyDocumentLocator(token, bytes);
  const tip = parsePolicyRecordTip({ n: record.n, changeId, document, forbids: (previous?.forbids ?? 0) + forbidDelta(record) });
  return { tip, name: policyDocumentName(changeId, document), bytes };
}

const pairKey = (person: string, channel: string) => JSON.stringify([person, channel]);
export function activePersonForbid(records: PolicyRecords, person: string, channel: string): PersonReadForbid | undefined {
  return records.active.get(pairKey(person, channel));
}

type Index = { at: PolicyRecords["at"]; rules: Map<string, AccessRule>; receipts: Map<string, CutReceipt>;
  left: Map<string, LeftCut>; forbids: Map<string, ForbidState>; active: Map<string, PersonReadForbid>; auditSeq: number };
const cache = new WeakMap<PolicyStores, Index>();

function applyRecord(index: Index, record: PolicyRecord, tip: PolicyRecordTip) {
  const audit = record.cut?.audit ?? record.forbid?.audit;
  if (audit && audit.seq <= index.auditSeq) return fail();
  if (audit) index.auditSeq = audit.seq;
  if (record.cut) {
    const { audit, receipt } = record.cut, key = receiptKey(receipt.caller, receipt.requestId);
    if (index.rules.has(receipt.ruleId) || index.forbids.has(receipt.ruleId) || index.receipts.has(key)) return fail();
    index.rules.set(receipt.ruleId, audit.after);
    index.receipts.set(key, receipt);
  }
  for (const entry of record.left ?? []) {
    if (index.left.has(entry.changeId) || !index.rules.has(entry.changeId)) return fail();
    index.left.set(entry.changeId, entry);
  }
  if (record.forbid) {
    const { audit } = record.forbid, rule = audit.op === "write" ? audit.after : audit.before, key = pairKey(rule.who.id, rule.which.id);
    if (audit.op === "write") {
      if (index.rules.has(rule.id) || index.forbids.has(rule.id) || index.active.has(key)) return fail();
      index.active.set(key, rule);
    } else {
      if (!isDeepStrictEqual(index.active.get(key), rule)) return fail();
      index.active.delete(key);
    }
    index.forbids.set(rule.id, { rule, removed: audit.op === "remove" });
  }
  if (index.active.size !== tip.forbids) return fail();
}

/** A cold reader walks the entire immutable chain. Records are never removed and this bucket has no byte limit;
 * enabling writes needs a rate bound or disk reserve so repeated settings/removals cannot exhaust storage needed for ends. */
export async function readPolicyRecords(store: PolicyStores, head: RegistrationHead): Promise<PolicyRecords | { status: "unreadable" | "unavailable" }> {
  if (head.space !== store.placement.space || !("incarnation" in head) || head.incarnation !== store.placement.incarnation) return { status: "unreadable" };
  const at = head.cut?.records, remembered = cache.get(store);
  const base = remembered && (remembered.at?.n ?? 0) <= (at?.n ?? 0) ? remembered : undefined;
  const newestAudit = head.auditSeq ?? 0;
  if (base && isDeepStrictEqual(at, base.at)) return base.auditSeq <= newestAudit ? base : { status: "unreadable" };
  const pending: { record: PolicyRecord; tip: PolicyRecordTip }[] = [];
  let tip = at;
  try {
    while (tip && tip.n > (base?.at?.n ?? 0)) {
      const name = policyDocumentName(tip.changeId, tip.document);
      const found = await store.readDocuments([name]).catch(() => undefined);
      if (!found) return { status: "unavailable" };
      if (found.status !== "read") return { status: "unavailable" };
      const bytes = found.documents[name];
      if (!bytes) return { status: "unreadable" };
      const record = readPolicyRecord(head, tip, bytes);
      pending.push({ record, tip });
      tip = record.previous ?? undefined;
    }
    if (!isDeepStrictEqual(tip, base?.at)) return { status: "unreadable" };
    const index: Index = { at, rules: new Map(base?.rules), receipts: new Map(base?.receipts), left: new Map(base?.left),
      forbids: new Map(base?.forbids), active: new Map(base?.active), auditSeq: base?.auditSeq ?? 0 };
    for (const { record, tip } of pending.reverse()) applyRecord(index, record, tip);
    if (index.auditSeq > newestAudit) return { status: "unreadable" };
    if ((cache.get(store)?.at?.n ?? 0) <= (at?.n ?? 0)) cache.set(store, index);
    return index;
  } catch { return { status: "unreadable" }; }
}
