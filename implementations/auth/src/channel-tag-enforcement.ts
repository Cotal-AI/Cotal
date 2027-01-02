/**
 * Dormant enforcement of open credential obligations. Membership ends and enablement need their
 * own sweep after each revocation, removal and resume, so they cannot be enabled by this worker.
 * Missing or damaged person roots keep their obligations fenced. An agent can start a new lifecycle.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { makeDeliveryAdminEvictor } from "./barrier-evict.js";
import { logTime } from "./channel-tag-log-broker.js";
import { policyOf, settle, settleDocuments } from "./channel-tag-policy-head.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { membershipBeforeBranch, type FencePosition } from "./cut-fence-reads.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import { openRecord, readPolicyChangeDocument, type PolicyChangeDocument, type PolicyDocumentBytes } from "./policy-change-document.js";
import { boundedEnforcement, enforcementIO, enforcementSleep } from "./policy-enforcement-io.js";
import { readPolicy, writePolicyHead, type PolicyHeadStore } from "./policy-head-write.js";
import { advanceRun, sameIds, startRun, type PolicyLifecycleRun, type PolicyRunProgress } from "./policy-lifecycle-run.js";
import type { ReadRemoval, ReadTarget } from "./policy-read-steps.js";
import { releaseWindowMs } from "./policy-release-window.js";

export type EnforcementDeps = {
  store: PolicyHeadStore;
  registry: LifecycleRegistry;
  evict: ReturnType<typeof makeDeliveryAdminEvictor>;
  removal: ReadRemoval;
  /** True when every handoff writer uses this policy position or later and its older transfers have finished. */
  trustedReader: (position: FencePosition) => Promise<boolean>;
  responseDeadlineMs: number;
  brokerClockToleranceMs: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  log: (line: string) => void;
};

const RESTART = Symbol("restart enforcement");
const MEMBER_READS = "the reads of a member are not decided here yet";
const lifecycles = (changes: readonly PolicyChangeDocument[]) => new Set(changes.flatMap(change =>
  change.obligations.filter(row => row.mark.state !== "closed").map(row => row.lifecycle)));

function openChanges(head: RegistrationHead, documents: PolicyDocumentBytes, incarnation: string) {
  const changes: PolicyChangeDocument[] = [];
  const damaged: string[] = [];
  for (const [key, entry] of Object.entries(head.cut?.changes ?? {})) {
    if (!entry.open) continue;
    const changeId = key.slice("policychange.".length);
    const read = readPolicyChangeDocument(documents, entry.document, { space: head.space, incarnation, changeId, kind: entry.kind, revision: entry.revision });
    if (read.status !== "read" || read.document.kind === "end-membership" && read.document.keys[0]?.person !== entry.person)
      damaged.push(changeId);
    else changes.push(read.document);
  }
  return { changes, damaged };
}

function missedAt(changes: readonly PolicyChangeDocument[], ids: readonly string[], ackAt: number, tolerance: number): string[] {
  const wanted = new Set(ids);
  return changes.flatMap(change => ackAt + tolerance - change.at > 3_000
    ? change.obligations.filter(row => row.mark.state === "open" && wanted.has(row.id)).map(row => row.id) : []);
}

function mayEmptyHandoff(head: RegistrationHead, owner: string): boolean {
  const member = membershipBeforeBranch(head, { kind: "person", person: owner });
  if (member.answer === "admitted") return false;
  if (member.answer === "refused" && (member.why === "ended" || member.why === "unrecorded")) return true;
  throw new Error("handoff membership unreadable or not applicable");
}

