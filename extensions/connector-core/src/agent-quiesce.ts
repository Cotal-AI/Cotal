/**
 * Seat-side quiesce gate for `MeshAgent`: holds incoming deliveries unacked, blocks presence
 * publication across heartbeats and reconnects, and restores both on `unquiesce`.
 */
import type { CotalMessage, Delivery, MessageMeta } from "@cotal-ai/core";
import type { LogicPort } from "./agent-port.js";
import { MAX_INBOX, ingestDedupKey } from "./agent-inbox-model.js";

export interface AgentQuiesceDeps {
  presence: () => LogicPort["presence"];
  connected: () => boolean;
  transportConnected: () => boolean;
  stopping: () => boolean;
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
  private readonly heldDeliveries: HeldDelivery[] = [];

  constructor(private readonly deps: AgentQuiesceDeps) {}

  get quiesced(): boolean {
    return this._quiesced;
  }

  /** Intercept an endpoint message while quiesced, leaving its JetStream handle unacked. */
  onMessage(message: CotalMessage, delivery: Delivery, meta?: MessageMeta): boolean {
    if (!this._quiesced) return false;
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
    if (this.heldDeliveries.length > MAX_INBOX) this.heldDeliveries.shift();
    return true;
  }

  /** Raise the quiesce gate. Idempotent when already quiesced. */
  quiesce(): void {
    if (this._quiesced) return;
    this._quiesced = true;
    this.deps.presence().hold(true);
    this.deps.cancelTurnRetry();
  }

  /** Lift the quiesce gate, replay held deliveries, and republish presence when connected. */
  async unquiesce(): Promise<void> {
    if (!this._quiesced) return;
    if (this.deps.stopping()) {
      this._quiesced = false;
      this.deps.presence().hold(false);
      this.heldDeliveries.length = 0;
      return;
    }
    while (this.heldDeliveries.length > 0) {
      const held = this.heldDeliveries.splice(0);
      for (const entry of held) {
        await this.deps.ingestMessage(entry.message, entry.delivery, entry.meta);
      }
    }
    this._quiesced = false;
    this.deps.presence().hold(false);
    if (this.deps.connected() && this.deps.transportConnected() && !this.deps.stopping()) {
      await this.deps.inOrder(() => this.deps.presence().republish()).catch(() => {});
    }
    this.deps.onResume();
  }

  stop(): void {
    this.heldDeliveries.length = 0;
  }
}
