import { CotalEndpoint, mintCreds, newIdentity, readPluginChannelSpaceState, rejectionText, type SpaceAuth } from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";

/** Where a short-lived provisioner connects. `tls` is set only by a caller that already required
 *  TLS on this connection: an omitted requirement is never filled in here. */
export interface ProvisionerTarget {
  space: string;
  servers: string;
  tls?: boolean;
  auth: SpaceAuth;
}

interface ProvisionerCloseObservation {
  timeoutMs: number;
  observed(confirmed: boolean): void;
}

/** Run `work` on one short-lived, non-participating `provisioner` endpoint. The credential is
 *  minted here, `start` sits inside the try, and `stop` runs in `finally`. A stop that throws,
 *  or a stop of an endpoint that never started, is discarded: it never replaces `work`'s result
 *  or its error. The endpoint's own error and warning events are swallowed, because the awaited
 *  operation owns the verdict. */
async function runProvisioner<T>(target: ProvisionerTarget, name: string, work: (ep: CotalEndpoint, connection: NatsConnection) => Promise<T>, close?: ProvisionerCloseObservation): Promise<T> {
  let connection: NatsConnection | undefined;
  const ep = new CotalEndpoint({
    space: target.space,
    servers: target.servers,
    ...(target.tls ? { tls: true } : {}),
    creds: await mintCreds(target.auth, newIdentity(), "provisioner"),
    channels: [],
    consume: false,
    registerPresence: false,
    watchPresence: false,
    watchChannels: false,
    onConnection: (nc) => { connection = nc; },
    card: { name, role: "provisioner", kind: "endpoint" },
  });
  ep.on("error", () => {});
  ep.on("warning", () => {});
  try {
    try { await ep.start(); }
    catch (error) { throw new Error(`provisioner-unavailable: ${rejectionText(error)}`, { cause: error }); }
    if (!connection) throw new Error("plugin-channel-state-unavailable: the provisioner connection is not available");
    return await work(ep, connection);
  } finally {
    const stopping = ep.stop().then(() => true, () => false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const confirmed = close === undefined ? await stopping : await Promise.race([
      stopping,
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), close.timeoutMs); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    close?.observed(confirmed);
  }
}

export function withProvisioner<T>(target: ProvisionerTarget, name: string, work: (ep: CotalEndpoint) => Promise<T>, close?: ProvisionerCloseObservation): Promise<T> {
  return runProvisioner(target, name, work, close);
}

export function withPluginChannelProvisioner<T>(target: ProvisionerTarget, name: string, work: (ep: CotalEndpoint, pluginChannelsEnabled: boolean) => Promise<T>): Promise<T> {
  return runProvisioner(target, name, async (ep, connection) => {
    let pluginChannelsEnabled: boolean;
    try { pluginChannelsEnabled = (await readPluginChannelSpaceState(await jetstreamManager(connection), target.space)).state.enabled; }
    catch (error) { throw new Error(`plugin-channel-state-unavailable: ${rejectionText(error)}`, { cause: error }); }
    return work(ep, pluginChannelsEnabled);
  });
}
