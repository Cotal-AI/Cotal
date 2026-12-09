/**
 * When the renewal owner renews a daemon-served endpoint outside its 6 h pass (SPEC 13.1).
 *
 * A registration that leaves its gate frozen reports to its own caller (`cotal up`, the daemon's
 * dev-mint path), never to the renewal owner, so the owner reads each served endpoint's gate itself:
 * once a minute while the last state it saw is not healthy, and at least every 10 minutes otherwise.
 * One timer per endpoint drives the next renewal:
 *  - a renewal refused as not yet eligible arms it for that time plus up to 5 s of jitter;
 *  - a failure after the gate reopened (the mint, a store credential, the adoption) arms it a minute
 *    out, with the same jitter, until a renewal succeeds;
 *  - a frozen gate the poll sees arms an immediate renewal, which selects the heal.
 * A timer is replaced by an earlier or a later arming alike, and every timer is cleared on stop and on
 * loss of the renewal lease.
 */

/** How the schedule reaches the renewal and the gate. Both throw on refusal. */
export interface HealScheduleDeps {
  /** Endpoint names this space serves, with a persisted instance. */
  endpoints: () => Promise<string[]>;
  /** Renew one endpoint; selects remint or heal from the gate. */
  renew: (name: string) => Promise<void>;
  /** Read one endpoint's gate: open, frozen, or another state. */
  readGate: (name: string) => Promise<"open" | "frozen" | "other" | undefined>;
  /** May the schedule act? False once the renewal lease is lost or the manager stops. */
  owns: () => boolean;
  /** Classify a renewal's refusal: when it clears, or a post-reopen failure. */
  classify: (e: unknown) => { eligibleAt: number } | { postReopen: true } | undefined;
  log: (line: string) => void;
}

const MINUTE_MS = 60_000;
const HEALTHY_POLL_MS = 10 * MINUTE_MS;
const JITTER_MS = 5_000;

const jitter = (): number => Math.floor(Math.random() * JITTER_MS);

export class DaemonEndpointHealSchedule {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unhealthy = new Set<string>();
  private readonly lastPoll = new Map<string, number>();
  private poller?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: HealScheduleDeps) {}

  /** Start the minute poll. Idempotent. */
  start(): void {
    if (this.poller) return;
    this.poller = setInterval(() => { void this.poll(); }, MINUTE_MS);
    this.poller.unref?.();
  }

  /** Clear the poll and every endpoint timer (stop, or loss of the renewal lease). */
  stop(): void {
    if (this.poller) clearInterval(this.poller);
    this.poller = undefined;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.unhealthy.clear();
    this.lastPoll.clear();
  }

  /** Record one renewal's outcome for `name` and arm its timer when the outcome calls for one. */
  settled(name: string, error: unknown): void {
    if (error === undefined) {
      this.unhealthy.delete(name);
      this.clear(name);
      return;
    }
    this.unhealthy.add(name);
    const kind = this.deps.classify(error);
    if (kind && "eligibleAt" in kind) this.arm(name, Math.max(0, kind.eligibleAt - Date.now()) + jitter(), "eligibility");
    else if (kind) this.arm(name, MINUTE_MS + jitter(), "retry after the reopen");
  }

  /** One poll tick: read each endpoint's gate when its cadence is due. */
  async poll(now = Date.now()): Promise<void> {
    if (!this.deps.owns()) return;
    let names: string[];
    try { names = await this.deps.endpoints(); } catch { return; }
    for (const name of names) {
      const due = this.unhealthy.has(name) ? MINUTE_MS : HEALTHY_POLL_MS;
      if (now - (this.lastPoll.get(name) ?? 0) < due) continue;
      this.lastPoll.set(name, now);
      let state: Awaited<ReturnType<HealScheduleDeps["readGate"]>>;
      try { state = await this.deps.readGate(name); } catch (e) {
        this.unhealthy.add(name);
        this.deps.log(`! endpoint ${name}: the gate could not be read (${(e as Error)?.message ?? String(e)}); read again in a minute`);
        continue;
      }
      if (state === "open") {
        if (!this.timers.has(name)) this.unhealthy.delete(name);
        continue;
      }
      this.unhealthy.add(name);
      if (state === "frozen" && !this.timers.has(name)) this.arm(name, jitter(), "a frozen gate");
    }
  }

  private arm(name: string, delayMs: number, why: string): void {
    if (!this.deps.owns()) return;
    this.clear(name);
    const at = new Date(Date.now() + delayMs).toISOString();
    const timer = setTimeout(() => { void this.fire(name); }, delayMs);
    timer.unref?.();
    this.timers.set(name, timer);
    this.deps.log(`• endpoint ${name}: renewal scheduled at ${at} (${why})`);
  }

  private clear(name: string): void {
    const t = this.timers.get(name);
    if (t) clearTimeout(t);
    this.timers.delete(name);
  }

  private async fire(name: string): Promise<void> {
    this.timers.delete(name);
    if (!this.deps.owns()) return;
    let error: unknown;
    try { await this.deps.renew(name); } catch (e) {
      error = e;
      this.deps.log(`! endpoint ${name}: ${(e as Error)?.message ?? String(e)}`);
    }
    this.settled(name, error);
  }
}
