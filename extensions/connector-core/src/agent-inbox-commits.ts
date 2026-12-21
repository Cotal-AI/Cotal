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
