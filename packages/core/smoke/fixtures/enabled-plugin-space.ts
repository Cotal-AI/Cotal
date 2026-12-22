import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  CotalEndpoint, DEV_OWNER, MEMBERSHIP_FEED_KEY, createSpaceAuth, isReachable, membershipBucket, mintCreds,
  mintLifecycleUid, newIdentity, parsePrincipalKey, principalKey, serverConfig, setupSpaceStreams,
  standaloneConnectOpts, type ChannelMembership, type SpaceAuth,
} from "../../src/index.js";
import { openChannelRegistry, writeChannelConfig } from "../../src/channels.js";
import { recordsBucket } from "../../src/endpoint-records.js";
import { PLUGIN_CHANNEL_PROJECTION_KEY, projectionReadSubject } from "../../src/plugin-channel-projection.js";
import { PLUGIN_CHANNEL_ROOT, pluginChannelStream } from "../../src/plugin-channel-route.js";
import { pluginChannelSpaceStateSubject } from "../../src/plugin-channel-space-state.js";
import { channelBucket } from "../../src/subjects.js";
import { pickFreePort } from "../_free-port.js";
import { openSigned } from "../_snapshot-ack.js";

type EndpointOptions = ConstructorParameters<typeof CotalEndpoint>[0];

export interface EnabledPluginAgentOptions {
  readonly read?: readonly string[];
  readonly post?: readonly string[];
  /** Deliberately model a credential issued before activation. */
  readonly legacy?: boolean;
}

/** A connection that writes both plugin channel records: a test-only user whose publish rows are the
 *  two record subjects and the leader read of each bucket. */
export function openPluginRecordWriter(servers: string, auth: SpaceAuth, space: string): Promise<NatsConnection> {
  return openSigned(servers, auth, "plugin_record_writer", {
    pub: { allow: [pluginChannelSpaceStateSubject(space), `$KV.${channelBucket(space)}.${PLUGIN_CHANNEL_PROJECTION_KEY}`,
      `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`, projectionReadSubject(space)] },
    sub: { allow: ["_INBOX_plugin_record_writer.>"] },
  });
}

/** A switched-on, disposable local broker. Only tests can seed both enabled records. With
 *  `switchedOn: false` it is the control space, where plugin channels were never on. */
