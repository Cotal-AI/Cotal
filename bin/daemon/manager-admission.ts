import { randomUUID } from "node:crypto";
import { probeLiveness } from "@cotal-ai/workspace/liveness";
import { serviceRestarting, tryServiceAdmission } from "./agent-app-admission.js";
import { daemonPaths, daemonPathsFor } from "./endpoint.js";
import { processBirth } from "./lifetime.js";
import { GenerationRefusalError, HostedWorkflowsActive, type HostedGenerationWork, type hostedManagerChildren } from "./manager-children.js";
import type { ManagerChild } from "./manager-unit.js";
import type { Live } from "./manager.js";

export async function observeGenerationWork(live: Iterable<Live>, generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"]) {
  return Promise.all([...live].flatMap(l => l.child ? [{ l, child: l.child }] : []).map(async ({ l, child }) => {
    const work = await generationCall(child, randomUUID(), "inspect");
    if (!work || l.child !== child) throw new Error(`hosted Manager for ${l.view.space} changed during restart observation`);
    return { l, child, work };
  }));
}

/** What the sign-out of an agent app has to know of a running Manager here. One that is older starts agents of an app that is being signed
 *  out (`holdsStarts`). `person` is who it runs for. Without it, the account of its space is not signed in here or can't be told. */
export interface AppSignOutManager extends Pick<HostedGenerationWork, "person"> { readonly space: string; readonly holdsStarts: boolean }

export async function appSignOutManagers(live: Iterable<Live>, generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"]): Promise<AppSignOutManager[]> {
  return (await observeGenerationWork(live, generationCall)).map(({ l, work: { appStartHold, person } }) => ({ space: l.view.space, holdsStarts: appStartHold === true, person }));
}

export async function holdGenerationWorkflows(live: Iterable<Live>, generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"], attempts: Map<ManagerChild, string>): Promise<void> {
  const rows = await observeGenerationWork(live, generationCall);
  assertNoHostedWorkflows(rows);
  for (const { l, child } of rows) {
    const attemptId = randomUUID();
    attempts.set(child, attemptId);
    const result = await generationCall(child, attemptId, "hold-workflows");
    if (l.child !== child || child.exitCode !== null || child.signalCode !== null) throw new Error(`hosted Manager for ${l.view.space} changed before agent stop`);
    if (result?.workflowsActive) throw new HostedWorkflowsActive(l.view.space, result.runId);
  }
}

export function assertNoHostedWorkflows(rows: Awaited<ReturnType<typeof observeGenerationWork>>): void {
  const blocker = rows.find(row => row.work.workflowsActive);
  if (blocker) throw new HostedWorkflowsActive(blocker.l.view.space, blocker.work.runId);
}

export async function holdHostedServiceAdmission(live: Map<string, Live>, attempt: Map<ManagerChild, string>, generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"]): Promise<void> {
  await Promise.all([...live.values()].flatMap(l => [l.starting, l.healthTask]));
  for (const l of live.values()) {
    const child = l.child;
    if (!child) continue;
    const attemptId = randomUUID();
    attempt.set(child, attemptId);
    await generationCall(child, attemptId, "hold-service");
    if (l.child !== child) throw new Error("the hosted Manager changed during service confirmation");
  }
}

type HeldCall = (child: ManagerChild, attemptId: string, op: "hold-service" | "abort", reason?: "update") => Promise<unknown>;
/** The retry loop a Manager's unconfirmed abort is handed to, so its hold is asked to end again until it does. */
type AbortRetries = { keep(child: ManagerChild, attemptId: string, error?: unknown): void; settle(child: ManagerChild, attemptId: string): void };

/** Holds every hosted Manager's new lifecycle work for an update, all at once, each under its own recorded attempt.
 *  A hold already recorded for another operation refuses it before anything is sent. If any Manager does not hold,
 *  every hold that may have landed is given back and the error names that Manager's space. */
