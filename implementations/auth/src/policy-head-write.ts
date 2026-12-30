import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson } from "@cotal-ai/core";
import {
  appendRequestLog, ChannelTagLogMoved, ChannelTagStoreUnavailable, inspectRequestLog, policyLogFits, readRequestLog, type LogBinding, type RequestLogHistory,
} from "./channel-tag-log-broker.js";
import {
  changeKey, finished, intentKey, personForbidStep, policyHeadDocuments, policyTransition, recordedMember, waitSnapshot, type Built,
} from "./channel-tag-policy-head.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { policyDocumentLocator, policyDocumentName, readPolicyChangeDocument, readPolicyPlanDocument,
  type CutWaits, type PolicyChangeDocument, type PolicyDocumentBytes } from "./policy-change-document.js";
import { isPolicyPiece, withPolicyPieceRoom } from "./policy-document-pieces.js";
import { readPolicyInputs } from "./policy-input-document.js";
import { cutRuleDigest, readPolicyRecord, receiptKey } from "./policy-records.js";
import type { PolicyStores } from "./policy-store-broker.js";

export type PolicyHeadStore = Readonly<{ log: LogBinding; policy: PolicyStores }>;
export type PolicyPosition = { readonly incarnation: string; readonly sequence: number };
export type PolicyWriteBuild<T = undefined> = (head: RegistrationHead, documents: PolicyDocumentBytes, observation: T) => Built;
export type PolicyWriteReads = (head: RegistrationHead) => readonly string[];
export type PolicyWriteResult = Exclude<Built, { status: "next" }> | { status: "landed"; head: RegistrationHead; position: PolicyPosition }
  | { status: "unproved" | "moved" | "unknown" | "unavailable" | "full" }
  | { status: "unobserved"; cause: unknown };
export type PolicyRead = { status: "read"; head: RegistrationHead; position: PolicyPosition; documents: PolicyDocumentBytes; points: Readonly<RequestLogHistory["points"]> }
  | { status: "unavailable" };

const position = (store: PolicyHeadStore, history: RequestLogHistory): PolicyPosition => ({
  incarnation: store.log.placement.incarnation, sequence: history.snapshot?.revision ?? 0,
});

async function readNamed(store: PolicyHeadStore, names: readonly string[]): Promise<PolicyDocumentBytes | "unavailable"> {
  const found = await store.policy.readDocuments([...new Set(names)]);
  return found.status === "read" ? found.documents : "unavailable";
}

function newNames(previous: RegistrationHead, next: RegistrationHead): string[] {
  const held = new Set(policyHeadDocuments(previous));
  return policyHeadDocuments(next).filter(name => !held.has(name));
}

function orderedWaits(waits: CutWaits) {
  return {
    records: waits.records.map(({ lifecycle, ids }) => ({ lifecycle, ids: [...ids].sort() }))
      .sort((a, b) => a.lifecycle < b.lifecycle ? -1 : a.lifecycle > b.lifecycle ? 1 : 0),
    unresolved: waits.unresolved.map(wait => canonicalJson(wait)).sort(),
  };
}

