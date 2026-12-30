// Takes policy changes through the shipped builders for the smoke cells that need one. It checks nothing itself.
import type { AccessRule } from "../src/access-evaluator.js";
import {
  changeKey, commitCut, extendEnd, installIntent, intentKey, ownerKey, reservationKey, reserveChange, type Built, type PolicyHeadState,
} from "../src/channel-tag-policy-head.js";
import type { RegistrationHead } from "../src/channel-tag-store.js";
import {
  encodePolicyPlanDocument, openRecord, policyDocumentName, readPolicyChangeDocument,
  type OpenPolicyRecord, type PolicyChangeDocument, type PolicyDocumentBytes, type PolicyDocumentLocator, type PolicyEntity,
} from "../src/policy-change-document.js";
import { advanceRun, startRun, type PolicyLifecycleRun, type PolicyRunStep } from "../src/policy-lifecycle-run.js";
import { cutRuleDigest, readPolicyRecord, readPolicyRecords, receiptKey, type PolicyRecords, type PolicyRecordTip } from "../src/policy-records.js";
import type { PolicyHeadStore } from "../src/policy-head-write.js";
import type { PolicyStores } from "../src/policy-store-broker.js";

export const INCARNATION = "incarnation";
export const ATTEMPT_TIME = 1_700_000_000_000;
const ACKNOWLEDGED = 1_700_000_000_500;

export const emptyRecords = (): PolicyRecords => ({ at: undefined, rules: new Map(), receipts: new Map(), left: new Map(), forbids: new Map(), active: new Map() });

export async function brokerRecords(store: PolicyHeadStore, head: RegistrationHead): Promise<PolicyRecords> {
  const found = await readPolicyRecords(store.policy, head);
  if ("status" in found) throw new Error(`expected readable policy records, got ${found.status}`);
  return found;
}

export async function brokerRecord(store: { policy: PolicyStores }, head: RegistrationHead, tip = head.cut?.records) {
  if (!tip) throw new Error("fixture expected a policy record tip");
  const name = policyDocumentName(tip.changeId, tip.document), found = await store.policy.readDocuments([name]);
  if (found.status !== "read" || !found.documents[name]) throw new Error("fixture expected stored policy record bytes");
  return readPolicyRecord(head, tip, found.documents[name]);
}

/** Indexes the immutable documents held by a pure builder fixture. Broker cells use the shipped reader. */
export function fixtureRecords(head: RegistrationHead, documents: PolicyDocumentBytes): PolicyRecords {
  const rules = new Map(), receipts = new Map(), left = new Map(), forbids = new Map();
  const at = head.cut?.records;
  for (let tip: PolicyRecordTip | undefined = at; tip;) {
    const bytes = documents[policyDocumentName(tip.changeId, tip.document)];
    if (!bytes) throw new Error("fixture has no policy record for this head");
    const record = readPolicyRecord(head, tip, bytes);
    if (record.cut) {
      rules.set(record.cut.receipt.ruleId, record.cut.audit.after);
      receipts.set(receiptKey(record.cut.receipt.caller, record.cut.receipt.requestId), record.cut.receipt);
    }
    for (const entry of record.left ?? []) left.set(entry.changeId, entry);
    const audit = record.forbid?.audit;
    if (audit) {
      const rule = audit.op === "write" ? audit.after : audit.before;
      if (!forbids.has(rule.id)) forbids.set(rule.id, { rule, removed: audit.op === "remove" });
    }
    tip = record.previous ?? undefined;
  }
  const active = new Map([...forbids.values()].filter(({ removed }) => !removed).map(({ rule }) => [JSON.stringify([rule.who.id, rule.which.id]), rule]));
  return { at, rules, receipts, left, forbids, active };
}

export function fixtureCommitCut(head: RegistrationHead, documents: PolicyDocumentBytes, input: Parameters<typeof commitCut>[2]): Built {
  return commitCut(head, documents, input, fixtureRecords(head, documents));
}

/** One attempt: what it reserves, and the names its plan holds. */
export type TestRequest = {
  changeId: string; attempt: string; receiptKey: string; base: string;
  change: { kind: "cut"; rule: AccessRule } | { kind: "start" } | { kind: "end-membership"; person: string; interval?: string };
  altered: readonly PolicyEntity[]; reach: readonly PolicyEntity[]; unresolved: readonly PolicyEntity[];
};

/** The one open record of a lifecycle in these documents. */
export function recordIn(documents: readonly PolicyChangeDocument[], lifecycle: string): OpenPolicyRecord {
  const record = openRecord(documents, lifecycle);
  if (record === undefined || !("ids" in record)) throw new Error("the lifecycle has no readable open record");
  return record;
}

