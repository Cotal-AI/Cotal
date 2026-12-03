/**
 * The one session registry behind the endpoint. A lease records which caller opened a Browser Use
 * session, and every command goes through it, so only that caller can run, read, stop or close what
 * it opened.
 *
 * Teardown takes the lease out of the registry before any upstream call, so no command can reach a
 * session while it is being stopped. A lease the caller stops calling lapses after `leaseMs`: its run
 * is cancelled and its browser stopped. A caller whose grant was removed cannot call, so its lease
 * lapses. A teardown that fails is tried again on every sweep until it succeeds. Shutdown stops every
 * browser this server opened.
 *
 * A session counts against `maxSessions` from the moment it starts opening until Browser Use confirms
 * its browser stopped. A start whose outcome is unknown (no answer, or a 5xx) may have a run and a
 * browser this server has no id for. Browser Use v4 gives no way to find them (a run start takes no
 * idempotency key or label) and documents no bound on how long such a run or its browsers last. So
 * that start keeps its slot until an operator releases it, and the server never deletes its domain
 * policy: a browser whose policy is deleted keeps running with no domain limits.
 *
 * With a custody store, every start is recorded as pending before Browser Use is asked, so a crash
 * or restart keeps all of this: a settled session is stopped on the next start, and a start still
 * pending keeps holding its slot and policy until an operator releases it. Nothing is released on
 * time or on an empty listing: only a refusal, or Browser Use reporting every run of the session
 * ended, settles a start.
 */
import { randomUUID } from "node:crypto";
import { EpEnvelopeError, type EpErrorCode } from "@cotal-ai/core";
import { BrowserUseError, type BrowserUseApi, type PolicyId, type RunId, type RunSummary, type SessionId } from "./api.js";
import type { CustodyEntry, CustodyStore } from "./custody.js";

/** The broker-authenticated principal a request came from. */
export interface Caller { readonly owner: string; readonly actor: string }

interface SessionLease {
  readonly sessionId: SessionId;
  readonly caller: Caller;
  task: string;
  readonly startedAt: Date;
  lastCallAt: number;
  /** The session's latest run, or null for a session recorded by an earlier process: its teardown
   *  cancels every open run of the session instead. Cancelling a finished run is a no-op. */
  runId: RunId | null;
  /** The allow-list policy this server created for the session, deleted after its browser stops. */
  readonly policyId: PolicyId | null;
  readonly custodyId: string;
}

export interface SessionLimits {
  readonly leaseMs: number;
  readonly maxSessions: number;
  readonly maxRunCostUsd: number;
  readonly model?: string;
}

export interface RunArgs {
  task: string;
  sessionId?: SessionId;
  outputSchema?: Record<string, unknown>;
  allowedDomains?: string[];
}

export interface WatchedSession {
  sessionId: SessionId;
  caller: Caller;
  task: string;
  startedAt: string;
  /** The live view. It carries the browser's control token: whoever opens it can drive the browser. */
  liveUrl: string | null;
}

const TERMINAL: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);
const refuse = (code: EpErrorCode, message: string) => new EpEnvelopeError(code, message, undefined, "not-executed");
const sameCaller = (a: Caller, b: Caller) => a.owner === b.owner && a.actor === b.actor;

export class BrowserUseSessions {
  readonly #leases = new Map<SessionId, SessionLease>();
  /** Sessions out of the registry whose browsers are not yet confirmed stopped, one per custody id,
   *  each with its teardown in flight, or null once it failed. Each counts once against maxSessions. Each sweep tries a failed one
   *  again, and shutdown includes them, so a browser is never left running because one stop failed. */
  readonly #retiring = new Map<string, { lease: SessionLease; attempt: Promise<number> | null }>();
  /** Custody ids of starts with no definite answer, outside any open or retiring session. Each holds
   *  a slot and its policy until an operator releases it. */
  readonly #unresolved = new Set<string>();
  readonly #custody = new Map<string, CustodyEntry>();
  /** Changes to each custody id's start state (sent or answered). A teardown releases only if none
   *  happened while it ran. */
  readonly #starts = new Map<string, number>();
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #sweep: NodeJS.Timeout;
  #opening = 0;
  #stopping = false;
  #shutdown: Promise<number> | undefined;

