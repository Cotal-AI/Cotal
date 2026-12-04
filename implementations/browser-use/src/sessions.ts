/**
 * One pool of Browser Use sessions, all started with one key. A lease records which caller opened a
 * session, and every command goes through it, so only that caller can run, read, stop or close what
 * it opened. An embedder that holds several keys keeps one pool per key and serves them all from one
 * endpoint (see `browserUseCommandDefs`).
 *
 * Teardown takes the lease out of the registry before any upstream call, so no command can reach a
 * session while it is being stopped. A session closes when its run ends, unless that run set
 * `keepSession`. A lease the caller stops calling lapses after `leaseMs`: its run is cancelled and its
 * browser stopped. A caller whose grant was removed cannot call, so its lease lapses. The endpoint's
 * host can stop any session with `stop`. A teardown that fails is tried again on every sweep until it
 * succeeds. Shutdown stops every browser this pool opened.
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
 * ended, settles a start. Memory holds what this pool means to hold, ahead of the store, and every
 * step that needs a change to be durable (asking Browser Use, answering a caller) waits for the save
 * that carries it.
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
  /** The latest run set `keepSession`, so the session stays open after it ends. */
  keep: boolean;
  /** The allow-list policy this server created for the session, deleted after its browser stops. */
  readonly policyId: PolicyId | null;
  readonly custodyId: string;
}

export interface SessionLimits {
  readonly leaseMs: number;
  /** Sessions this pool holds at once. Without it there is no cap. */
  readonly maxSessions?: number;
  /** Sent as every run's `maxCostUsd`, which replaces Browser Use's own budget for the session.
   *  Without it nothing is sent, and Browser Use's default budget applies. */
  readonly maxRunCostUsd?: number;
  readonly model?: string;
}

/** A session's browser opened, or closed for any reason once Browser Use confirmed it stopped. Each
 *  session this pool opened reports `opened` once and `closed` once; a session recorded by an earlier
 *  process reports only `closed`. */
export interface SessionChange {
  readonly kind: "opened" | "closed";
  readonly sessionId: SessionId;
  readonly caller: Caller;
}

export interface SessionOptions {
  readonly log?: (line: string) => void;
  /** The durable custody record. Without one, a browser open across a restart is never stopped. */
  readonly store?: CustodyStore;
  /** The embedder's name for this pool's key. Every entry the pool records carries it, and a store
   *  holding an entry recorded under another key is refused. */
  readonly keyRef?: string;
  /** Called after each change. A listener that throws is logged and changes nothing. */
  readonly onChange?: (change: SessionChange) => void;
}

export interface RunArgs {
  task: string;
  sessionId?: SessionId;
  outputSchema?: Record<string, unknown>;
  allowedDomains?: string[];
  /** Keep the session open after this run ends, for a follow-up run. */
  keepSession?: boolean;
}

export interface WatchedSession {
  sessionId: SessionId;
  caller: Caller;
  task: string;
  startedAt: string;
  /** The live view. It carries the browser's control token: whoever opens it can drive the browser. */
  liveUrl: string | null;
}

/** Why a session closed, which its caller is told for one lease period afterwards. */
type ClosedBy = "run-ended" | "stopped";
interface ClosedSession { readonly caller: Caller; readonly runId: RunId | null; readonly by: ClosedBy; readonly at: number }

const TERMINAL: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);
const refuse = (code: EpErrorCode, message: string) => new EpEnvelopeError(code, message, undefined, "not-executed");
const sameCaller = (a: Caller, b: Caller) => a.owner === b.owner && a.actor === b.actor;
const foreign = (sessionId: SessionId) =>
  refuse("permission-denied", `session ${sessionId} belongs to another caller; only the caller that opened a session can use it`);
