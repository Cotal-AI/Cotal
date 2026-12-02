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
 */
import { EpEnvelopeError, type EpErrorCode } from "@cotal-ai/core";
import { BrowserUseError, type BrowserUseApi, type PolicyId, type RunId, type RunSummary, type SessionId } from "./api.js";

/** The broker-authenticated principal a request came from. */
export interface Caller { readonly owner: string; readonly actor: string }

interface SessionLease {
  readonly sessionId: SessionId;
  readonly caller: Caller;
  task: string;
  readonly startedAt: Date;
  lastCallAt: number;
  /** The session's latest run. A session runs one at a time, and cancelling a finished run is a no-op. */
  runId: RunId;
  /** The allow-list policy this server created for the session, deleted after its browser stops. */
  readonly policyId: PolicyId | null;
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

const refuse = (code: EpErrorCode, message: string) => new EpEnvelopeError(code, message, undefined, "not-executed");
const sameCaller = (a: Caller, b: Caller) => a.owner === b.owner && a.actor === b.actor;

export class BrowserUseSessions {
  readonly #leases = new Map<SessionId, SessionLease>();
  /** Leases out of the registry whose teardown failed. Each sweep tries them again, and shutdown
   *  includes them, so a browser is never left running because one stop call failed. */
  readonly #unstopped = new Set<SessionLease>();
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #sweep: NodeJS.Timeout;
  #opening = 0;
  #stopping = false;
  #shutdown: Promise<number> | undefined;

  constructor(
    readonly api: BrowserUseApi,
    readonly limits: SessionLimits,
    readonly log: (line: string) => void = (line) => console.error(line),
  ) {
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
    const leases = [...this.#leases.values(), ...this.#unstopped];
    this.#leases.clear();
    this.#unstopped.clear();
    let stopped = 0;
    for (const result of await Promise.allSettled(leases.map((lease) => this.#teardown(lease)))) {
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
    if (this.#leases.size + this.#opening >= this.limits.maxSessions)
      throw refuse("resource-exhausted", `this endpoint already holds its limit of ${this.limits.maxSessions} open sessions; close one first`);
    this.#opening++;
    try {
      const policyId = args.allowedDomains ? await this.api.createPolicy(args.allowedDomains) : null;
      const started = await this.api.startRun(this.#request(args, policyId)).catch(async (e: unknown) => {
        if (policyId) await this.api.deletePolicy(policyId).catch(() => this.log(`network policy ${policyId} of a run that did not start could not be deleted`));
        throw e;
      });
      const lease: SessionLease = { sessionId: started.sessionId, caller, task: args.task, startedAt: new Date(), lastCallAt: Date.now(), runId: started.runId, policyId };
      if (this.#stopping) {
        await this.#teardown(lease);
        throw refuse("unavailable", "the endpoint began shutting down while the session opened; its run was cancelled and its browser stopped");
      }
      this.#leases.set(lease.sessionId, lease);
      return { sessionId: lease.sessionId, runId: lease.runId };
    } finally { this.#opening--; }
  }

  async #continue(caller: Caller, sessionId: SessionId, args: RunArgs): Promise<{ sessionId: SessionId; runId: RunId }> {
    if (args.allowedDomains) throw refuse("bad-request", "allowedDomains is set when a session opens; a continued session keeps its domains");
    const lease = this.#own(caller, sessionId);
    const started = await this.api.startRun({ ...this.#request(args, null), sessionId });
    if (this.#leases.get(sessionId) !== lease) {
      await this.#teardown({ ...lease, runId: started.runId });
      throw refuse("unavailable", "the session closed while this run started; the run was cancelled and its browser stopped");
    }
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

  /** Cancel the run, stop the session's browsers, then delete its policy. A failed cancel does not
   *  keep the browser running; a failed stop keeps the policy, so the browser never loses its limits.
   *  Running it again after a partial failure finishes the rest: a policy Browser Use answers 404 for
   *  counts as deleted. */
  async #teardown(lease: SessionLease): Promise<number> {
    await this.api.cancelRun(lease.runId).catch((e: unknown) => this.log(`cancelling run ${lease.runId} failed: ${(e as Error).message}`));
    const browsers = await this.api.liveBrowsers(lease.sessionId);
    await Promise.all(browsers.map((browser) => this.api.stopBrowser(browser.id)));
    if (lease.policyId) await this.api.deletePolicy(lease.policyId).catch((e: unknown) => {
      if (!(e instanceof BrowserUseError && e.status === 404)) throw e;
    });
    return browsers.length;
  }

  /** Teardown that is never dropped: a failure queues the lease for the next sweep. */
  async #retire(lease: SessionLease): Promise<number> {
    try { return await this.#teardown(lease); }
    catch (e) { this.#unstopped.add(lease); throw e; }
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
    const retried = [...this.#unstopped];
    this.#unstopped.clear();
    for (const lease of retried) teardown(lease, `session ${lease.sessionId}: a retried teardown`);
    const now = Date.now();
    for (const lease of [...this.#leases.values()]) {
      if (now - lease.lastCallAt < this.limits.leaseMs) continue;
      this.#leases.delete(lease.sessionId);
      teardown(lease, `session ${lease.sessionId} lapsed after ${this.limits.leaseMs / 1000}s without a call; its teardown`);
    }
  }
}
