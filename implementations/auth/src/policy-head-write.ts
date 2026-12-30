import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson } from "@cotal-ai/core";
import {
  appendRequestLog, ChannelTagStoreUnavailable, policyLogFits, readRequestLog, type LogBinding, type RequestLogHistory,
} from "./channel-tag-log-broker.js";
import {
  changeKey, finished, intentKey, personForbidStep, policyHeadDocuments, policyTransition, recordedMember, waitSnapshot, type Built,
} from "./channel-tag-policy-head.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { parsePolicyChangeDocument, policyDocumentLocator, policyDocumentName, readPolicyChangeDocument, readPolicyPlanDocument, type CutWaits, type PolicyChangeDocument } from "./policy-change-document.js";
import { cutRuleDigest, readPolicyRecord, receiptKey } from "./policy-records.js";
import type { PolicyStores } from "./policy-store-broker.js";

export type PolicyHeadStore = Readonly<{ log: LogBinding; policy: PolicyStores }>;
export type PolicyPosition = { readonly incarnation: string; readonly sequence: number };
export type PolicyWriteBuild<T = undefined> = (head: RegistrationHead, documents: Readonly<Record<string, Uint8Array>>, observation: T) => Built;
export type PolicyWriteReads = (head: RegistrationHead) => readonly string[];
export type PolicyWriteResult = Exclude<Built, { status: "next" }> | { status: "landed"; head: RegistrationHead; position: PolicyPosition }
  | { status: "unproved" | "moved" | "unknown" | "unavailable" | "full" }
  | { status: "unobserved"; cause: unknown };
export type PolicyRead = { status: "read"; head: RegistrationHead; position: PolicyPosition; documents: Readonly<Record<string, Uint8Array>>; points: Readonly<RequestLogHistory["points"]> }
  | { status: "unavailable" };

const position = (store: PolicyHeadStore, history: RequestLogHistory): PolicyPosition => ({
  incarnation: store.log.placement.incarnation, sequence: history.snapshot?.revision ?? 0,
});

async function readNamed(store: PolicyHeadStore, names: readonly string[]): Promise<Readonly<Record<string, Uint8Array>> | "unavailable"> {
  const found = await store.policy.readDocuments([...new Set(names)]);
  return found.status === "read" ? found.documents : "unavailable";
}

function newNames(previous: RegistrationHead, next: RegistrationHead): string[] {
  const held = new Set(policyHeadDocuments(previous));
  return policyHeadDocuments(next).filter(name => !held.has(name));
}

function newInputNames(previous: RegistrationHead, built: Extract<Built, { status: "next" }>): string[] {
  const previousChanges = new Set(Object.keys(previous.cut?.changes ?? {})), names: string[] = [];
  const before = previous.cut?.records, after = built.head.cut?.records;
  const recordName = after && !isDeepStrictEqual(before, after) ? policyDocumentName(after.changeId, after.document) : undefined;
  for (const [name, bytes] of Object.entries(built.documents)) {
    if (name === recordName) continue;
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const document = parsePolicyChangeDocument(value), input = document.inputs;
    if (input !== undefined && !previousChanges.has(`policychange.${document.changeId}`)) names.push(policyDocumentName(document.changeId, input));
  }
  return names;
}

function orderedWaits(waits: CutWaits) {
  return {
    records: waits.records.map(({ lifecycle, ids }) => ({ lifecycle, ids: [...ids].sort() }))
      .sort((a, b) => a.lifecycle < b.lifecycle ? -1 : a.lifecycle > b.lifecycle ? 1 : 0),
    unresolved: waits.unresolved.map(wait => canonicalJson(wait)).sort(),
  };
}

function cutWaitsMatch(store: PolicyHeadStore, previous: RegistrationHead, document: PolicyChangeDocument, priorDocuments: Readonly<Record<string, Uint8Array>>): boolean {
  if (document.kind !== "cut") return false;
  const open: PolicyChangeDocument[] = [];
  for (const [key, entry] of Object.entries(previous.cut?.changes ?? {})) {
    if (!entry.open) continue;
    const read = readPolicyChangeDocument(priorDocuments, entry.document, { space: previous.space, incarnation: store.log.placement.incarnation,
      changeId: key.slice("policychange.".length), kind: entry.kind, revision: entry.revision });
    if (read.status !== "read" || finished(read.document) || read.document.kind === "end-membership" && read.document.keys[0]?.person !== entry.person) return false;
    open.push(read.document);
  }
  return isDeepStrictEqual(orderedWaits(document.waits), orderedWaits(waitSnapshot([...open, document])));
}