function enforcementWork(deps: EnforcementDeps, signal: AbortSignal, windowMs: number) {
  const io = enforcementIO(deps, signal);
  const { store } = deps, incarnation = store.log.placement.incarnation;
  const snapshot = async () => {
    const read = await io.store("read policy", () => readPolicy(store));
    if (read.status !== "read") throw new Error("policy head unavailable");
    return read;
  };
  const changes = async () => {
    const read = await snapshot();
    return openChanges(read.head, read.documents, incarnation);
  };
  const readRun = async (lifecycle: string) => {
    const read = await io.store("read lifecycle run", () => store.policy.readRun(lifecycle));
    if (read.status === "unavailable") throw new Error("lifecycle run unavailable");
    return read;
  };
  const putRun = async (run: PolicyLifecycleRun, position: number) => {
    const written = await io.store("write lifecycle run", admitted => store.policy.putRun(run, position, admitted));
    if (written === "moved") throw RESTART;
    if (written !== "stored") throw new Error("lifecycle run write unproved");
  };
  const recordFor = (docs: readonly PolicyChangeDocument[], lifecycle: string) => {
    const record = openRecord(docs, lifecycle);
    if (record && "status" in record) throw new Error(`unreadable lifecycle record in ${record.changeId}`);
    return record;
  };
  const advance = async (run: PolicyLifecycleRun, progress: PolicyRunProgress) => {
    const docs = (await changes()).changes, record = recordFor(docs, run.lifecycle), current = await readRun(run.lifecycle);
    if (!record || current.status !== "read") throw RESTART;
    const next = advanceRun(current.run, run, record, progress);
    if (next.status === "restart") throw RESTART;
    if (next.status === "next") await putRun(next.run, current.position);
    return next.status === "next" ? next.run : current.run;
  };
  async function verify(rows: Awaited<ReturnType<typeof io.rows>>, revokedAt: number) {
    const until = revokedAt + windowMs;
    while (performance.now() < until) {
      const left = Math.max(0, Math.ceil(until - performance.now()));
      await boundedEnforcement(signal, "release window", () => (deps.sleep ?? enforcementSleep)(Math.min(left, 2 ** 31 - 1 - 5_000), signal), Math.min(left + 5_000, 2 ** 31 - 1));
    }
    for (let scan = 0; scan < 3; scan++) if (await io.kick(rows) === 0) return;
    throw new Error("connections were still live on three verifying scans");
  }
  async function purge(target: ReadTarget): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await snapshot();
      if (!mayEmptyHandoff(before.head, target.owner)) return false;
      // An older transfer can still write a copy until every trusted reader acknowledges the policy.
      if (await io.daemon("trusted reader confirmation", () => deps.trustedReader(before.position)) !== true)
        throw new Error("trusted reader has not confirmed the policy position");
      const last = await io.daemon("handoff cutoff", () => deps.removal.handoffEnd(target));
      const after = await snapshot();
      if (!mayEmptyHandoff(after.head, target.owner)) return false;
      // A rejoin followed by another end can leave the same membership answer at a newer revision.
      if (policyOf(before.head).revision !== policyOf(after.head).revision) continue;
      const remaining = await io.daemon("handoff purge and count", () => deps.removal.dropCopies(target, last));
      if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error("handoff count unproved");
      if (remaining === 0) return true;
    }
    throw new Error("handoff copies remain after three attempts");
  }
  async function evict(run: PolicyLifecycleRun, docs: PolicyChangeDocument[], rows: Awaited<ReturnType<typeof io.rows>>, step: (value: string) => void) {
    let acknowledgedAt = performance.now();
    if (run.step === "revoke") {
      await io.kick(rows);
      const ackAt = logTime(store.log);
      acknowledgedAt = performance.now();
      run = await advance(run, { step: "evict", ackAt, missed: missedAt(docs, run.ids, ackAt, deps.brokerClockToleranceMs) });
    }
    step("evict");
    await verify(rows, acknowledgedAt);
    return advance(run, { step: run.readSteps ? "consumer" : "complete", ackAt: run.ackAt, missed: [] });
  }
  async function work(lifecycle: string, step: (value: string) => void): Promise<PolicyLifecycleRun | typeof MEMBER_READS | undefined> {
    step("read");
    const docs = (await changes()).changes, record = recordFor(docs, lifecycle);
    if (!record) return;
    const current = await readRun(lifecycle), stored = current.status === "read" ? current.run : undefined;
    let run = startRun(stored, record);
    if (!isDeepStrictEqual(run, stored)) await putRun(run, current.status === "none" ? 0 : current.position);
    if (run.step === "complete") return run;
    step(run.step);
    const target = await io.target(lifecycle);
    const rows = await io.rows(lifecycle, record.superseded, run.step === "revoke", target);
    if (run.step === "revoke" || run.step === "evict") run = await evict(run, docs, rows, step);
    if (!target && (run.step === "consumer" || run.step === "purge")) {
      step(run.step);
      throw new Error("UID reservation missing");
    }
    if (run.step === "consumer") {
      step("consumer");
      await io.daemon("history reader removal", () => deps.removal.readers(target!));
      run = await advance(run, { step: "purge", ackAt: run.ackAt, missed: [] });
    }
    if (run.step === "purge") {
      step("purge");
      if (!await purge(target!)) return MEMBER_READS;
      return advance(run, { step: "complete", ackAt: run.ackAt, missed: [] });
    }
    return run;
  }
  async function settleRuns(filter?: string) {
    const observed = await changes();
    if (observed.damaged[0]) throw new Error(`cannot settle: change ${observed.damaged[0]} unreadable`);
    const ids = [...lifecycles(observed.changes)].filter(uid => filter === undefined || uid === filter);
    const reads = await Promise.allSettled(ids.map(readRun));
    if (filter !== undefined && reads[0]?.status === "rejected") throw reads[0].reason;
    const runs = reads.flatMap(read => read.status === "fulfilled" && read.value.status === "read" && read.value.run.step === "complete" ? [read.value.run] : []);
    if (runs.length === 0) return [];
    const token = randomUUID().replaceAll("-", "");
    const result = await io.store("settle policy runs", admitted => writePolicyHead(store, {
      admitted, reads: settleDocuments, build: (head, bytes) => {
        const fresh = openChanges(head, bytes, incarnation);
        if (fresh.damaged[0]) return { status: "unreadable", changeId: fresh.damaged[0] };
        const current = runs.filter(run => {
          const record = openRecord(fresh.changes, run.lifecycle);
          if (record && ("status" in record || !sameIds(record.ids, run.ids) || record.readSteps !== run.readSteps)) throw RESTART;
          return record !== undefined;
        });
        return current.length === 0 ? { status: "unchanged" } : settle(head, bytes, { token, runs: current });
      },
    })).catch(error => { if (error === RESTART) return { status: "restart" as const }; throw error; });
    if (result.status === "landed" || result.status === "unchanged") return [];
    if (result.status === "unreadable") throw new Error(`cannot settle: change ${result.changeId} unreadable`);
    if ((result.status === "restart" || result.status === "full") && filter === undefined && runs.length > 1) return runs.map(run => run.lifecycle);
    if (result.status === "restart" || result.status === "moved") throw RESTART;
    throw new Error(`settlement ${result.status}`);
  }
  return { changes, work, settleRuns };
}

