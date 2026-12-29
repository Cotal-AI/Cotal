import type { RegistrationHead } from "./channel-tag-store.js";
import { changeKey, type PolicyChangeEntry } from "./channel-tag-policy-head.js";
import { openRecord, readPolicyChangeDocument, type CutChangeDocument, type PolicyChangeDocument, type PolicyDocumentBytes, type PolicyObligation } from "./policy-change-document.js";
import { sameIds, type PolicyLifecycleRun } from "./policy-lifecycle-run.js";

export type CutWaiting = "eviction" | "consumer" | "purge" | "decision" | "earlier-narrowing";
export type CutStanding =
  | { readonly status: "unreadable"; readonly changeId: string }
  | { readonly status: "read"; readonly affected: number; readonly reissued: number; readonly targetMissed: boolean;
      readonly waiting: readonly CutWaiting[]; readonly inForce: boolean };

const fail = (what: string): never => { throw new Error(`cut-standing: ${what}`); };

function incarnationOf(head: RegistrationHead): string {
  const value: unknown = "incarnation" in head ? head.incarnation : undefined;
  return typeof value === "string" && value.length > 0 ? value : fail("head incarnation is malformed");
}

function readChange(head: RegistrationHead, documents: PolicyDocumentBytes, changeId: string, entry: PolicyChangeEntry): PolicyChangeDocument | CutStanding {
  const read = readPolicyChangeDocument(documents, entry.document, { space: head.space, incarnation: incarnationOf(head), changeId, kind: entry.kind, revision: entry.revision });
  return read.status === "read" ? read.document : read;
}

const runNaming = (runs: Readonly<Record<string, PolicyLifecycleRun>>, obligation: PolicyObligation): PolicyLifecycleRun | undefined => {
  const run = runs[obligation.lifecycle];
  return run?.ids.includes(obligation.id) === true ? run : undefined;
};

/**
 * The steps left before a settle can take each open obligation in. They are the steps of its whole record, because one run does the
 * work of every change on the lifecycle. A complete run needs only its settle, so its last step stays named until then. Any other run
 * from before a join starts again.
 */
function ownWaiting(document: CutChangeDocument, documents: readonly PolicyChangeDocument[], runs: Readonly<Record<string, PolicyLifecycleRun>>): CutWaiting[] {
  const waiting: CutWaiting[] = [];
  for (const obligation of document.obligations) {
    if (obligation.mark.state !== "open") continue;
    const record = openRecord(documents, obligation.lifecycle), named = runNaming(runs, obligation);
    if (record === undefined || "status" in record) return fail("an open obligation has no readable record");
    const run = named !== undefined && (named.step === "complete" || sameIds(named.ids, record.ids)) ? named : undefined;
    const step = run?.step ?? "revoke", reads = run?.readSteps ?? record.readSteps;
    if (step === "revoke" || step === "evict" || !reads) waiting.push("eviction");
    if (reads && step !== "purge" && step !== "complete") waiting.push("consumer");
    if (reads) waiting.push("purge");
  }
  if (!document.decisionsServed && document.decisions.length > 0) waiting.push("decision");
  return waiting;
}

function waitSatisfied(waitIds: readonly string[], lifecycle: string, cutRevision: string, documents: readonly PolicyChangeDocument[]): boolean {
  const obligations = documents.flatMap(document => document.obligations).filter(row => row.lifecycle === lifecycle && waitIds.includes(row.id));
  if (obligations.length !== waitIds.length) return false;
  if (obligations.every(row => row.mark.state === "closed")) return true;
  const record = openRecord(documents, lifecycle);
  return record !== undefined && !("status" in record) && BigInt(record.enforced) >= BigInt(cutRevision);
}

/** Derives a cut's retained answer from the documents named by the head and provisional run evidence. */
export function cutStanding(head: RegistrationHead, documents: PolicyDocumentBytes, runs: Readonly<Record<string, PolicyLifecycleRun>>, changeId: string): CutStanding {
  const entry = head.cut?.changes[changeKey(changeId)];
  if (entry === undefined || entry.kind !== "cut") return { status: "unreadable", changeId };
  const source = readChange(head, documents, changeId, entry);
  if ("status" in source) return source;
  if (source.kind !== "cut") return fail("a cut entry names an end");
  const all: PolicyChangeDocument[] = [];
  for (const [key, named] of Object.entries(head.cut?.changes ?? {})) {
    const id = key.slice("policychange.".length), read = readChange(head, documents, id, named);
    if ("status" in read) return read;
    all.push(read);
  }
  for (const wait of source.waits.records) {
    if (wait.ids.some(id => !all.some(document => document.obligations.some(row => row.lifecycle === wait.lifecycle && row.id === id)))) return { status: "unreadable", changeId };
    const record = openRecord(all, wait.lifecycle);
    if (record !== undefined && "status" in record) return record;
  }
  for (const wait of source.waits.unresolved) if (!all.some(document => document.changeId === wait.endId && document.kind === "end-membership")) {
    return { status: "unreadable", changeId: wait.endId };
  }
  const earlier = source.waits.records.some(wait => {
    const ownOpen = source.obligations.some(row => row.lifecycle === wait.lifecycle && row.mark.state === "open");
    return !ownOpen && !waitSatisfied(wait.ids, wait.lifecycle, source.revision, all);
  })
    || source.waits.unresolved.some(wait => {
      const end = all.find(document => document.changeId === wait.endId && document.kind === "end-membership");
      if (end === undefined) return true;
      if (end.unresolved.some(principal => principal.kind === wait.principal.kind && principal.id === wait.principal.id)) return true;
      const results = end.obligations.filter(row => row.principal.kind === wait.principal.kind && row.principal.id === wait.principal.id);
      return results.some(row => !waitSatisfied([row.id], row.lifecycle, source.revision, all))
        || end.decisions.some(row => row.principal.kind === wait.principal.kind && row.principal.id === wait.principal.id) && !end.decisionsServed;
    });
  const waiting = [...new Set([...ownWaiting(source, all, runs), ...(earlier ? ["earlier-narrowing" as const] : [])])];
  const reissued = new Set(source.obligations.filter(row => {
    const mark = row.mark;
    return mark.state === "closed" && mark.replacement === "made";
  }).map(row => row.lifecycle)).size;
  return { status: "read", affected: source.affected, reissued,
    targetMissed: source.obligations.some(row => row.mark.state === "open" ? runNaming(runs, row)?.missed.includes(row.id) === true : row.mark.targetMissed), waiting, inForce: waiting.length === 0 };
}
