/** The acknowledgements of the copies an inbox surfaced: an ack that succeeds marks the message
 *  handled, one that fails is reported and left for the broker to deliver again, and one the agent's
 *  owner holds for a reconnect's bind waits for the owner to report how it settled. */
import { PROTECTED_DISPOSITION_CAP, type Pending } from "./agent-inbox-model.js";

/** What the commits read from their inbox when each call runs. */
export interface InboxCommitsDeps {
  /** A deferred ack reached the broker after its original drain returned. */
  deferredCommitted: (p: Pending) => void;
}

export interface InboxCommitResult {
  committed: Pending[];
  failedAckKeys: string[];
}

/** A handle whose connection has closed can throw before the ack reaches JetStream. */
export function safeAck(ack: () => void): boolean {
  return tryAck(ack) !== "failed";
}

function tryAck(ack: Pending["ack"]): "done" | "waiting" | "failed" {
  try {
    return ack() === "waiting" ? "waiting" : "done";
  } catch {
    return "failed";
  }
}

export class InboxCommits {
  private failedAckIds = new Set<string>();
  /** Surfaced copies whose ack the owner holds for a reconnect's bind, by receive key. They are not
   *  handled yet: {@link settled} records the owner's outcome, and stop drops them. Only copies of
   *  the closed connection wait: at most what the inbox and the held set (MAX_INBOX each) held. */
  private deferredAcks = new Map<string, Pending>();
  private stopped = false;

  constructor(private readonly deps: InboxCommitsDeps) {}

  /** Whether the last ack of the message with this id failed and the broker still owns it. */
  failed(id: string): boolean {
    return this.failedAckIds.has(id);
  }

  /** Whether the ack of the copy with this receive key waits for the bind. */
  waiting(key: string): boolean {
    return this.deferredAcks.has(key);
  }

  /** The owner settled an ack it held for a bind. */
  settled(ack: Pending["ack"], outcome: "committed" | "failed"): void {
    if (this.stopped) return;
    for (const [key, p] of this.deferredAcks) {
      if (p.ack !== ack) continue;
      this.deferredAcks.delete(key);
      if (outcome === "committed") {
        this.failedAckIds.delete(p.item.id);
        this.deps.deferredCommitted(p);
      }
      else this.ackFailed(p);
      return;
    }
  }

  /** Terminal: drop what waits, unacked. */
  stop(): void {
    this.stopped = true;
    this.deferredAcks.clear();
  }

  /** Ack each surfaced copy and return the copies that committed in this batch. */
  commitPending(taken: Pending[]): InboxCommitResult {
    const committed: Pending[] = [];
    const failedAckKeys: string[] = [];
    for (const p of taken) {
      const result = tryAck(p.ack);
      if (result === "done") {
        this.failedAckIds.delete(p.item.id);
        committed.push(p);
      }
      else if (result === "waiting") this.deferredAcks.set(p.item.recvKey, p);
      else {
        failedAckKeys.push(p.item.recvKey);
        this.ackFailed(p);
      }
    }
    return { committed, failedAckKeys };
  }

  private ackFailed(p: Pending): void {
    // Another frame may commit the same key after this drain removed it. Keep that missing
    // completion from marking the message handled while JetStream still owns its next delivery.
    if (p.item.id === "") return;
    this.failedAckIds.add(p.item.id);
    if (this.failedAckIds.size > PROTECTED_DISPOSITION_CAP)
      this.failedAckIds.delete(this.failedAckIds.values().next().value!);
  }
}

/** The role requests that a running turn answers for. The turn was shown them, so no read, count or wake sees one, and
 *  none is acknowledged yet. The inbox keeps each one this agent's at the broker for as long as its turn runs. Draining
 *  one acks it. Releasing it unacked forgets it here, and the broker hands it out again once its ack wait runs out. */
export class CarriedRequests {
  private readonly entries = new Map<string, Pending>();

  /** `over` releases one whose turn has stopped although nothing ended it here. */
  constructor(private readonly over: (key: string) => void) {}

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** The copy with this receive key, while its turn runs. */
  get(key: string): Pending | undefined {
    if (this.entries.get(key)?.holds?.() === false) this.over(key);
    return this.entries.get(key);
  }

  /** Take the role requests among `keys` out of `inbox` for a turn that runs as long as `holds` says. */
  carry(inbox: readonly Pending[], keys: readonly string[], holds: () => boolean): Pending[] {
    const taken = inbox.filter((p) => p.item.kind === "anycast" && keys.includes(p.item.recvKey));
    for (const p of taken) {
      p.holds = holds;
      this.entries.set(p.item.recvKey, p);
    }
    return taken;
  }

  /** Those among `keys` that are still this agent's to ack. A copy whose ack wait ran out may be another agent's by now.
   *  An ack goes by the request and not by the copy, so it would end the request while that agent works on it. */
  due(keys: readonly string[]): Pending[] {
    return keys.flatMap((key) => this.entries.get(key) ?? []).filter((p) => p.ownedUntil === undefined || Date.now() < p.ownedUntil);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }
}
