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
import type { HostTurnState } from "./host-turns.js";
import { notifyWithReply, withLateReply } from "./steer-replies.js";
import { promoteAccepted } from "./turn-ledgers.js";

/** The bridge capability that carries a soft interrupt's id and serves its cancel by id. */
export const SOFT_INTERRUPT_IDS = "soft_interrupt_ids";

/** Whether a `soft_interrupt_injected` frame is for `session`. Jcode 1.11.8 sends it with
 *  `session_id: ""` before the bridge's session is set, as on a replacement before its attach reply,
 *  with `client_ids` kept. Those ids are this host's own, so an absent or empty id counts; another
 *  non-empty id does not. */
export function injectionSessionMatches(event: unknown, session: string | undefined): boolean {
  const sid = (event as { session_id?: unknown }).session_id;
  return sid === undefined || sid === "" || sid === session;
}

type Ledgers = Pick<HostTurnState, "surfacedIds" | "native" | "hostRun" | "hostTurnOpen">;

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
  /** The ids of cancels not answered yet. */
  private readonly asked = new Set<string>();
  /** Deliveries an injection named before a replacement's attach reply, while one is awaited, and
   *  whether a native turn's end or failure was seen after it. */
  private beforeAttach?: { h: Handover; point: unknown; ended?: true }[];
  constructor(private readonly host: Ledgers) {}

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
    this.asked.delete(id);
    h?.dispose?.();
    h?.release();
  }

  /** `soft_interrupt_injected` named these ids at `point`: each delivery joins the turn the daemon
   *  added it to, whose end settles it. `turn_start` is always a native turn, since a host run starts
   *  from the host's own message; any other point is the host run's only while its turn is open on
   *  the wire. Ids of other senders are not this host's. */
  injected(clientIds: unknown, point?: unknown): void {
    if (!Array.isArray(clientIds)) return;
    for (const id of clientIds) {
      const h = typeof id === "string" ? this.open.get(id) : undefined;
      if (!h) continue;
      this.open.delete(id);
      this.asked.delete(id);
      h.dispose?.();
      if (this.beforeAttach) this.beforeAttach.push({ h, point });
      else this.join(h, point);
    }
  }

  private join(h: Handover, point: unknown): void {
    const toHostRun = point !== "turn_start" && this.host.hostTurnOpen === true;
    if (toHostRun) for (const key of h.keys) this.hostTaken.add(key);
    promoteAccepted(this.host, h.keys, toHostRun);
    h.release();
  }

  /** A replacement connection's attach is about to be sent. Jcode's bridge counts a turn's end only
   *  once its session is set, so a turn that took a delivery named before the attach reply may end
   *  unseen. Such deliveries are held apart until `attachReplied`. */
  attaching(): void {
    this.beforeAttach = [];
  }

  /** A native turn's terminal or failure was read while the attach reply is awaited: every delivery
   *  held so far may have been in that turn, which did not end clean, so none can be acked. */
  nativeEnded(): void {
    for (const held of this.beforeAttach ?? []) held.ended = true;
  }

  /** The attach reply was read, before any frame after it, with the session's `status`; `undefined`
   *  when the attach failed. A held delivery a native end or failure was read after is released
   *  unacked and redriven, whatever the snapshot. Otherwise an `idle` snapshot means the turn that
   *  took it ended unseen, so it is released the same way, whatever activity follows the reply, and
   *  a `processing` snapshot keeps it with the running turn, whose end settles it.
   *  Known limit: the injection frame carries no turn identity. Before the attach reply Jcode drops a
   *  clean `done` and a `turn_stopped`, but forwards a failed turn's unsolicited `error`. So on
   *  `processing` the limit covers a pickup whose turn ended with a clean `done` before the reply, or
   *  still runs: the running turn's end settles it. */
  attachReplied(status: string | undefined): void {
    const held = this.beforeAttach ?? [];
    this.beforeAttach = undefined;
    for (const { h, point, ended } of held) {
      if (ended || status === undefined || status === "idle") h.release();
      else this.join(h, point);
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

  /** A turn ended. The ids no injection named and no cancel asked or answered yet are cancelled by id
   *  on `client`. The request keeps no SDK waiter, so its answer arrives as an event in wire order,
   *  late or not, and `cancelAnswered` applies it before any later frame of the same read. An id is
   *  in at most one outstanding cancel. Without an answer the words may still be queued in Jcode, so
   *  the handover stays open until an injection names it, the connection is replaced or the seat
   *  stops. */
  cancelUnnamed(client: JcodeClient | undefined, session: string | undefined): void {
    const ids = [...this.open].filter(([id, h]) => !h.notQueued && !this.asked.has(id)).map(([id]) => id);
    if (!ids.length || !client || !session) return;
    try {
      // Matched by reply_to, so the answer is applied to the cancel it answers. The correlated frame
      // reaches this before its kind's listener: a refusal clears the mark, so the next terminal asks
      // again; an asked id the answer names in neither list is held as not_queued.
      notifyWithReply(client, () => client.notify({ req: "cancel_soft_interrupts", session_id: session, client_ids: ids } as Parameters<JcodeClient["notify"]>[0]),
        (reply) => this.cancelReplied(ids, reply));
      for (const id of ids) this.asked.add(id);
    } catch {
      // A closed connection sends nothing; its replacement asks again.
    }
  }

  /** A cancel's answer, which names every id it was asked for. `cancelled` releases an id at once;
   *  `not_queued` holds it to the next terminal frame. Says whether any was released. */
  cancelAnswered(answer: { cancelled?: unknown; not_queued?: unknown }): boolean {
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    let released = false;
    for (const id of list(answer.cancelled)) {
      if (typeof id !== "string" || !this.open.has(id)) continue;
      this.refused(id);
      released = true;
    }
    for (const id of list(answer.not_queued)) {
      if (typeof id !== "string") continue;
      this.asked.delete(id);
      const h = this.open.get(id);
      if (h) h.notQueued = true;
    }
    return released;
  }

  /** The reply to the cancel that asked `ids`. */
  private cancelReplied(ids: string[], reply: { ev?: unknown; cancelled?: unknown; not_queued?: unknown }): void {
    const named = new Set([reply.cancelled, reply.not_queued].flatMap((v) => (Array.isArray(v) ? v : [])));
    for (const id of ids) {
      if (!this.asked.has(id)) continue;
      if (reply.ev === "error") this.asked.delete(id);
      else if (reply.ev === "soft_interrupts_cancelled" && !named.has(id)) {
        this.asked.delete(id);
        const h = this.open.get(id);
        if (h) h.notQueued = true;
      }
    }
  }

  /** A new connection is watched, or attached: a cancel asked before is answered nowhere, or was
   *  refused unattached, so its ids are asked again. */
  cancelLost(): void {
    this.asked.clear();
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