const CLOSED_BECAUSE: Record<ClosedBy, string> = {
  "run-ended": "closed when its run ended, because that run did not set keepSession; start a new session, and set keepSession on a run whose session you mean to continue",
  stopped: "was stopped by the endpoint's host: its run was cancelled and its browser stopped; start a new session to go on",
};
const closedRefusal = (sessionId: SessionId, by: ClosedBy) => new EpEnvelopeError("failed-precondition",
  `session ${sessionId} ${CLOSED_BECAUSE[by]}`, [{ kind: "ai.cotal.browser-use.session-closed", reason: by }], "not-executed");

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
  /** Sessions announced as open whose close is not announced yet. */
  readonly #announced = new Set<SessionId>();
  readonly #closed = new Map<SessionId, ClosedSession>();
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #sweep: NodeJS.Timeout;
  readonly #log: (line: string) => void;
  readonly #store: CustodyStore | undefined;
  readonly #keyRef: string | undefined;
  readonly #onChange: ((change: SessionChange) => void) | undefined;
  /** Saves run one at a time, each writing the record as it stands when its turn comes, so a slow
   *  save never lands over a newer one. */
  #saved: Promise<unknown> = Promise.resolve();
  #opening = 0;
  #stopping = false;
  #shutdown: Promise<number> | undefined;

  constructor(readonly api: BrowserUseApi, readonly limits: SessionLimits, options: SessionOptions = {}) {
    this.#log = options.log ?? ((line) => console.error(line));
    this.#store = options.store;
    this.#keyRef = options.keyRef;
    this.#onChange = options.onChange;
    for (const entry of this.#store?.entries ?? []) {
      if (entry.keyRef !== this.#keyRef)
        throw new Error(`custody entry ${entry.id} was recorded under key ${entry.keyRef ?? "(none)"}, not ${this.#keyRef ?? "(none)"}; a pool stops only what its own key started`);
      this.#custody.set(entry.id, entry);
      if (!entry.sessionId) { this.#unresolved.add(entry.id); continue; }
      // Counted and unreachable until the first sweep confirms it stopped.
      this.#announced.add(entry.sessionId);
      this.#retiring.set(entry.id, { lease: { sessionId: entry.sessionId, caller: entry.caller, task: "", startedAt: new Date(entry.askedAt), lastCallAt: 0, runId: entry.runId, keep: false, policyId: entry.policyId, custodyId: entry.id }, attempt: null });
    }
    if (this.#retiring.size) this.#log(`custody holds ${this.#retiring.size} session(s) from an earlier process; the first sweep cancels their runs and stops their browsers`);
    for (const id of this.#unresolved) this.#logUnresolved(id);
    this.#sweep = setInterval(() => this.#expire(), Math.min(15_000, Math.max(100, limits.leaseMs / 4)));
    this.#sweep.unref();
  }

  run(caller: Caller, args: RunArgs): Promise<{ sessionId: SessionId; runId: RunId }> {
    return this.#command(async () => args.sessionId ? this.#continue(caller, args.sessionId, args) : this.#open(caller, args));
  }

  /** The run's state. A run that ended closes its session unless the run set `keepSession`; its
   *  caller can still read it for one lease period. */
  status(caller: Caller, runId: RunId): Promise<RunSummary> {
    return this.#command(async () => {
      const lease = this.#ownRun(caller, runId);
      const run = await this.api.run(runId);
      if (lease) this.#endIfDone(lease, run);
      return run;
    });
  }

  stopRun(caller: Caller, runId: RunId): Promise<RunSummary> {
    return this.#command(async () => {
      const lease = this.#ownRun(caller, runId);
      if (!lease) return this.api.run(runId);
      const run = await this.api.cancelRun(runId);
      this.#endIfDone(lease, run);
      return run;
    });
  }

  close(caller: Caller, sessionId: SessionId): Promise<{ sessionId: SessionId; stoppedBrowsers: number }> {
    return this.#command(async () => {
      const closed = this.#closed.get(sessionId);
      // A session that closed when its run ended is closed already.
      if (closed?.by === "run-ended" && sameCaller(closed.caller, caller)) return { sessionId, stoppedBrowsers: 0 };
      return { sessionId, stoppedBrowsers: await this.#end(this.#own(caller, sessionId)) };
    });
  }

  /** Stop a session for the endpoint's host, whoever opened it. This is not a mesh command: an
   *  embedder calls it, for example for a person. For one lease period afterwards, the session's
   *  caller is told it was stopped. */
  stop(sessionId: SessionId): Promise<{ stoppedBrowsers: number }> {
    return this.#command(async () => {
      const lease = this.#leases.get(sessionId);
      if (!lease) throw refuse("not-found", `session ${sessionId} is not open on this endpoint`);
      return { stoppedBrowsers: await this.#end(lease, "stopped") };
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
      else this.#log(`stopping a session at shutdown failed: ${(result.reason as Error).message}`);
    }
    this.#log(`shutdown closed ${leases.length} session(s) and stopped ${stopped} browser(s)`);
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
    const max = this.limits.maxSessions;
    if (max !== undefined && this.#leases.size + this.#opening + this.#retiring.size + this.#unresolved.size >= max)
      throw refuse("resource-exhausted", `this endpoint already holds its limit of ${max} open sessions; close one first${this.#unresolved.size ? ` (${this.#unresolved.size} held by run starts with an unknown outcome until an operator releases them)` : ""}`);
    this.#opening++;
    try {
      const policyId = args.allowedDomains ? await this.api.createPolicy(args.allowedDomains) : null;
      const dropPolicy = () => policyId ? this.api.deletePolicy(policyId).catch(() => this.#log(`network policy ${policyId} of a run that did not start could not be deleted`)) : undefined;
      const entry: CustodyEntry = {
        id: randomUUID(), askedAt: new Date().toISOString(), caller: { owner: caller.owner, actor: caller.actor },
        ...(this.#keyRef !== undefined ? { keyRef: this.#keyRef } : {}), policyId, sessionId: null, runId: null, pending: true,
      };
      try { await this.#remember(entry); }
      catch (e) {
        await this.#forget(entry.id);
        await dropPolicy();
        throw refuse("unavailable", `the custody record could not be written (${(e as Error).message}); nothing was started`);
      }
      const started = await this.api.startRun(this.#request(args, policyId)).catch(async (e: unknown) => {
        if (e instanceof BrowserUseError && e.outcome === "not-executed") {
          await dropPolicy();
          await this.#forget(entry.id);
        } else {
          this.#unresolved.add(entry.id);
          this.#logUnresolved(entry.id);
        }
        throw e;
      });
      // If this save fails, the store keeps the start pending until a later save: a restart holds its slot.
      await this.#remember({ ...entry, sessionId: started.sessionId, runId: started.runId, pending: false })
        .catch((e: unknown) => this.#log(`recording session ${started.sessionId} failed (${(e as Error).message}); the record still holds start ${entry.id} as pending`));
      await this.#admit({
        sessionId: started.sessionId, caller, task: args.task, startedAt: new Date(), lastCallAt: Date.now(), runId: started.runId,
        keep: args.keepSession === true, policyId, custodyId: entry.id,
      });
      return started;
    } finally { this.#opening--; }
  }

  /** Register a session whose browser Browser Use just opened, unless shutdown began meanwhile. */
  async #admit(lease: SessionLease): Promise<void> {
    if (!this.#stopping) this.#leases.set(lease.sessionId, lease);
    this.#announce("opened", lease);
    if (this.#stopping) {
      await this.#retire(lease);
      throw refuse("unavailable", "the endpoint began shutting down while the session opened; its run was cancelled and its browser stopped");
    }
  }

  async #continue(caller: Caller, sessionId: SessionId, args: RunArgs): Promise<{ sessionId: SessionId; runId: RunId }> {
    if (args.allowedDomains) throw refuse("bad-request", "allowedDomains is set when a session opens; a continued session keeps its domains");
    const lease = this.#own(caller, sessionId);
    if (!lease.keep) throw refuse("failed-precondition", `session ${sessionId} closes when its run ends, because that run did not set keepSession; start a new session, and set keepSession on a run whose session you mean to continue`);
    // One start per session awaits an answer at a time: a second would share the one pending mark.
    if (this.#custody.get(lease.custodyId)?.pending)
      throw refuse("conflict", `session ${sessionId} has a run start still waiting for Browser Use's answer; close the session instead`);
    // Pending until Browser Use answers: a close meanwhile keeps the entry and policy, and so does a crash.
    try { await this.#mark(lease.custodyId, true); }
    catch (e) {
      await this.#mark(lease.custodyId, false).catch(() => {});
      throw refuse("unavailable", `the custody record could not be written (${(e as Error).message}); nothing was started`);
    }
    let started: Awaited<ReturnType<BrowserUseApi["startRun"]>>;
    try { started = await this.api.startRun({ ...this.#request(args, null), sessionId }); }
    catch (e) {
      if (e instanceof BrowserUseError && e.outcome === "not-executed") await this.#settled(lease, null);
      else this.#log(`run start in session ${sessionId} got no definite answer (${(e as Error).message}); the session stays held until an operator releases start ${lease.custodyId}`);
      throw e;
    }
    if (!(await this.#settled(lease, started.runId)))
      throw refuse("unavailable", "the session closed while this run started; the run was cancelled and its browser stopped");
    lease.task = args.task;
    lease.runId = started.runId;
    lease.keep = args.keepSession === true;
    return { sessionId, runId: started.runId };
  }

  #request(args: RunArgs, policyId: PolicyId | null) {
    return {
      task: args.task,
      ...(this.limits.maxRunCostUsd !== undefined ? { maxCostUsd: this.limits.maxRunCostUsd } : {}),
      ...(args.outputSchema ? { outputSchema: args.outputSchema } : {}),
      ...(this.limits.model ? { model: this.limits.model } : {}),
      ...(policyId ? { networkPolicyId: policyId } : {}),
    };
  }

  /** The caller's own open session, renewed by this call. */
  #own(caller: Caller, sessionId: SessionId): SessionLease {
    const lease = this.#leases.get(sessionId);
    if (!lease) {
      const closed = this.#closed.get(sessionId);
      if (!closed) throw refuse("not-found", `session ${sessionId} is not open on this endpoint`);
      throw sameCaller(closed.caller, caller) ? closedRefusal(sessionId, closed.by) : foreign(sessionId);
    }
    if (!sameCaller(lease.caller, caller)) throw foreign(sessionId);
    lease.lastCallAt = Date.now();
    return lease;
  }

  /** The caller's open session whose latest run is `runId`, or null when that session closed as this
   *  run ended, so the caller can still read the run. */
  #ownRun(caller: Caller, runId: RunId): SessionLease | null {
    const lease = [...this.#leases.values()].find((l) => l.runId === runId);
    if (lease) return this.#own(caller, lease.sessionId);
    const closed = [...this.#closed].find(([, c]) => c.runId === runId);
    if (!closed) throw refuse("not-found", `run ${runId} is not the latest run of a session open on this endpoint`);
    const [sessionId, { caller: holder, by }] = closed;
    if (!sameCaller(holder, caller)) throw foreign(sessionId);
    if (by !== "run-ended") throw closedRefusal(sessionId, by);
    return null;
  }

  /** Close the session in the background once its latest run ended, unless that run set `keepSession`. */
  #endIfDone(lease: SessionLease, run: RunSummary): void {
    if (lease.keep || !TERMINAL.has(run.status) || run.runId !== lease.runId || this.#leases.get(lease.sessionId) !== lease) return;
    this.#background(this.#end(lease, "run-ended"), `session ${lease.sessionId} closed as its run ended; its teardown`);
  }

  /** Take an open session out of the registry, remember why its caller lost it, and tear it down. */
  #end(lease: SessionLease, by?: ClosedBy): Promise<number> {
    this.#leases.delete(lease.sessionId);
    if (by) this.#closed.set(lease.sessionId, { caller: lease.caller, runId: lease.runId, by, at: Date.now() });
    return this.#retire(lease);
  }

  /** A follow-up start got a definite answer. Record it, and if the session closed meanwhile, tear it
   *  down again so the new run is cancelled too. Returns whether the session is still open. */
  async #settled(lease: SessionLease, runId: RunId | null): Promise<boolean> {
    await this.#mark(lease.custodyId, false, runId)
      .catch((e: unknown) => this.#log(`recording the answer for session ${lease.sessionId} failed (${(e as Error).message}); the record keeps it pending`));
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
      async (stopped) => {
        if (!current()) return stopped;
        this.#retiring.delete(id);
        if (this.#custody.get(id)?.pending) { this.#unresolved.add(id); this.#logUnresolved(id); }
        else await this.#forget(id);
        this.#announce("closed", merged);
        return stopped;
      },
      (e: unknown) => { if (current()) this.#retiring.set(id, { lease: merged, attempt: null }); throw e; },
    );
    this.#retiring.set(id, { lease: merged, attempt });
    return attempt;
  }

  #announce(kind: SessionChange["kind"], lease: SessionLease): void {
    if (kind === "opened") this.#announced.add(lease.sessionId);
    else if (!this.#announced.delete(lease.sessionId)) return;
    try { this.#onChange?.({ kind, sessionId: lease.sessionId, caller: { owner: lease.caller.owner, actor: lease.caller.actor } }); }
    catch (e) { this.#log(`the session change listener failed on ${kind} ${lease.sessionId}: ${(e as Error).message}`); }
  }

  #logUnresolved(id: string): void {
    const entry = this.#custody.get(id);
    if (!entry) return;
    this.#log(`run start ${id} (sent ${entry.askedAt}${entry.sessionId ? `, session ${entry.sessionId}` : ""}) has no definite answer from Browser Use; it holds a session slot and its network policy ${entry.policyId ?? "(none)"}. Release it with --release-start ${id} only once Browser Use positively shows every run from it ended (finished, failed or cancelled) and every browser of its session stopped, or proves it never accepted the start; an empty listing proves nothing`);
  }

  #mark(id: string, pending: boolean, runId?: RunId | null): Promise<void> {
    this.#starts.set(id, (this.#starts.get(id) ?? 0) + 1);
    const entry = this.#custody.get(id);
    return entry ? this.#remember({ ...entry, pending, ...(runId ? { runId } : {}) }) : Promise.resolve();
  }

  /** Hold `entry` now and resolve once a save that carries it settled; reject when that save failed. */
  #remember(entry: CustodyEntry): Promise<void> {
    this.#custody.set(entry.id, entry);
    return this.#save();
  }

  /** Drop a start that needs no custody. A failed save leaves it in the record, and the next process
   *  tears it down again, which finds nothing to stop. */
  async #forget(id: string): Promise<void> {
    this.#starts.delete(id);
    if (!this.#custody.delete(id)) return;
    await this.#save().catch((e: unknown) => this.#log(`removing run start ${id} from the custody record failed (${(e as Error).message}); the next process will stop it again`));
  }

  #save(): Promise<void> {
    const store = this.#store;
    if (!store) return Promise.resolve();
    const saved = this.#saved.then(() => store.save([...this.#custody.values()]));
    this.#saved = saved.catch(() => {});
    return saved;
  }

  /** Run a teardown no caller waits for, logging how it ended. Shutdown waits for it. */
  #background(teardown: Promise<number>, what: string): void {
    const done = teardown.then(
      (stopped) => this.#log(`${what} stopped ${stopped} browser(s)`),
      (e: unknown) => this.#log(`${what} failed: ${(e as Error).message}; the next sweep tries again`),
    );
    this.#inflight.add(done);
    void done.finally(() => this.#inflight.delete(done));
  }

  #expire(): void {
    for (const { lease, attempt } of this.#retiring.values()) if (!attempt) this.#background(this.#retire(lease), `session ${lease.sessionId}: a retried teardown`);
    const now = Date.now();
    for (const [sessionId, closed] of this.#closed) if (now - closed.at >= this.limits.leaseMs) this.#closed.delete(sessionId);
    for (const lease of [...this.#leases.values()]) {
      if (now - lease.lastCallAt < this.limits.leaseMs) continue;
      this.#background(this.#end(lease), `session ${lease.sessionId} lapsed after ${this.limits.leaseMs / 1000}s without a call; its teardown`);
    }
  }
}
