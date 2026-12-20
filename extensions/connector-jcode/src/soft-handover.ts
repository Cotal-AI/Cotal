/**
 * Inbox deliveries handed to a running Jcode turn as `soft_interrupt`s, each under a `client_id` of
 * its own. Jcode, not the host, says which turn took one: `soft_interrupt_injected` names the id at
 * the point the daemon added it, `turn_start` for a turn it started and `B`, `C` or `D` inside a
 * running one. That turn's end settles the delivery. The request's reply proves only that the bridge
 * got it, and the host's write time plays no part. At each turn's end the ids no injection named are
 * cancelled by id, and whatever the cancel leaves is released unacked, so nothing of this host's
 * stays queued in Jcode across a turn's end. Every served release, 1.0.0 to 1.11.8, echoes the id at
 * every injection point and serves the cancel by id under the `soft_interrupt_ids` capability.
 */
import type { JcodeClient } from "@1jehuang/jcode-sdk";
import type { MeshAgent } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";
import { promoteAccepted } from "./turn-ledgers.js";

/** The bridge capability that carries a soft interrupt's id and serves its cancel by id. */
export const SOFT_INTERRUPT_IDS = "soft_interrupt_ids";

type Ledgers = Pick<HostTurnState, "surfacedIds" | "native" | "hostRun" | "hostTurnOpen">;
type Settler = Pick<MeshAgent, "drainInboxDeliveries" | "releaseInFlight">;

/** One handover: its inbox keys, and the release of their reservation. */
interface Handover {
  keys: string[];
  release(): void;
}

export class SoftHandovers {
  private readonly open = new Map<string, Handover>();
  /** Deliveries Jcode named into the dispatched host run, which its end settles by Y12's rule. */
  private hostTaken = new Set<string>();
  constructor(private readonly host: Ledgers, private readonly agent: Settler) {}

  /** A `soft_interrupt` under `id` carries `keys`, reserved until `release`. */
  add(id: string, keys: string[], release: () => void): void {
    this.open.set(id, { keys, release });
  }

  /** The request under `id` was refused or never written: nothing was queued. */
  refused(id: string): void {
    this.open.get(id)?.release();
    this.open.delete(id);
  }

  /** `soft_interrupt_injected` named these ids at `point`: each delivery joins the turn the daemon
   *  added it to, whose end settles it. `turn_start` is always a native turn, since a host run starts
   *  from the host's own message; any other point is the host run's only while its turn is open on
   *  the wire. Ids of other senders are not this host's. */
  injected(clientIds: unknown, point?: unknown): void {
    if (!Array.isArray(clientIds)) return;
    const toHostRun = point !== "turn_start" && this.host.hostTurnOpen === true;
    for (const id of clientIds) {
      const h = typeof id === "string" ? this.open.get(id) : undefined;
      if (!h) continue;
      this.open.delete(id);
      if (toHostRun) for (const key of h.keys) this.hostTaken.add(key);
      promoteAccepted(this.host, h.keys, toHostRun);
      h.release();
    }
  }

  /** A turn ended. The ids no injection named yet are cancelled by id. Only the cancel's answer
   *  releases: an id still unnamed when it arrives is released unacked, so the drive sends its
   *  deliveries again as an ordinary prompt. Without an answer the words may still be queued in
   *  Jcode, so the handover stays open until an injection names it, the connection is replaced or
   *  the seat stops. Says whether any was released. */
  async cancelUnnamed(client: JcodeClient | undefined, session: string | undefined): Promise<boolean> {
    const ids = [...this.open.keys()];
    if (!ids.length || !client || !session) return false;
    const answer = await client.request({ req: "cancel_soft_interrupts", session_id: session, client_ids: ids } as Parameters<JcodeClient["request"]>[0])
      .catch(() => undefined);
    if ((answer as { ev?: unknown } | undefined)?.ev !== "soft_interrupts_cancelled") return false;
    const left = ids.filter((id) => this.open.has(id));
    for (const id of left) this.refused(id);
    return left.length > 0;
  }

  /** The connection is replaced or the seat stops: every open handover is released unacked. */
  releaseAll(): void {
    for (const id of [...this.open.keys()]) this.refused(id);
  }

  /** The dispatched host run ended: the deliveries Jcode named into it, which a stopped run's end
   *  releases instead of acking. */
  takeHostTaken(): Set<string> {
    const taken = this.hostTaken;
    this.hostTaken = new Set();
    return taken;
  }

  /** Whether any handover is still waiting for Jcode to name its turn. */
  get pending(): boolean {
    return this.open.size > 0;
  }
}
