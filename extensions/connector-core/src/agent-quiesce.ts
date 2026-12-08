/**
 * Seat-side quiesce gate for `MeshAgent`: holds incoming deliveries unacked, blocks presence
 * publication across heartbeats and reconnects, and restores both on `unquiesce`.
 */
import type { CotalEndpoint, CotalMessage, Delivery, MessageMeta } from "@cotal-ai/core";
import { MAX_INBOX, ingestDedupKey } from "./agent-inbox-model.js";

export interface AgentQuiesceDeps {
  ep: () => CotalEndpoint;
  connected: () => boolean;
  transportConnected: () => boolean;
  stopping: () => boolean;
  ackHandled: (key: string | undefined, delivery: Delivery) => boolean;
  cancelTurnRetry: () => void;
  inOrder: (write: () => Promise<void>) => Promise<void>;
  ingestMessage: (message: CotalMessage, delivery: Delivery, meta?: MessageMeta) => Promise<void>;
  onResume: () => void;
}

interface HeldDelivery {
  message: CotalMessage;
  delivery: Delivery;
  meta?: MessageMeta;
}

/** Holds the quiesce gate across heartbeats, status updates and endpoint reconnects. */
export class AgentQuiesce {
  private _quiesced = false;
  private released = false;
  private replaying = false;
  private readonly heldDeliveries: HeldDelivery[] = [];
  private readonly rawPublishPresence: () => Promise<void>;

  constructor(private readonly deps: AgentQuiesceDeps) {
    const epPresence = (deps.ep() as unknown as { presence?: { publishPresence?: () => Promise<void> } }).presence;
    if (epPresence && typeof epPresence.publishPresence === "function") {
      const raw = epPresence.publishPresence.bind(epPresence);
      this.rawPublishPresence = raw;
      epPresence.publishPresence = async () => {
        if (this._quiesced) return;
        await raw();
      };
    } else {
      this.rawPublishPresence = async () => {};
    }
  }

  get quiesced(): boolean {
    return this._quiesced;
  }

  /** Intercept an endpoint message while quiesced, leaving its JetStream handle unacked. */
  onMessage(message: CotalMessage, delivery: Delivery, meta?: MessageMeta): boolean {
    if (!this._quiesced) return false;
    if (this.released) {
      this.handBack(message, delivery);
      return true;
    }
    const key = ingestDedupKey(message.id);
    if (key !== undefined) {
      const existing = this.heldDeliveries.find((entry) => ingestDedupKey(entry.message.id) === key);
      if (existing) {
        if (delivery.durable) {
          existing.delivery = delivery;
          existing.meta = meta;
        }
        return true;
      }
    }
    this.heldDeliveries.push({ message, delivery, meta });
    // Leave durable copies with this process until the pulls stop. NAKing them here would let
    // the same live pull take them back. Live-only copies have no broker handle to return.
    if (this.heldDeliveries.length > MAX_INBOX) {
      const oldestLive = this.heldDeliveries.findIndex((entry) => !entry.delivery.durable);
      if (oldestLive !== -1) this.heldDeliveries.splice(oldestLive, 1);
    }
    return true;
  }

  /** Raise the quiesce gate. Idempotent when already quiesced. */
  quiesce(): void {
    if (this._quiesced) return;
    this._quiesced = true;
    this.deps.cancelTurnRetry();
  }

  /** Lift the quiesce gate, replay held deliveries, and republish presence when connected. */
  async unquiesce(): Promise<void> {
    if (!this._quiesced || this.replaying) return;
    this.replaying = true;
    try {
      while (!this.deps.stopping() && this.heldDeliveries.length > 0) {
        const entry = this.heldDeliveries.shift()!;
        await this.deps.ingestMessage(entry.message, entry.delivery, entry.meta);
      }
    } finally {
      this.replaying = false;
    }
    if (this.deps.stopping()) return;
    this._quiesced = false;
    if (this.deps.connected() && this.deps.transportConnected() && !this.deps.stopping()) {
      await this.deps.inOrder(() => this.rawPublishPresence()).catch(() => {});
    }
    this.deps.onResume();
  }

  releaseHeldDeliveries(): void {
    this.released = true;
    for (const { message, delivery } of this.heldDeliveries.splice(0)) this.handBack(message, delivery);
  }

  private handBack(message: CotalMessage, delivery: Delivery): void {
    if (!delivery.durable) return;
    try {
      if (!this.deps.ackHandled(ingestDedupKey(message.id), delivery)) delivery.nak();
    } catch { /* a closed transport leaves the copy for ack-wait redelivery */ }
  }
}