  constructor(
    readonly api: BrowserUseApi,
    readonly limits: SessionLimits,
    readonly log: (line: string) => void = (line) => console.error(line),
    readonly store?: CustodyStore,
  ) {
    for (const entry of store?.entries ?? []) {
      this.#custody.set(entry.id, entry);
      if (!entry.sessionId) { this.#unresolved.add(entry.id); continue; }
      // Counted and unreachable until the first sweep confirms it stopped.
      this.#retiring.set(entry.id, { lease: { sessionId: entry.sessionId, caller: { owner: "", actor: "" }, task: "", startedAt: new Date(entry.askedAt), lastCallAt: 0, runId: entry.runId, policyId: entry.policyId, custodyId: entry.id }, attempt: null });
    }
    if (this.#retiring.size) log(`custody holds ${this.#retiring.size} session(s) from an earlier process; the first sweep cancels their runs and stops their browsers`);
    for (const id of this.#unresolved) this.#logUnresolved(id);
    this.#sweep = setInterval(() => this.#expire(), Math.min(15_000, Math.max(100, limits.leaseMs / 4)));
    this.#sweep.unref();
  }

  run(caller: Caller, args: RunArgs): Promise<{ sessionId: SessionId; runId: RunId }> {
    return this.#command(async () => args.sessionId ? this.#continue(caller, args.sessionId, args) : this.#open(caller, args));
  }

  status(caller: Caller, runId: RunId): Promise<RunSummary> {
    return this.#command(async () => { this.#ownRun(caller, runId); return this.api.run(runId); });
  }

  stopRun(caller: Caller, runId: RunId): Promise<RunSummary> {
    return this.#command(async () => { this.#ownRun(caller, runId); return this.api.cancelRun(runId); });
  }

  close(caller: Caller, sessionId: SessionId): Promise<{ sessionId: SessionId; stoppedBrowsers: number }> {
    return this.#command(async () => {
      const lease = this.#own(caller, sessionId);
      this.#leases.delete(sessionId);
      return { sessionId, stoppedBrowsers: await this.#retire(lease) };
    });
  }

  /** Every open session with its live view. Reading it is not a call by the session's caller. */
  watch(): Promise<WatchedSession[]> {
    return this.#command(() => Promise.all([...this.#leases.values()].map(async (lease) => ({
      sessionId: lease.sessionId, caller: { owner: lease.caller.owner, actor: lease.caller.actor }, task: lease.task,
      startedAt: lease.startedAt.toISOString(), liveUrl: (await this.api.liveBrowsers(lease.sessionId))[0]?.liveUrl ?? null,
    }))));
  }

  /** Refuse new commands, let started ones settle, then stop every session. Returns the browsers
   *  stopped; a repeated call returns the first call's result. */
  shutdown(): Promise<number> {
    return this.#shutdown ??= this.#stopAll();
  }

  async #stopAll(): Promise<number> {
    this.#stopping = true;
    clearInterval(this.#sweep);
    await Promise.allSettled([...this.#inflight]);
    const leases = [...this.#leases.values(), ...[...this.#retiring.values()].map((r) => r.lease)];
    this.#leases.clear();
    for (const id of this.#unresolved) this.#logUnresolved(id);
    let stopped = 0;
    for (const result of await Promise.allSettled(leases.map((lease) => this.#retire(lease)))) {
      if (result.status === "fulfilled") stopped += result.value;
      else this.log(`stopping a session at shutdown failed: ${(result.reason as Error).message}`);
    }
    this.log(`shutdown closed ${leases.length} session(s) and stopped ${stopped} browser(s)`);
    return stopped;
  }

  #command<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#stopping) return Promise.reject(refuse("unavailable", "the Browser Use endpoint is shutting down"));
    const pending = fn();
    this.#inflight.add(pending);
    pending.finally(() => this.#inflight.delete(pending)).catch(() => {});
    return pending;
  }

  async #open(caller: Caller, args: RunArgs): Promise<{ sessionId: SessionId; runId: RunId }> {
    if (this.#leases.size + this.#opening + this.#retiring.size + this.#unresolved.size >= this.limits.maxSessions)
      throw refuse("resource-exhausted", `this endpoint already holds its limit of ${this.limits.maxSessions} open sessions; close one first${this.#unresolved.size ? ` (${this.#unresolved.size} held by run starts with an unknown outcome until an operator releases them)` : ""}`);
    this.#opening++;
    try {
      const policyId = args.allowedDomains ? await this.api.createPolicy(args.allowedDomains) : null;
      const dropPolicy = () => policyId ? this.api.deletePolicy(policyId).catch(() => this.log(`network policy ${policyId} of a run that did not start could not be deleted`)) : undefined;
      const entry: CustodyEntry = { id: randomUUID(), askedAt: new Date().toISOString(), policyId, sessionId: null, runId: null, pending: true };
      try { this.#remember(entry); }
      catch (e) {
        await dropPolicy();
        throw refuse("unavailable", `the custody record could not be written (${(e as Error).message}); nothing was started`);
      }
      const started = await this.api.startRun(this.#request(args, policyId)).catch(async (e: unknown) => {
        if (e instanceof BrowserUseError && e.outcome === "not-executed") {
          await dropPolicy();
          this.#forget(entry.id);
        } else {
          this.#unresolved.add(entry.id);
          this.#logUnresolved(entry.id);
        }
        throw e;
      });
      // If this write fails, the record keeps the start pending: a restart holds its slot.
      try { this.#remember({ ...entry, sessionId: started.sessionId, runId: started.runId, pending: false }); }
      catch (e) { this.log(`recording session ${started.sessionId} failed (${(e as Error).message}); the record still holds start ${entry.id} as pending`); }
      const lease: SessionLease = { sessionId: started.sessionId, caller, task: args.task, startedAt: new Date(), lastCallAt: Date.now(), runId: started.runId, policyId, custodyId: entry.id };
      if (this.#stopping) {
        await this.#retire(lease);
        throw refuse("unavailable", "the endpoint began shutting down while the session opened; its run was cancelled and its browser stopped");
      }
      this.#leases.set(lease.sessionId, lease);
      return { sessionId: lease.sessionId, runId: started.runId };
    } finally { this.#opening--; }
  }

  async #continue(caller: Caller, sessionId: SessionId, args: RunArgs): Promise<{ sessionId: SessionId; runId: RunId }> {
    if (args.allowedDomains) throw refuse("bad-request", "allowedDomains is set when a session opens; a continued session keeps its domains");
    const lease = this.#own(caller, sessionId);
    // One start per session awaits an answer at a time: a second would share the one pending mark.
    if (this.#custody.get(lease.custodyId)?.pending)
      throw refuse("conflict", `session ${sessionId} has a run start still waiting for Browser Use's answer; close the session instead`);
    // Pending until Browser Use answers: a close meanwhile keeps the entry and policy, and so does a crash.
    try { this.#mark(lease.custodyId, true); }
    catch (e) { throw refuse("unavailable", `the custody record could not be written (${(e as Error).message}); nothing was started`); }
    let started: Awaited<ReturnType<BrowserUseApi["startRun"]>>;
    try { started = await this.api.startRun({ ...this.#request(args, null), sessionId }); }
    catch (e) {
      if (e instanceof BrowserUseError && e.outcome === "not-executed") await this.#settled(lease, null);
      else this.log(`run start in session ${sessionId} got no definite answer (${(e as Error).message}); the session stays held until an operator releases start ${lease.custodyId}`);
      throw e;
    }
    if (!(await this.#settled(lease, started.runId)))
      throw refuse("unavailable", "the session closed while this run started; the run was cancelled and its browser stopped");
    lease.task = args.task;
    lease.runId = started.runId;
    return { sessionId, runId: started.runId };
  }

  #request(args: RunArgs, policyId: PolicyId | null) {
    return {
      task: args.task, maxCostUsd: this.limits.maxRunCostUsd,
      ...(args.outputSchema ? { outputSchema: args.outputSchema } : {}),
      ...(this.limits.model ? { model: this.limits.model } : {}),
      ...(policyId ? { networkPolicyId: policyId } : {}),
    };
  }

  /** The caller's own lease, renewed by this call. */
  #own(caller: Caller, sessionId: SessionId): SessionLease {
    const lease = this.#leases.get(sessionId);
    if (!lease) throw refuse("not-found", `session ${sessionId} is not open on this endpoint`);
    if (!sameCaller(lease.caller, caller)) throw refuse("permission-denied", `session ${sessionId} belongs to another caller; only the caller that opened a session can use it`);
    lease.lastCallAt = Date.now();
    return lease;
  }

  #ownRun(caller: Caller, runId: RunId): SessionLease {
    const lease = [...this.#leases.values()].find((l) => l.runId === runId);
    if (!lease) throw refuse("not-found", `run ${runId} is not the latest run of a session open on this endpoint`);
    return this.#own(caller, lease.sessionId);
  }

  /** A follow-up start got a definite answer. Record it, and if the session closed meanwhile, tear it
   *  down again so the new run is cancelled too. Returns whether the session is still open. */
  async #settled(lease: SessionLease, runId: RunId | null): Promise<boolean> {
    try { this.#mark(lease.custodyId, false, runId); }
    catch (e) { this.log(`recording the answer for session ${lease.sessionId} failed (${(e as Error).message}); the record keeps it pending`); }
    if (this.#leases.get(lease.sessionId) === lease) return true;
    this.#unresolved.delete(lease.custodyId);
    await this.#retire({ ...lease, runId });
    return false;
  }

  /** Cancel every unfinished run of the session, stop its browsers, then delete its policy. Browsers
   *  are stopped even when a cancel fails, but the teardown fails until Browser Use reports each run
   *  ended, so the session stays held and the next sweep tries again. Nothing is released on a
   *  listing alone: the session's run list must show its last answered run, and no start may have
   *  been sent while the teardown ran. A session with a start still pending keeps its policy: its run
   *  may not exist yet. A policy Browser Use answers 404 for counts as deleted. */
  async #teardown(lease: SessionLease): Promise<number> {
    const starts = this.#starts.get(lease.custodyId) ?? 0;
    // A recorded session this key's project does not know may belong to another project.
    const latest = await this.api.sessionLatestRun(lease.sessionId);
    if (!latest) throw new Error(`Browser Use does not know session ${lease.sessionId} under this key; it may belong to another project, so it stays held`);
    const listed = await this.api.sessionRuns(lease.sessionId);
    const known = this.#custody.get(lease.custodyId)?.runId ?? lease.runId;
    for (const required of [known, latest]) if (required && !listed.some((r) => r.runId === required))
      throw new Error(`Browser Use's run list for session ${lease.sessionId} does not show run ${required}, so it proves nothing; the session stays held`);
    const runs = new Set([...[lease.runId, latest].filter((r): r is RunId => r !== null), ...listed.filter((r) => !TERMINAL.has(r.status)).map((r) => r.runId)]);
    const unfinished: string[] = [];
    for (const runId of runs) {
      try {
        const run = await this.api.cancelRun(runId);
        if (run.sessionId !== lease.sessionId) unfinished.push(`${runId}, whose cancel was answered for session ${run.sessionId}`);
        else if (!TERMINAL.has(run.status)) unfinished.push(`${runId} is ${run.status}`);
      } catch (e) { unfinished.push(`${runId} could not be cancelled (${(e as Error).message})`); }
    }
    const browsers = await this.api.liveBrowsers(lease.sessionId);
    await Promise.all(browsers.map((browser) => this.api.stopBrowser(browser.id)));
    if (unfinished.length) throw new Error(`Browser Use has not reported the end of run ${unfinished.join("; ")}`);
    if ((this.#starts.get(lease.custodyId) ?? 0) !== starts)
      throw new Error(`a run start in session ${lease.sessionId} was sent or answered during its teardown; the next sweep tears it down again`);
    if (lease.policyId && !this.#custody.get(lease.custodyId)?.pending) await this.api.deletePolicy(lease.policyId).catch((e: unknown) => {
      if (!(e instanceof BrowserUseError && e.status === 404)) throw e;
    });
    return browsers.length;
  }

  /** Teardown that is never dropped: the session stays counted, once, until it succeeds, and a
   *  failure leaves it for the next sweep. A newer attempt for the same session waits for the one in
   *  flight, and only the newest attempt settles the record. A session whose start is still pending
   *  then stays held. */
  #retire(lease: SessionLease): Promise<number> {
    const id = lease.custodyId;
    const prior = this.#retiring.get(id);
    const merged: SessionLease = prior ? { ...prior.lease, runId: lease.runId ?? prior.lease.runId } : lease;
    const current = () => this.#retiring.get(id)?.attempt === attempt;
    const attempt: Promise<number> = (prior?.attempt ?? Promise.resolve(0)).catch(() => 0).then(() => this.#teardown(merged)).then(
      (stopped) => {
        if (!current()) return stopped;
        this.#retiring.delete(id);
        if (this.#custody.get(id)?.pending) { this.#unresolved.add(id); this.#logUnresolved(id); }
        else this.#forget(id);
        return stopped;
      },
      (e: unknown) => { if (current()) this.#retiring.set(id, { lease: merged, attempt: null }); throw e; },
    );
    this.#retiring.set(id, { lease: merged, attempt });
    return attempt;
  }

  #logUnresolved(id: string): void {
    const entry = this.#custody.get(id);
    if (!entry) return;
    this.log(`run start ${id} (sent ${entry.askedAt}${entry.sessionId ? `, session ${entry.sessionId}` : ""}) has no definite answer from Browser Use; it holds a session slot and its network policy ${entry.policyId ?? "(none)"}. Release it with --release-start ${id} only once Browser Use positively shows every run from it ended (finished, failed or cancelled) and every browser of its session stopped, or proves it never accepted the start; an empty listing proves nothing`);
  }

  #mark(id: string, pending: boolean, runId?: RunId | null): void {
    this.#starts.set(id, (this.#starts.get(id) ?? 0) + 1);
    const entry = this.#custody.get(id);
    if (entry) this.#remember({ ...entry, pending, ...(runId ? { runId } : {}) });
  }

  /** Write the record with `entry` in it, then keep it in memory. A failed write changes nothing. */
  #remember(entry: CustodyEntry): void {
    this.store?.save([...[...this.#custody.values()].filter((e) => e.id !== entry.id), entry]);
    this.#custody.set(entry.id, entry);
  }

  /** Drop a confirmed-ended start. A failed write leaves it in the record, and the next process
   *  tears it down again, which finds nothing to stop. */
  #forget(id: string): void {
    this.#starts.delete(id);
    if (!this.#custody.delete(id)) return;
    try { this.store?.save([...this.#custody.values()]); }
    catch (e) { this.log(`removing run start ${id} from the custody record failed (${(e as Error).message}); the next process will stop it again`); }
  }

  #expire(): void {
    const teardown = (lease: SessionLease, what: string) => {
      const done = this.#retire(lease).then(
        (stopped) => this.log(`${what} stopped ${stopped} browser(s)`),
        (e: unknown) => this.log(`${what} failed: ${(e as Error).message}; the next sweep tries again`),
      );
      this.#inflight.add(done);
      void done.finally(() => this.#inflight.delete(done));
    };
    for (const { lease, attempt } of this.#retiring.values()) if (!attempt) teardown(lease, `session ${lease.sessionId}: a retried teardown`);
    const now = Date.now();
    for (const lease of [...this.#leases.values()]) {
      if (now - lease.lastCallAt < this.limits.leaseMs) continue;
      this.#leases.delete(lease.sessionId);
      teardown(lease, `session ${lease.sessionId} lapsed after ${this.limits.leaseMs / 1000}s without a call; its teardown`);
    }
  }
}