export async function holdRetainedSeats(live: Map<string, Live>, attempts: Map<ManagerChild, string>, call: HeldCall, retries?: AbortRetries): Promise<void> {
  if (attempts.size) throw new Error("another lifecycle operation holds a hosted Manager");
  const rows = [...live.values()].flatMap(l => l.child ? [{ space: l.view.space, child: l.child, attemptId: randomUUID() }] : []);
  for (const row of rows) attempts.set(row.child, row.attemptId);
  const results = await Promise.allSettled(rows.map(row => call(row.child, row.attemptId, "hold-service", "update")));
  const failed = results.findIndex(result => result.status === "rejected");
  if (failed === -1) return;
  // Only a Manager that answered no holds nothing. A call that timed out or lost its channel may still have landed,
  // so its attempt is aborted like a placed hold; the Manager runs that abort after the hold it follows.
  rows.forEach((row, i) => { const result = results[i]!; if (result.status === "rejected" && result.reason instanceof GenerationRefusalError) attempts.delete(row.child); });
  await releaseRetainedSeats(live, attempts, call, retries);
  const { reason } = results[failed] as PromiseRejectedResult;
  throw new Error(`a hosted Manager in ${rows[failed]!.space} could not hold its seats: ${reason instanceof Error ? reason.message : String(reason)}`);
}

/** Gives back every hold placed for an update, all at once. A confirmed abort forgets its attempt; an unconfirmed one
 *  stays recorded and goes to the retry loop, which asks again under the same attempt. */
export async function releaseRetainedSeats(_live: Map<string, Live>, attempts: Map<ManagerChild, string>, call: HeldCall, retries?: AbortRetries): Promise<void> {
  await Promise.all([...attempts].map(async ([child, attemptId]) => {
    try { await call(child, attemptId, "abort"); }
    catch (error) { retries?.keep(child, attemptId, error); return; }
    if (attempts.get(child) === attemptId) attempts.delete(child);
    retries?.settle(child, attemptId);
  }));
}

/** The admission this process holds for its starts, by the service's state folder. */
const held = new Map<string, { starts: number; readonly release: () => void }>();

/** Admit one start. The admission keeps a change of the service and the starts apart. It doesn't keep the starts apart from each other:
 *  those that run at the same time hold it together, and the last one gives it back. */
export function acquireManagerAdmission(home: string, daemonHome?: string): (() => void) | undefined {
  const paths = daemonHome === undefined ? daemonPaths(process.env, home) : daemonPathsFor(daemonHome), own = held.get(paths.state);
  if (own && serviceRestarting(paths)) return undefined;
  const release = own?.release ?? tryServiceAdmission(paths);
  if (!release) return undefined;
  const hold = own ?? { starts: 0, release };
  hold.starts++;
  held.set(paths.state, hold);
  let over = false;
  return () => {
    // A start gives back only its own share, however often it says that it is over.
    if (over) return;
    over = true;
    if (--hold.starts) return;
    held.delete(paths.state);
    release();
  };
}

/** Whether a start would be admitted now, also beside the starts of this process that run. It is not free while a change of the service holds it. */
export function managerAdmissionFree(home: string, daemonHome?: string): boolean {
  const release = acquireManagerAdmission(home, daemonHome);
  release?.();
  return release !== undefined;
}

type ServiceAdmissionStart = {
  queue: (operation: () => Promise<void>) => Promise<void>;
  claim: (owner: string) => void;
  hold: () => Promise<void>;
  rollback: (owner: string, error: unknown) => Promise<never>;
};

export function beginHostedServiceAdmission(owner: string, { queue, claim, hold, rollback }: ServiceAdmissionStart): Promise<void> {
  return queue(async () => {
    claim(owner);
    try { await hold(); }
    catch (error) { await rollback(owner, error); }
  });
}

export function reapGenerationOwners(owners: () => Iterable<string>, release: (owner: string) => Promise<void>, canRelease: (owner: string) => boolean, closed: () => boolean) {
  let reaping = false;
  const timer = setInterval(() => {
    if (closed() || reaping) return;
    reaping = true;
    void (async () => {
      for (const owner of owners()) {
        let record: unknown;
        try { record = JSON.parse(owner); } catch { continue; }
        if (!Array.isArray(record) || record[0] !== "peer" || !Number.isSafeInteger(record[2]) || typeof record[3] !== "string") continue;
        const pid = record[2] as number;
        try {
          const start = processBirth(pid);
          const dead = start !== undefined ? start !== record[3] : probeLiveness(pid) === "dead";
          if (dead && canRelease(owner)) {
            await release(owner);
            console.log(`machine daemon: released the admission hold of process ${pid} because it ended`);
          }
        } catch { /* Unknown custody keeps the fence and retries on the next bounded observation. */ }
      }
    })().finally(() => { reaping = false; });
  }, 1000);
  return timer.unref();
}