function recordMatchesHeads(previous: RegistrationHead, next: RegistrationHead, documents: Readonly<Record<string, Uint8Array>>): boolean {
  const before = previous.cut?.records, after = next.cut?.records;
  if (!after || isDeepStrictEqual(before, after)) return true;
  try {
    const bytes = documents[policyDocumentName(after.changeId, after.document)];
    if (!bytes) return false;
    const record = readPolicyRecord(next, after, bytes);
    if (!isDeepStrictEqual(record.previous, before ?? null)) return false;
    const left = Object.entries(previous.cut?.changes ?? {}).flatMap(([key, entry]) => entry.kind === "cut" && !next.cut?.changes[key]
      ? [{ changeId: key.slice("policychange.".length), revision: entry.revision, document: entry.document }] : []);
    const order = (rows: typeof left) => rows.sort((a, b) => a.changeId < b.changeId ? -1 : a.changeId > b.changeId ? 1 : 0);
    if (!isDeepStrictEqual(order([...(record.left ?? [])]), order(left))) return false;
    const step = personForbidStep(previous, next);
    if (step === "set") return record.forbid?.audit.op === "write" && record.forbid.audit.seq === next.auditSeq
      && recordedMember(previous, record.forbid.audit.after.who.id);
    if (step === "remove") return record.forbid?.audit.op === "remove" && record.forbid.audit.seq === next.auditSeq;
    const entry = next.cut?.changes[changeKey(after.changeId)], intent = previous.cut?.intents[intentKey(after.changeId)];
    if (entry?.kind !== "cut" || previous.cut?.changes[changeKey(after.changeId)]) return !record.cut && !record.forbid && left.length > 0;
    const cut = record.cut;
    return cut !== undefined && intent?.kind === "cut" && cut.audit.seq === next.auditSeq && cut.receipt.revision === entry.revision
      && cutRuleDigest(cut.audit.after) === intent.rule && receiptKey(cut.receipt.caller, cut.receipt.requestId) === intent.receiptKey;
  } catch { return false; }
}

/** Reads skip a closed change, so an entry says that it is closed only when its document is finished. The transition check holds an entry whose bytes stay the same. */
function openMatchesDocuments(store: PolicyHeadStore, previous: RegistrationHead, next: RegistrationHead,
  documents: Readonly<Record<string, Uint8Array>>, priorDocuments: Readonly<Record<string, Uint8Array>>): boolean {
  if (!recordMatchesHeads(previous, next, documents)) return false;
  for (const [key, intent] of Object.entries(next.cut?.intents ?? {})) {
    if (intent.kind !== "cut" || isDeepStrictEqual(previous.cut?.intents[key], intent)) continue;
    const plan = readPolicyPlanDocument({ ...priorDocuments, ...documents }, intent.plan, { space: next.space,
      incarnation: store.log.placement.incarnation, changeId: intent.changeId, kind: "cut", revision: intent.base });
    if (plan.status !== "read" || plan.document.kind !== "cut" || cutRuleDigest(plan.document.rule) !== intent.rule) return false;
  }
  return Object.entries(next.cut?.changes ?? {}).every(([key, entry]) => {
    if (previous.cut?.changes[key]?.document.sha256 === entry.document.sha256) return true;
    const read = readPolicyChangeDocument(documents, entry.document, { space: next.space, incarnation: store.log.placement.incarnation,
      changeId: key.slice("policychange.".length), kind: entry.kind, revision: entry.revision });
    if (read.status !== "read" || entry.open === finished(read.document)) return false;
    const document = read.document;
    if (document.kind === "cut") {
      const old = previous.cut?.changes[key];
      if (!old) return cutWaitsMatch(store, previous, document, priorDocuments);
      const before = readPolicyChangeDocument(priorDocuments, old.document, { space: previous.space, incarnation: store.log.placement.incarnation,
        changeId: document.changeId, kind: "cut", revision: old.revision });
      return before.status === "read" && before.document.kind === "cut" && isDeepStrictEqual(before.document.waits, document.waits);
    }
    if (document.kind === "end-membership") return document.keys[0]?.person === entry.person;
    if (document.kind !== "start" || previous.cut?.changes[key]) return true;
    const people = new Set(document.keys.map(row => row.person));
    return Object.entries(previous.cut?.changes ?? {}).every(([name, row]) => row.kind !== "end-membership" || !row.open
      || next.cut?.changes[name]?.later === (row.later || (row.person !== undefined && people.has(row.person) ? true : undefined)));
  });
}

async function proveBuiltDocuments(store: PolicyHeadStore, previous: RegistrationHead, built: Extract<Built, { status: "next" }>, priorDocuments: Readonly<Record<string, Uint8Array>>) {
  for (const [name, bytes] of Object.entries(built.documents)) {
    const stored = await store.policy.putDocument(name, bytes);
    if (stored !== "stored") return "unproved" as const;
  }
  const tip = built.head.cut?.records;
  let names: string[];
  try {
    const record = tip && !isDeepStrictEqual(previous.cut?.records, tip) ? [policyDocumentName(tip.changeId, tip.document)] : [];
    names = [...new Set([...newNames(previous, built.head), ...newInputNames(previous, built), ...record])];
  } catch { return "unproved" as const; }
  const first = await readNamed(store, names);
  if (first === "unavailable") return "unproved" as const;
  for (const name of names) {
    const bytes = first[name];
    let actual: string;
    try { actual = bytes === undefined ? "" : policyDocumentLocator(name.split(".")[1] ?? "", bytes).sha256; }
    catch { return "unproved" as const; }
    if (bytes === undefined || actual !== name.split(".")[2]) return "unproved" as const;
  }
  return openMatchesDocuments(store, previous, built.head, first, priorDocuments) ? "proved" as const : "unproved" as const;
}

