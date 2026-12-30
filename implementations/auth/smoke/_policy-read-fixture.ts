import assert from "node:assert/strict";
import { AckPolicy, DeliverPolicy, jetstream, type JsMsg } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { channelRoute, chatHistDurable, dlvDurable, dlvDurableConfig, dlvStream, dlvSubject, isConsumerNotFound, isStreamNotFound, principalKey,
  type CotalMessage } from "@cotal-ai/core";
import { registryStores, readLifecycleHeadForOperation } from "../src/lifecycle-registry.js";
import { chatHolderHash } from "../src/chat-session-authority.js";
import { fixtureCell, type EnforcementFixture, type Root } from "./_policy-enforcement-fixture.js";
import { entity, managed, openEnd } from "./_policy-release-world.js";

export const PLUGIN = "ext.notes.read";
export const readCell = (run: (fixture: EnforcementFixture) => Promise<void>, settings: { pluginChannels?: boolean; retires?: boolean } = {}) =>
  fixtureCell(run, { readAccess: true, ...settings });

export const neighbour = (f: EnforcementFixture, actor = "neighbour") => f.root(managed(f.world, f.other.owner, actor, `${f.other.owner}.${f.other.actor}`));

export const planEnd = (f: EnforcementFixture, n: number, rows: readonly Root[]) => {
  const person = entity(f.owner.owner);
  assert(rows.every(row => row.owner === person.id));
  return openEnd(f.world, person.id, n, [person]).then(end => ({ ...end,
    commit: () => end.commit(undefined, rows.map(row => ({ principal: person, lifecycle: row.lifecycleUid, superseded: [row.credentialId], readSteps: true, replace: false }))),
  }));
};

export async function ended(f: EnforcementFixture, n: number, rows: readonly Root[]) {
  const end = await planEnd(f, n, rows);
  await end.commit();
  return end.changeId;
}

export async function openChat(f: EnforcementFixture): Promise<Root> {
  const { owner } = f.owner;
  const { actor, lifecycleUid } = await f.world.plane.openChatSession({ owner, holderHash: chatHolderHash("read-removal"), read: ["general"], post: [], ttlSec: 60 });
  const credentialId = (await readLifecycleHeadForOperation(f.world.registry, owner, actor))?.mapping.currentCredentialId;
  assert(credentialId);
  return { owner, actor, lifecycleUid, credentialId, scope: [] };
}

export function post(space: string, id: string, channel: string): CotalMessage {
  return { id, ts: Date.now(), space, channel, from: { id: "poster", name: "poster" }, parts: [{ kind: "text", text: id }] };
}

export async function history(f: EnforcementFixture, row: Root, client: NatsConnection, channel = "general") {
  const { space } = f.world.account;
  const { stream, subject } = channelRoute(space, "*", "*", channel, "isolated");
  const reader = chatHistDurable(row.owner, row.actor, row.lifecycleUid);
  const body = JSON.stringify({ stream_name: stream, action: "create", config: {
    name: reader, filter_subject: subject, ack_policy: AckPolicy.None, deliver_policy: DeliverPolicy.All, inactive_threshold: 600_000_000_000,
  } });
  const reply = (await client.request(`$JS.API.CONSUMER.CREATE.${stream}.${reader}.${subject}`, body, { timeout: 2_000 })).json<{ error?: unknown; name?: string }>();
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  assert.equal(reply.name, reader);
  const { jsm } = registryStores(f.world.registry);
  return { stream, reader,
    async present() {
      try { await jsm.consumers.info(stream, reader); return true; }
      catch (error) { if (isConsumerNotFound(error) || isStreamNotFound(error)) return false; throw error; }
    },
    async next() { return (await jetstream(client, { checkAPI: false }).consumers.get(stream, reader)).next({ expires: 1_000 }); },
  };
}

export async function publishHistory(f: EnforcementFixture, channel: string, id: string) {
  const { space } = f.world.account;
  const { subject } = channelRoute(space, f.owner.owner, "poster", channel, "isolated");
  // A history reader drops a message whose sender is not the one its subject names.
  const from = { id: principalKey(f.owner.owner, "poster").key, name: "poster" };
  return jetstream(f.world.tagged.writer.nc).publish(subject, JSON.stringify({ ...post(space, id, channel), from }));
}

export function handoff(f: EnforcementFixture, row: Root) {
  const { owner, actor, lifecycleUid } = row, { space } = f.world.account;
  const stream = dlvStream(space), subject = dlvSubject(space, owner, actor, lifecycleUid), name = dlvDurable(owner, actor, lifecycleUid);
  const { jsm } = registryStores(f.world.registry), writer = f.world.store.log.manager;
  return {
    subject, stream, name,
    provision: (ackWaitMs?: number) => writer.consumers.add(stream, dlvDurableConfig(space, owner, actor, lifecycleUid, { ackWaitMs })),
    info: () => jsm.consumers.info(stream, name),
    count: async () => (await jsm.streams.info(stream, { subjects_filter: subject })).state.subjects?.[subject] ?? 0,
    async push(ids: readonly string[]) {
      for (const id of ids) await writer.jetstream().publish(subject, JSON.stringify({ version: 1, channel: "general", msg: post(space, id, "general") }));
    },
    async pull(client: NatsConnection) { return jetstream(client, { checkAPI: false }).consumers.get(stream, name); },
  };
}

export async function queued(f: EnforcementFixture, row: Root, id: string, ackWaitMs?: number) {
  const queue = handoff(f, row);
  await queue.provision(ackWaitMs);
  await queue.push([id]);
  assert.equal(await queue.count(), 1);
  return queue;
}

export async function take(consumer: Awaited<ReturnType<ReturnType<typeof handoff>["pull"]>>, id: string): Promise<JsMsg> {
  const msg = await consumer.next({ expires: 4_000 });
  assert(msg);
  assert.equal(msg.json<{ msg: CotalMessage }>().msg.id, id);
  return msg;
}