export function policyEnforcer(deps: EnforcementDeps): {
  /** Read the head and take up every open record that nobody here works on. */
  wake(): void;
  /** Settles when no record is being worked on: each is settled, held or waits for its read steps. */
  idle(): Promise<void>;
  /** Why a lifecycle isn't finished. */
  held(): ReadonlyMap<string, string>;
  close(): Promise<void>;
} {
  const { store, registry } = deps, controller = new AbortController(), { signal } = controller;
  const windowMs = releaseWindowMs(deps);
  if (!isDeepStrictEqual(store.policy.placement, store.log.placement) || registry.space !== store.log.placement.space)
    throw new Error("policy enforcement placement mismatch");
  const worker = enforcementWork(deps, signal, windowMs);
  const active = new Map<string, Promise<void>>(), reasons = new Map<string, string>();
  const retry = new Map<string, { delay: number; timer?: ReturnType<typeof setTimeout> }>();
  const ready = new Set<string>();
  let reading: Promise<void> | undefined, settling: Promise<void> | undefined, requested = false;

  function clear(lifecycle: string) {
    clearTimeout(retry.get(lifecycle)?.timer);
    retry.delete(lifecycle);
    reasons.delete(lifecycle);
  }
  function hold(lifecycle: string, step: string, cause: unknown, again = true) {
    if (signal.aborted) return;
    const why = `${step}: ${cause instanceof Error ? cause.message : String(cause)}`;
    if (reasons.get(lifecycle) !== why) deps.log(`policy enforcement: lifecycle=${lifecycle} ${why}`);
    reasons.set(lifecycle, why);
    clearTimeout(retry.get(lifecycle)?.timer);
    if (!again) { retry.delete(lifecycle); return; }
    const delay = Math.min(30_000, (retry.get(lifecycle)?.delay ?? 500) * 2);
    const timer = setTimeout(() => { retry.set(lifecycle, { delay }); scan(); }, delay);
    retry.set(lifecycle, { delay, timer });
  }
  async function settleBatch() {
    while (ready.size && !signal.aborted) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (signal.aborted) return;
      const batch = [...ready];
      ready.clear();
      try {
        const split = await worker.settleRuns();
        for (const uid of split) {
          try { await worker.settleRuns(uid); }
          catch (error) { if (error !== RESTART) hold(uid, "settle", error); }
        }
      } catch (error) { if (error !== RESTART) for (const uid of batch) hold(uid, "settle", error); }
      scan();
    }
  }
  async function run(lifecycle: string) {
    let step = "read";
    try {
      const done = await worker.work(lifecycle, value => { step = value; });
      if (done === MEMBER_READS) { hold(lifecycle, "purge", done, false); return; }
      if (done) ready.add(lifecycle);
      else clear(lifecycle);
    } catch (error) {
      if (error === RESTART) scan();
      else hold(lifecycle, step, error);
    }
  }
  async function discover() {
    try {
      const { changes, damaged } = await worker.changes();
      const open = lifecycles(changes), unreadable = new Set(damaged.map(id => `change ${id}`));
      clear("head");
      let repaired = false;
      for (const uid of reasons.keys()) {
        if (uid.startsWith("change ")) {
          if (!unreadable.has(uid)) { clear(uid); repaired = true; }
        } else if (unreadable.size === 0 && !open.has(uid) && !active.has(uid)) clear(uid);
      }
      for (const key of unreadable) if (!retry.get(key)?.timer) hold(key, "read", "change document unreadable");
      for (const uid of open) {
        if (repaired && reasons.get(uid)?.startsWith("settle: cannot settle: change ")) clear(uid);
        if (active.has(uid) || ready.has(uid) || retry.get(uid)?.timer) continue;
        active.set(uid, run(uid).finally(() => {
          active.delete(uid);
          if (ready.has(uid) && !settling) settling = settleBatch().finally(() => { settling = undefined; });
        }));
      }
    } catch (error) { hold("head", "read", error); }
  }
  function scan() {
    if (signal.aborted) return;
    if (reading) { requested = true; return; }
    reading = discover().finally(() => {
      reading = undefined;
      if (requested) { requested = false; scan(); }
    });
  }
  async function idle() {
    while (reading || settling || active.size) await Promise.all([reading, settling, ...active.values()]);
  }
  return {
    wake() {
      if (signal.aborted) return;
      for (const [uid, pending] of retry) {
        clearTimeout(pending.timer);
        retry.set(uid, { delay: pending.delay });
      }
      scan();
    },
    idle,
    held: () => new Map(reasons),
    async close() {
      controller.abort();
      for (const pending of retry.values()) clearTimeout(pending.timer);
      retry.clear();
      await idle();
    },
  };
}