async function classifyUnknown(store: PolicyHeadStore, sent: RequestLogHistory, id: string) {
  let current: RequestLogHistory;
  try { current = await readRequestLog(store.log); } catch { return { status: "unknown" as const }; }
  const wanted = `${store.log.placement.incarnation}:${id}`, at = (sent.points.at(-1)?.seq ?? 0) + 1;
  // After compaction the log alone cannot classify an entry older than the point before the checkpoint.
  const found = current.points.find(point => point.seq === at);
  if (found?.id === wanted) return { status: "landed" as const };
  if (found !== undefined) return { status: "moved" as const };
  return { status: "unknown" as const };
}

async function observeHead<T>(input: { observe: (head: RegistrationHead) => Promise<T>; build: PolicyWriteBuild<T> }, head: RegistrationHead,
  documents: Readonly<Record<string, Uint8Array>>): Promise<Built | { status: "unobserved"; cause: unknown }> {
  let observed: T;
  try { observed = await input.observe(head); }
  catch (cause) { return { status: "unobserved", cause }; }
  return input.build(head, documents, observed);
}

/** Stores documents first and appends one policy head on the exact retained-log position it read. */
export function writePolicyHead<T>(store: PolicyHeadStore, input: { reads: PolicyWriteReads; observe: (head: RegistrationHead) => Promise<T>; build: PolicyWriteBuild<T>; admitted?: () => boolean }): Promise<PolicyWriteResult>;
export function writePolicyHead(store: PolicyHeadStore, input: { reads: PolicyWriteReads; observe?: undefined; build: PolicyWriteBuild; admitted?: () => boolean }): Promise<PolicyWriteResult>;
export async function writePolicyHead<T>(store: PolicyHeadStore, input: { reads: PolicyWriteReads; admitted?: () => boolean } & (
  { observe?: undefined; build: PolicyWriteBuild } | { observe: (head: RegistrationHead) => Promise<T>; build: PolicyWriteBuild<T> }
)): Promise<PolicyWriteResult> {
  for (let collision = 0; collision < 8; collision++) {
    let history: RequestLogHistory;
    try { history = await readRequestLog(store.log); }
    catch (error) { if (error instanceof ChannelTagStoreUnavailable) return { status: "unavailable" }; throw error; }
    const head = history.snapshot?.head;
    if (head === undefined) return { status: "unavailable" };
    const documents = await readNamed(store, input.reads(head));
    if (documents === "unavailable") return { status: "unavailable" };
    const built = input.observe === undefined ? input.build(head, documents, undefined) : await observeHead(input, head, documents);
    if (built.status !== "next") return built;
    const kind = policyTransition(head, built.head);
    if (kind === undefined) throw new Error("ChannelTagTransitionUnproved: invalid policy successor");
    if (!policyLogFits(store.log, history, built.head, kind)) return { status: "full" };
    if (await proveBuiltDocuments(store, head, built, documents) !== "proved") return { status: "unproved" };
    const id = randomUUID();
    let result: Awaited<ReturnType<typeof appendRequestLog>>;
    try { result = await appendRequestLog(store.log, history, built.head, { kind, epoch: store.log.epoch }, id, undefined, undefined, input.admitted); }
    catch (error) { if (error instanceof ChannelTagStoreUnavailable) return { status: "unavailable" }; throw error; }
    const written = { incarnation: store.log.placement.incarnation, sequence: (history.points.at(-1)?.seq ?? 0) + 1 };
    if (result === "landed") return { status: "landed", head: built.head, position: written };
    if (result === "unavailable") return { status: "unavailable" };
    if (result === "unknown") {
      const classified = await classifyUnknown(store, history, id);
      if (classified.status === "landed") return { status: "landed", head: built.head, position: written };
      if (classified.status === "unknown") return classified;
    }
  }
  return { status: "moved" };
}

export async function readPolicy(store: PolicyHeadStore): Promise<PolicyRead> {
  let history: RequestLogHistory;
  try { history = await readRequestLog(store.log); }
  catch (error) { if (error instanceof ChannelTagStoreUnavailable) return { status: "unavailable" }; throw error; }
  const head = history.snapshot?.head;
  if (head === undefined) return { status: "unavailable" };
  const documents = await readNamed(store, policyHeadDocuments(head));
  return documents === "unavailable" ? { status: "unavailable" } : { status: "read", head, position: position(store, history), documents, points: history.points };
}
