import type { Msg, NatsConnection } from "@nats-io/transport-node";

export interface BrokerDiagnostics {
  serverName?: string;
  serverId?: string;
  clusterName?: string;
  connectedHost?: string;
  lastRttMs?: number;
  lastJetStreamReplyAt?: string;
}

/** Observations belong to one transport binding, including when nats.js reuses the connection. */
export class EndpointBrokerDiagnostics {
  private sample?: BrokerDiagnostics;
  private active = false;
  private rttInFlight = false;

  get snapshot(): BrokerDiagnostics | undefined { return this.sample && { ...this.sample }; }

  bind(nc: NatsConnection, measureRtt: boolean): void {
    const info = nc.info as (NonNullable<NatsConnection["info"]> & { cluster?: string }) | undefined;
    this.sample = {
      serverName: info?.server_name,
      serverId: info?.server_id,
      clusterName: info?.cluster,
      connectedHost: serverHost(nc.getServer()),
    };
    this.rttInFlight = false;
    this.active = true;
    if (measureRtt) this.measureRtt(nc);
  }

  disconnect(): void { this.active = false; }

  measureRtt(nc: NatsConnection): void {
    const sample = this.sample;
    if (!sample || !this.active || this.rttInFlight) return;
    this.rttInFlight = true;
    void nc.rtt().then((ms) => {
      if (this.active && this.sample === sample) sample.lastRttMs = ms;
    }, () => {}).finally(() => {
      if (this.sample === sample) this.rttInFlight = false;
    });
  }

  observeRequest(subject: string, reply: Promise<Msg>): void {
    const sample = this.sample;
    if (!sample || !this.active || !subject.startsWith("$JS.API.")) return;
    void reply.then((msg) => {
      if (!this.active || this.sample !== sample || (msg.headers?.code ?? 0) >= 300) return;
      // Only count successful JS API JSON envelopes. PONGs, publish acks, consumer delivery,
      // and the independent Direct Get reply iterator are not this signal.
      try {
        const body = msg.json<{ type?: string; error?: unknown }>();
        if (typeof body?.type === "string" && body.type.startsWith("io.nats.jetstream.api.v1.") && !body.error) {
          sample.lastJetStreamReplyAt = new Date().toISOString();
        }
      } catch { /* No successful API envelope. */ }
    }, () => {});
  }
}

function serverHost(address: string): string | undefined {
  try { return new URL(address.includes("://") ? address : `nats://${address}`).hostname || undefined; }
  catch { return undefined; }
}
