import { rejectionText } from "@cotal-ai/core";
import type { DaemonEndpointAnswer } from "@cotal-ai/workspace";

/** How often the Manager that renews the delivery daemon's credentials asks whether each registered endpoint
 *  is served. An endpoint is renewed on the second "unbound" in a row, so within twice this time. */
export const DAEMON_ENDPOINT_CHECK_MS = 30_000;

export interface DaemonEndpointCheckDeps {
  /** The endpoints this Manager can renew. */
  endpoints: readonly string[];
  /** Names the registration the space holds for `endpoint` now, `undefined` when it holds none. */
  registration: (endpoint: string) => Promise<string | undefined>;
  /** Ask the daemon whether it serves `endpoint`. */
  ask: (endpoint: string) => Promise<DaemonEndpointAnswer>;
  /** Admit one renewal as Manager work, `undefined` while the Manager takes none. Asking the daemon is not such work:
   *  counted as it, the check would keep an idle Manager from stopping. */
  begin: () => (() => void) | undefined;
  /** Whether the daemon still reloads from this Manager's store and this Manager still holds the renewal lease. */
  owns: () => Promise<boolean>;
  /** Mint the registration's credentials again and have the daemon adopt them. Throws unless it then serves. */
  renew: (endpoint: string) => Promise<void>;
  /** Whether a failed renewal met a daemon that was not ready, which refuses nothing. */
  notReady: (error: unknown) => boolean;
  log: (line: string) => void;
}

/**
 * Brings back an endpoint the delivery daemon stopped serving. The daemon ends every bind when it cannot renew
 * its lease, and binds nothing by itself afterwards: only the signer holder's next adoption does. The credential
 * pass is that adoption, but it runs once in several hours, so this asks the daemon in between.
 *
 * It renews only a registration that exists, after two explicit "unbound" answers in a row for it. Any other
 * answer, another registration or a lost lease starts the count again. A refused renewal is not repeated: that
 * registration waits until the daemon serves it, it is registered again, or the credential pass renews it.
 */
export class DaemonEndpointCheck {
  /** The registration each endpoint was reported unbound for at the check before. */
  private readonly unbound = new Map<string, string>();
  /** The registration each endpoint's last renewal was refused for. */
  private readonly refused = new Map<string, string>();
  private turn: Promise<void> | undefined;

  constructor(private readonly deps: DaemonEndpointCheckDeps) {}

  /** Start the count again: this Manager does not own the renewal. */
  reset(): void {
    this.unbound.clear();
  }

  /** Run `work` once the check or pass before it is over, so two renewals of one endpoint never overlap. */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    while (this.turn) await this.turn;
    let done!: () => void;
    this.turn = new Promise((resolve) => { done = resolve; });
    try { return await work(); }
    finally { this.turn = undefined; done(); }
  }

  /** Ask about every endpoint once, and renew what is due. Does nothing while a pass is running. Never throws. */
  async run(): Promise<void> {
    if (this.turn) return;
    await this.exclusive(async () => {
      for (const endpoint of this.deps.endpoints) {
        try { await this.checkOne(endpoint); }
        catch (e) {
          this.unbound.delete(endpoint);
          this.deps.log(`! ${endpoint}: the delivery daemon may not serve it, and it was not renewed (${rejectionText(e)})${this.refused.has(endpoint) ? "; the next credential pass or registration tries again" : ""}`);
        }
      }
    });
  }

  private async checkOne(endpoint: string): Promise<void> {
    const registration = await this.deps.registration(endpoint);
    const answer = registration === undefined ? "unknown" : await this.deps.ask(endpoint);
    if (answer === "bound") this.refused.delete(endpoint);
    const before = this.unbound.get(endpoint);
    this.unbound.delete(endpoint);
    if (registration === undefined || answer !== "unbound" || this.refused.get(endpoint) === registration) return;
    if (before !== registration) { this.unbound.set(endpoint, registration); return; }
    const release = this.deps.begin();
    if (!release) return;
    try {
      if (!await this.deps.owns() || await this.deps.registration(endpoint) !== registration) return;
      this.deps.log(`• ${endpoint}: the delivery daemon does not serve it; renewing its credentials`);
      await this.renew(endpoint);
    } finally { release(); }
  }

  /** Renew one endpoint, from the check or from the credential pass, inside {@link exclusive}. */
  async renew(endpoint: string): Promise<void> {
    this.unbound.delete(endpoint);
    this.refused.delete(endpoint);
    try { await this.deps.renew(endpoint); }
    catch (e) {
      // The renewal stored a credential of its own, so the refusal is remembered for what is stored now.
      const registration = this.deps.notReady(e) ? undefined : await this.deps.registration(endpoint).catch(() => undefined);
      if (registration !== undefined) this.refused.set(endpoint, registration);
      throw e;
    }
  }
}
