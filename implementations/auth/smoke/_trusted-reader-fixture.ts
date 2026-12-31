import assert from "node:assert/strict";
import { jetstream } from "@nats-io/jetstream";
import {
  ARTIFACTS_ENDPOINT, commitAcl, CONTROL_DELIVERY, CotalEndpoint, dinboxSubject, inboxStream, INBOX_READER_DURABLE,
  openAclRegistry, openRecordsBucket, type ControlReply, type Plane3Entry, type ReadRules,
} from "@cotal-ai/core";
import { bootstrapDaemonEndpoint, DAEMON_ENDPOINT_BOOTSTRAPS, saveRequestAccount } from "@cotal-ai/workspace";
import { PLUGIN_CHANNEL_SPACE_STATE_KEY } from "../../../packages/core/src/plugin-channel-space-state.js";
import { policyReads } from "../src/policy-reads.js";
import { startEvictionRail } from "./_display-label-regrant.js";
import { fixtureCell, until, type EnforcementFixture, type Root } from "./_policy-enforcement-fixture.js";
import { handoff, neighbour, PLUGIN, post } from "./_policy-read-fixture.js";

/** The daemon serves a plugin channel only in a space whose own record has them on. */
export const readerCell = (run: (f: EnforcementFixture) => Promise<void>) => fixtureCell(async f => {
  const records = await openRecordsBucket(f.world.tagged.writer.nc, f.registry.space);
  await records.put(PLUGIN_CHANNEL_SPACE_STATE_KEY, JSON.stringify({ version: 1, epoch: 1, enabled: true }));
  await run(f);
}, { retires: false, readAccess: true, pluginChannels: true, artifacts: true });

export const rulesFor = (f: EnforcementFixture, store = f.world.observer) => policyReads({ store, registry: f.registry, dir: f.world.account.stateDir });

export const deliveryAdmin = (f: EnforcementFixture) => ({
  space: f.registry.space, server: f.world.broker.servers,
  dataAccount: { pub: f.world.account.accountPublicKey, signingSeed: f.world.account.auth.account.signingSeed! }, log: () => {},
});

export async function startReader(f: EnforcementFixture, readRules?: ReadRules, files = false) {
  const { account: { auth, space, store }, broker: { servers } } = f.world;
  const daemon = await startEvictionRail(f.world.account, servers, { readRules,
    ...(files ? { endpoints: [ARTIFACTS_ENDPOINT], authorizeArtifacts: async () => "allowed" as const } : {}),
  }, true);
  try {
    if (files) {
      assert(f.world.account.requestAccount);
      await saveRequestAccount(store, f.world.account.requestAccount);
      await bootstrapDaemonEndpoint({ auth, space, servers, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
    }
    // Ready doesn't wait for the timer writer, which dials on its own.
    await until(() => { try { return daemon.nativeConnections(); } catch { return undefined; } }, "every connection of the daemon");
    return daemon;
  } catch (error) { await daemon.close(); throw error; }
}

export async function prepareSeat(f: EnforcementFixture, principal: Pick<Root, "owner" | "actor" | "lifecycleUid">) {
  const { space } = f.world.account;
  const kv = await openAclRegistry(f.world.tagged.writer.nc, space);
  await commitAcl(kv, `${principal.owner}.${principal.actor}`, principal.lifecycleUid, ["general", PLUGIN]);
}

export async function withSeats(f: EnforcementFixture, run: (a: Seat, b: Seat) => Promise<void>) {
  const { account, broker } = f.world, { space, sentinelCreds } = account, { servers } = broker;
  const roots = [await f.agent("reader"), await neighbour(f)], endpoints: CotalEndpoint[] = [];
  try {
    const seats = [];
    for (const root of roots) {
      await prepareSeat(f, root);
      const ep = new CotalEndpoint({ space, servers, sentinelCreds, bearer: await f.broker.issue(root, root.credentialId),
        lifecycleUid: root.lifecycleUid, card: { name: root.actor, kind: "agent" }, channels: [],
        allowSubscribe: ["general", PLUGIN], watchChannels: false, watchPresence: false, consume: false, registerPresence: false });
      endpoints.push(ep);
      ep.on("error", () => {});
      await ep.start();
      const queue = handoff(f, root);
      await queue.provision();
      seats.push({ root, ep, queue });
    }
    await run(seats[0]!, seats[1]!);
  } finally { await Promise.all(endpoints.map(ep => ep.stop())); }
}

export type Seat = { root: Root; ep: CotalEndpoint; queue: ReturnType<typeof handoff> };

export const control = (seat: Seat, op: string, args: Record<string, unknown> = {}) => seat.ep.requestControl(CONTROL_DELIVERY, { op, args });
export const join = (seat: Seat) => control(seat, "durableJoin", { channel: "general" });
export const historyPage = (seat: Seat) => control(seat, "readHistory", { channel: "general", limit: 100 });
export const mention = (seat: Seat, id: string, seq: number) => control(seat, "readPluginMentionHistory", { channel: PLUGIN, message: id, seq });
export function checkReply(reply: ControlReply, allowed: boolean, unavailable = false) {
  assert.equal(reply.ok, allowed, JSON.stringify(reply));
  if (unavailable) assert.equal(reply.code, "unavailable", JSON.stringify(reply));
  if (!allowed) assert.equal(reply.data, undefined);
}

export async function inbox(f: EnforcementFixture, root: Pick<Root, "owner" | "actor" | "lifecycleUid">, id: string, reason: Plane3Entry["reason"] = "live-mention") {
  const { space } = f.world.account;
  const entry: Plane3Entry = { msg: post(space, id, "general"), channel: "general", seq: 1, generation: 1, reason };
  return jetstream(f.world.tagged.writer.nc).publish(dinboxSubject(space, root.owner, root.actor, root.lifecycleUid), JSON.stringify(entry));
}

export async function copiedThrough(f: EnforcementFixture, seq: number, ms?: number) {
  const { space } = f.world.account;
  await until(async () => (await f.world.observer.log.manager.consumers.info(inboxStream(space), INBOX_READER_DURABLE))
    .ack_floor.stream_seq >= seq || undefined, "reader acknowledged the inbox window", ms);
}