export async function startEnabledPluginSpace({ switchedOn = true }: { switchedOn?: boolean } = {}) {
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const space = `plugin-smoke-${randomUUID().slice(0, 8)}`;
  const channel = `${PLUGIN_CHANNEL_ROOT}.fixture.issue`;
  const hiddenChannel = `${PLUGIN_CHANNEL_ROOT}.other.issue`;
  const chatChannel = "fixture-replay";
  const auth = await createSpaceAuth(space);
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const conf = join(dir, "server.conf");
  writeFileSync(conf, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
  const broker = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
  const release = teardownOnSignal(broker, dir);
  const endpoints = new Set<CotalEndpoint>();
  let provisionerWire: NatsConnection | undefined;
  let recordWire: NatsConnection | undefined;
  const close = async () => {
    try {
      await Promise.allSettled([...endpoints].reverse().map((ep) => ep.stop()));
      await recordWire?.close();
      await provisionerWire?.close();
    } finally {
      await killAndAwaitExit(broker);
      release();
    }
  };
  const endpoint = (options: Omit<EndpointOptions, "space" | "servers"> & { servers?: EndpointOptions["servers"] }) => {
    const ep = new CotalEndpoint({ servers, ...options, space });
    ep.on("error", (error) => console.error("fixture endpoint:", error));
    endpoints.add(ep);
    return ep;
  };
  try {
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner", { pluginChannelsEnabled: true });
    await setupSpaceStreams({ servers, space, creds: provisionerCreds, pluginChannels: switchedOn });
    const wire = await connect({ servers, ...standaloneConnectOpts({ creds: provisionerCreds, tls: false }) });
    provisionerWire = wire;
    const jsm = await jetstreamManager(wire);
    const recordWriter = await openPluginRecordWriter(servers, auth, space);
    recordWire = recordWriter;
    const writeAuthority = async (state: unknown) => {
      await jetstream(recordWriter).publish(pluginChannelSpaceStateSubject(space), JSON.stringify(state));
    };
    const registry = await openChannelRegistry(recordWriter, space);
    if (switchedOn) {
      await writeAuthority({ version: 1, enabled: true, epoch: 1 });
      await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: true, epoch: 1 }));
    }
    const channelConfigs = await openChannelRegistry(wire, space);
    await writeChannelConfig(channelConfigs, hiddenChannel, { deliveryClass: "durable", replay: false });
    await writeChannelConfig(channelConfigs, chatChannel, { deliveryClass: "live", replay: true, replayWindow: "1h" });
    const provisioner = endpoint({ creds: provisionerCreds, channels: [], consume: false, registerPresence: false, watchPresence: false,
      card: { name: "prov", kind: "endpoint" } });
    await provisioner.start();

    const mintAgent = async (options: EnabledPluginAgentOptions = {}) => {
      const id = newIdentity();
      const lifecycleUid = mintLifecycleUid();
      const allowSubscribe = [...(options.read ?? [])];
      const actor = id.id;
      const principal = principalKey(DEV_OWNER, actor).key;
      const creds = await mintCreds(auth, id, "agent", { lifecycleUid, pluginChannelsEnabled: !options.legacy,
        allowSubscribe, allowPublish: [...(options.post ?? [])] });
      await provisioner.provisionDmInbox(DEV_OWNER, actor, lifecycleUid);
      if (allowSubscribe.length) await provisioner.provisionDlvInbox(DEV_OWNER, actor, lifecycleUid);
      await provisioner.reissueAcl(principal, lifecycleUid, allowSubscribe);
      return { creds, lifecycleUid, owner: DEV_OWNER, actor, principal };
    };
    const mintObserver = () => mintCreds(auth, newIdentity(), "observer", { pluginChannelsEnabled: true });
    const mintChannelPurger = () => mintCreds(auth, newIdentity(), "channel-purger", { pluginChannelsEnabled: true });
    /** Seed the display-only feed, not the durable members registry. The write uses no system connection. */
    const seedMembership = async (id: string, row: Pick<ChannelMembership, "live" | "durable">) => {
      if (!parsePrincipalKey(id)) throw new Error("fixture membership requires an agent principal key");
      const creds = await mintCreds(auth, newIdentity(), "membership-rw");
      const connection = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }) });
      try {
        const feed = await new Kvm(connection).open(membershipBucket(space));
        const observedAt = Date.now();
        await feed.put(id, JSON.stringify({ live: row.live, durable: row.durable, observedAt }));
        await feed.put(MEMBERSHIP_FEED_KEY, JSON.stringify({ observedAt }));
      } finally {
        await connection.close();
      }
    };
    const startDelivery = async (beforePlane3?: (ep: CotalEndpoint) => Promise<void>, pluginChannelsEnabled = true) => {
      const creds = await mintCreds(auth, newIdentity(), "delivery", { pluginChannelsEnabled });
      const ep = endpoint({ creds, channels: [], consume: false, registerPresence: false, watchPresence: true,
        card: { name: "delivery", kind: "endpoint", role: "delivery" } });
      await ep.start();
      await beforePlane3?.(ep);
      await ep.startPlane3((target, uid) => ep.aclForOwner(target, uid), { readPluginChannelAuthority: true });
      return ep;
    };
    const removePluginHistory = async () => {
      const stream = pluginChannelStream(space);
      const creds = await mintCreds(auth, newIdentity(), "teardown", { lifecycleUid: mintLifecycleUid(), transferStreams: [stream] });
      const teardown = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }) });
      try {
        if (!(await (await jetstreamManager(teardown)).streams.delete(stream))) throw new Error("fixture plugin history stream was not deleted");
      } finally {
        await teardown.close();
      }
    };
    const recreatePluginHistoryAtNextEpoch = async () => {
      await removePluginHistory();
      await setupSpaceStreams({ servers, space, creds: provisionerCreds, pluginChannels: true });
      await writeAuthority({ version: 1, enabled: true, epoch: 2 });
      await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: true, epoch: 2 }));
    };
    return { auth, servers, space, channel, hiddenChannel, chatChannel, endpoint, mintAgent, mintObserver, mintChannelPurger, seedMembership, startDelivery, removePluginHistory, writeAuthority,
      recreatePluginHistoryAtNextEpoch, registry, provisioner, jsm, close, recordWriter };
  } catch (error) {
    await close();
    throw error;
  }
}
