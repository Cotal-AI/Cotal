/**
 * Inbox deliveries handed to a running Jcode turn as `soft_interrupt`s, each under a `client_id` of
 * its own. Jcode, not the host, says which turn took one: `soft_interrupt_injected` names the id at
 * the point the daemon added it, `turn_start` for a turn it started and `B`, `C` or `D` inside a
 * running one. That turn's end settles the delivery. The request's reply proves only that the bridge
 * got it, and the host's write time plays no part. At each turn's end the ids no injection named are
 * cancelled by id. `cancelled` releases an id at once. `not_queued` does not prove the words are gone:
 * Jcode drains its queue before it sends the injection that names them, so the id stays held until an
 * injection names it or the next terminal frame. Every served release, 1.0.0 to 1.11.8, echoes the id
 * at every injection point and serves the cancel by id under the `soft_interrupt_ids` capability.
 */
import { HarnessError, type JcodeClient, type ServerFrame } from "@1jehuang/jcode-sdk";
import type { MeshAgent } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";
import { withLateReply } from "./steer-replies.js";
import { promoteAccepted } from "./turn-ledgers.js";

/** The bridge capability that carries a soft interrupt's id and serves its cancel by id. */
export const SOFT_INTERRUPT_IDS = "soft_interrupt_ids";

type Ledgers = Pick<HostTurnState, "surfacedIds" | "native" | "hostRun" | "hostTurnOpen">;
type Settler = Pick<MeshAgent, "drainInboxDeliveries" | "releaseInFlight">;

/** One handover: its inbox keys, the release of their reservation, and whether a cancel answered
 *  `not_queued` for it. */
interface Handover {
  keys: string[];
  release(): void;
  notQueued?: true;
  /** Stops watching for the request's late reply. */
  dispose?: () => void;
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

  /** The request under `id` watches for its late reply until `dispose`. */
  watchLate(id: string, dispose: () => void): void {
    const h = this.open.get(id);
    if (h) h.dispose = dispose;
    else dispose();
  }

  /** The request under `id` was refused or never written, or the words are gone: released. */
  refused(id: string): void {
    const h = this.open.get(id);
    this.open.delete(id);
    h?.dispose?.();
    h?.release();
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
      h.dispose?.();
      if (toHostRun) for (const key of h.keys) this.hostTaken.add(key);
      promoteAccepted(this.host, h.keys, toHostRun);
      h.release();
    }
  }

  /** A terminal frame arrived. Jcode names a drained interrupt before the terminal of the turn that
   *  took it, so an id answered `not_queued` that no injection named by now is in no turn: released.
   *  Says whether any was. */
  terminal(): boolean {
    const gone = [...this.open].filter(([, h]) => h.notQueued).map(([id]) => id);
    for (const id of gone) this.refused(id);
    return gone.length > 0;
  }

  /** A turn ended. The ids no injection named and no cancel answered yet are cancelled by id on
   *  `client`. `cancelled` releases at once; `not_queued`, or no mention, holds the id to the next
   *  terminal frame. Without an answer the words may still be queued in Jcode, so the handover stays
   *  open until an injection names it, the connection is replaced or the seat stops. Says whether
   *  any was released. */
  async cancelUnnamed(client: JcodeClient | undefined, session: string | undefined): Promise<boolean> {
    const ids = [...this.open].filter(([, h]) => !h.notQueued).map(([id]) => id);
    if (!ids.length || !client || !session) return false;
    const answer = await client.request({ req: "cancel_soft_interrupts", session_id: session, client_ids: ids } as Parameters<JcodeClient["request"]>[0])
      .catch(() => undefined) as { ev?: unknown; cancelled?: unknown } | undefined;
    if (answer?.ev !== "soft_interrupts_cancelled") return false;
    const cancelled = new Set(Array.isArray(answer.cancelled) ? answer.cancelled : []);
    let released = false;
    for (const id of ids) {
      const h = this.open.get(id);
      if (!h) continue;
      if (cancelled.has(id)) {
        this.refused(id);
        released = true;
      } else h.notQueued = true;
    }
    return released;
  }

  /** The daemon is replaced or the seat stops: every open handover is released unacked. */
  releaseAll(): void {
    for (const id of [...this.open.keys()]) this.refused(id);
  }

  /** The inbox keys open handovers still hold. */
  heldKeys(): Set<string> {
    return new Set([...this.open.values()].flatMap((h) => h.keys));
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

/** Write the `soft_interrupt` of the handover under `id` through the SDK's public `request()`. A reply
 *  of kind `error` is a refusal and releases the id; `ok` changes nothing, since only an injection
 *  assigns a turn. A timeout drops only the SDK waiter: Jcode may still take the words, so the handover
 *  stays open and a late correlated refusal still releases it. Rejects unless the reply is `ok`. */
export async function sendHandover(
  handovers: SoftHandovers,
  client: JcodeClient,
  id: string,
  request: Parameters<JcodeClient["request"]>[0],
): Promise<void> {
  let dispose = (): void => {};
  let reply: ServerFrame;
  try {
    const written = withLateReply(client, () => client.request(request), (late) => {
      if (late.ev === "error") handovers.refused(id);
    });
    dispose = written.dispose;
    reply = await written.request;
  } catch (error) {
    if (error instanceof HarnessError && error.code === "timeout") handovers.watchLate(id, dispose);
    else handovers.refused(id);
    throw error;
  }
  dispose();
  if (reply.ev === "ok") return;
  handovers.refused(id);
  throw reply.ev === "error"
    ? new HarnessError(String(reply.code ?? "internal"), String(reply.message ?? "soft interrupt refused"))
    : new Error(`the bridge answered soft_interrupt with ${JSON.stringify(reply.ev)}`);
}