/** A run of the record at each of its steps, first to last, each step through the shipped function. `late` names the obligations that the acknowledgement of its kick comes too late for. */
export function runSteps(record: OpenPolicyRecord, stored?: PolicyLifecycleRun, late: readonly string[] = []): [PolicyLifecycleRun, ...PolicyLifecycleRun[]] {
  const steps: readonly PolicyRunStep[] = record.readSteps ? ["evict", "consumer", "purge", "complete"] : ["evict", "complete"];
  let run = startRun(stored, record);
  const runs: [PolicyLifecycleRun, ...PolicyLifecycleRun[]] = [run];
  for (const step of steps) {
    const moved = advanceRun(run, run, record, { step, ackAt: ACKNOWLEDGED, missed: step === "evict" ? late : [] });
    if (moved.status !== "next") throw new Error(`the run answered ${moved.status} at ${step}`);
    run = moved.run;
    runs.push(run);
  }
  return runs;
}
export const completeRun = (record: OpenPolicyRecord, stored?: PolicyLifecycleRun, late: readonly string[] = []): PolicyLifecycleRun => {
  const runs = runSteps(record, stored, late);
  return runs[runs.length - 1] ?? runs[0];
};

/** The builders over one space, with every document they return kept as a store keeps it. A name carries its digest, so nothing is ever replaced. */
export function policyChangeFixture(space: string, incarnation = INCARNATION) {
  const documents: Record<string, Uint8Array> = {};
  let tokens = 0;
  const nextToken = (): string => (++tokens).toString(16).padStart(32, "f");
  const keep = (built: Built): RegistrationHead => {
    if (built.status !== "next") throw new Error(`the builder answered ${built.status}`);
    Object.assign(documents, built.documents);
    return built.head;
  };
  const reservationOf = (request: TestRequest, head?: RegistrationHead, now = ATTEMPT_TIME): PolicyHeadState["reservations"][string] => {
    const { change } = request;
    const row = { v: 1 as const, changeId: request.changeId, attempt: request.attempt, kind: change.kind,
      receiptKey: request.receiptKey, base: request.base, deadline: now + 100_000 };
    if (change.kind === "cut") return { ...row, kind: "cut" };
    if (change.kind === "start") return { ...row, kind: "start" };
    return { ...row, kind: "end-membership", person: change.person, interval: change.interval ?? head?.members[ownerKey(change.person)] ?? "interval-1" };
  };
  const planFor = (request: TestRequest): PolicyDocumentLocator => {
    const encoded = encodePolicyPlanDocument({ v: 1, space, incarnation, changeId: request.changeId, kind: request.change.kind,
      base: request.base, altered: request.altered, reach: request.reach, unresolved: request.unresolved,
      ...(request.change.kind === "cut" ? { rule: request.change.rule } : {}) }, nextToken());
    documents[encoded.name] = encoded.bytes;
    return encoded.locator;
  };
  /** The row a reservation and an intent have in the head, for a cell that writes the head itself. */
  const reservationRow = (request: TestRequest, head?: RegistrationHead): [string, Record<string, unknown>] => [reservationKey(request.changeId), reservationOf(request, head)];
  const intentRow = (request: TestRequest, head?: RegistrationHead): [string, Record<string, unknown>] =>
    [intentKey(request.changeId), { ...reservationOf(request, head), plan: planFor(request), ...(request.change.kind === "cut" ? { rule: cutRuleDigest(request.change.rule) } : {}) }];
  const reserve = (head: RegistrationHead, request: TestRequest): Built => reserveChange(head, reservationOf(request, head), ATTEMPT_TIME,
    request.change.kind === "cut" ? fixtureRecords(head, documents) : undefined);
  const install = (head: RegistrationHead, request: TestRequest): Built =>
    installIntent(head, documents, { changeId: request.changeId, attempt: request.attempt, change: request.change, plan: planFor(request) });
  /** The document the head names for a change, read as the shipped readers read it. */
  const documentOf = (head: RegistrationHead, changeId: string): PolicyChangeDocument => {
    const entry = head.cut?.changes[changeKey(changeId)];
    if (entry === undefined) throw new Error("the head names no such change");
    const read = readPolicyChangeDocument(documents, entry.document, { space, incarnation, changeId, kind: entry.kind, revision: entry.revision });
    if (read.status !== "read") throw new Error("the change's document does not read");
    return read.document;
  };
  const openDocuments = (head: RegistrationHead): PolicyChangeDocument[] => Object.entries(head.cut?.changes ?? {})
    .filter(([, entry]) => entry.open).map(([key]) => documentOf(head, key.slice(changeKey("0".repeat(32)).length - 32)));
  const recordOf = (head: RegistrationHead, lifecycle: string): OpenPolicyRecord => recordIn(openDocuments(head), lifecycle);
  return { documents, nextToken, keep, reservationOf, planFor, reservationRow, intentRow, reserve, install, documentOf, openDocuments, recordOf };
}

/** Ordinary-end fixtures with no live roots; their swept marks still supply a whole empty reading. */
export function sweepOrdinary(head: RegistrationHead, documents: PolicyDocumentBytes,
  input: Pick<Parameters<typeof extendEnd>[2], "changeId" | "token" | "results">): Built {
  const person = head.cut?.changes[changeKey(input.changeId)]?.person;
  if (!person) throw new Error("fixture expected an ordinary end");
  return extendEnd(head, documents, { ...input, keys: [{ person, swept: true }] }, new Map());
}