function cutWaitsMatch(store: PolicyHeadStore, previous: RegistrationHead, document: PolicyChangeDocument, priorDocuments: PolicyDocumentBytes): boolean {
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

function recordMatchesHeads(previous: RegistrationHead, next: RegistrationHead, documents: PolicyDocumentBytes): boolean {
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
  documents: PolicyDocumentBytes, priorDocuments: PolicyDocumentBytes, inputs: string[]): boolean {
  if (!recordMatchesHeads(previous, next, documents)) return false;
  for (const [key, intent] of Object.entries(next.cut?.intents ?? {})) {
    if (intent.kind !== "cut" || isDeepStrictEqual(previous.cut?.intents[key], intent)) continue;
    const plan = readPolicyPlanDocument(withPolicyPieceRoom({ ...priorDocuments, ...documents }, store.policy.pieceRoom), intent.plan, { space: next.space,
      incarnation: store.log.placement.incarnation, changeId: intent.changeId, kind: "cut", revision: intent.base });
    if (plan.status !== "read" || plan.document.kind !== "cut" || cutRuleDigest(plan.document.rule) !== intent.rule) return false;
  }
  return Object.entries(next.cut?.changes ?? {}).every(([key, entry]) => {
    if (previous.cut?.changes[key]?.document.sha256 === entry.document.sha256) return true;
    const read = readPolicyChangeDocument(documents, entry.document, { space: next.space, incarnation: store.log.placement.incarnation,
      changeId: key.slice("policychange.".length), kind: entry.kind, revision: entry.revision });
    if (read.status !== "read" || entry.open === finished(read.document)) return false;
    const document = read.document;
    if (document.inputs && !previous.cut?.changes[key]) inputs.push(policyDocumentName(document.changeId, document.inputs));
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

async function proveBuiltDocuments(store: PolicyHeadStore, previous: RegistrationHead, built: Extract<Built, { status: "next" }>, priorDocuments: PolicyDocumentBytes) {
  for (const [name, bytes] of Object.entries(built.documents)) {
    const stored = await store.policy.putDocument(name, bytes);
    if (stored !== "stored") return "unproved" as const;
  }
  const tip = built.head.cut?.records;
  try {
    const record = tip && !isDeepStrictEqual(previous.cut?.records, tip) ? [policyDocumentName(tip.changeId, tip.document)] : [];
    const names = [...new Set([...newNames(previous, built.head), ...record])];
    const stored = await readNamed(store, names);
    if (stored === "unavailable" || !provedNames(stored, names)) return "unproved" as const;
    const inputs: string[] = [];
    if (!openMatchesDocuments(store, previous, built.head, stored, priorDocuments, inputs)) return "unproved" as const;
    return await proveInputs(store, inputs) ? "proved" as const : "unproved" as const;
  } catch { return "unproved" as const; }
}

function provedNames(documents: PolicyDocumentBytes, names: readonly string[]): boolean {
  return names.every(name => {
    const bytes = documents[name], [, token, digest] = name.split(".");
    return bytes !== undefined && token !== undefined && policyDocumentLocator(token, bytes).sha256 === digest;
  });
}

async function proveInputs(store: PolicyHeadStore, names: readonly string[]): Promise<boolean> {
  if (!names.length) return true;
  const documents = await readNamed(store, names);
  if (documents === "unavailable" || !provedNames(documents, names)) return false;
  for (const name of names) {
    if (isPolicyPiece(documents[name]!)) readPolicyInputs(name, documents, store.policy.pieceRoom);
  }
  return true;
}

/** A record that lands during a read says nothing about the reader, so the log is read again, at most eight
 *  times. Every other reason stays unavailable at once. */
async function readLogAgain(store: PolicyHeadStore): Promise<RequestLogHistory | "unavailable"> {
  for (let look = 1; ; look++) {
    try { return await readRequestLog(store.log); }
    catch (error) {
      if (error instanceof ChannelTagLogMoved && look < 8) continue;
      if (error instanceof ChannelTagStoreUnavailable) return "unavailable";
      throw error;
    }
  }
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
  documents: PolicyDocumentBytes): Promise<Built | { status: "unobserved"; cause: unknown }> {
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
    const history = await readLogAgain(store);
    if (history === "unavailable") return { status: "unavailable" };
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
  const history = await readLogAgain(store);
  if (history === "unavailable") return { status: "unavailable" };
  const head = history.snapshot?.head;
  if (head === undefined) return { status: "unavailable" };
  const documents = await readNamed(store, policyHeadDocuments(head));
  return documents === "unavailable" ? { status: "unavailable" } : { status: "read", head, position: position(store, history), documents, points: history.points };
}

export async function policyUnchanged(store: PolicyHeadStore, read: Extract<PolicyRead, { status: "read" }>) {
  const { state } = await inspectRequestLog(store.log);
  const sequence = state.last_seq;
  return { sequence, unchanged: sequence === read.position.sequence && store.log.proofs.witness.check(read.points, store.log.epoch) };
}
