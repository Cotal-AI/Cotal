/**
 * Live cells for history and stream reads (SPEC 15.4, JetStream paragraph), run on the broker of
 * access-lowering.smoke.ts. One fixture: a stored message on an allowed and on another channel, an
 * agent that may read the allowed one, and an observer and an admin.
 *
 *  K1  an allowed concrete-filter history read succeeds, and so does the fetch from its consumer
 *  H2  no stream-wide DIRECT.GET or STREAM.MSG.GET on CHAT or the event payload stream: the broker refuses each
 */
import {
  chatHistDurable, chatStream, chatSubject, createSpaceAuth, DEV_OWNER, eventPayloadStream, historyReaderConsumer, mintCreds, mintLifecycleUid,
  newIdentity, setupSpaceStreams, spacePrefix,
} from "@cotal-ai/core";
import { createInbox, type NatsConnection } from "@nats-io/transport-node";

export type LiveConn = { readonly nc: NatsConnection; readonly inboxPrefix: string; readonly violations: { operation: string; subject: string }[] };

export type Ck = { eq(label: string, actual: unknown, expected: unknown): void; ok(label: string, condition: boolean): void };

export type HistoryEnv = {
  readonly auth: Awaited<ReturnType<typeof createSpaceAuth>>;
  readonly space: string;
  readonly servers: string;
  readonly open: (creds: string, id: string) => Promise<LiveConn>;
  readonly cell: (name: string, body: (ck: Ck) => Promise<void> | void) => Promise<void>;
};

type Arrival = { readonly subject: string; readonly reply: string | undefined; readonly data: Uint8Array };

type Reader = { readonly label: string; readonly live: LiveConn; readonly id: string; readonly consumer: string };

const enc = (value: string): Uint8Array => new TextEncoder().encode(value);
const dec = (value: Uint8Array): string => new TextDecoder().decode(value);
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);

async function api(nc: NatsConnection, subject: string, body: unknown): Promise<unknown> {
  const reply = await nc.request(subject, enc(JSON.stringify(body)), { timeout: 3000 });
  const parsed: unknown = JSON.parse(dec(reply.data));
  return parsed;
}

/** One pull request. The broker delivers a stored message under its stream subject, not the reply subject,
 *  so the answer is read from a subscription on the connection's own inbox prefix, as the JetStream client does. */
async function arrival(live: LiveConn, subject: string, body: Uint8Array, waitMs: number): Promise<Arrival | undefined> {
  const inbox = createInbox(live.inboxPrefix);
  const sub = live.nc.subscribe(inbox, { max: 1 });
  const first = (async (): Promise<Arrival | undefined> => { for await (const message of sub) return { subject: message.subject, reply: message.reply, data: message.data }; return undefined; })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), waitMs); });
  live.nc.publish(subject, body, { reply: inbox });
  try {
    return await Promise.race([first, expired]);
  } finally {
    clearTimeout(timer);
    sub.unsubscribe();
  }
}

async function ask(live: LiveConn, subject: string, body: Uint8Array, waitMs: number): Promise<Uint8Array | undefined> {
  return (await arrival(live, subject, body, waitMs))?.data;
}

/** A stored message served by a consumer carries a stream subject and a $JS.ACK reply; an API or status reply carries neither. */
const isDelivery = (arrived: Arrival, space: string): boolean =>
  arrived.subject.startsWith(`${spacePrefix(space)}.chat.`) || (arrived.reply ?? "").startsWith(`$JS.ACK.${chatStream(space)}.`);

const shown = (arrived: Arrival): string => `${arrived.subject} ${JSON.stringify(dec(arrived.data))}`;

async function pull(live: LiveConn, subject: string, body: Uint8Array): Promise<Uint8Array> {
  const answer = await ask(live, subject, body, 3000);
  if (answer === undefined) throw new Error("timeout");
  return answer;
}

const createOn = (reader: Reader, space: string, filter: string): Promise<unknown> => {
  const stream = chatStream(space);
  return api(reader.live.nc, `$JS.API.CONSUMER.CREATE.${stream}.${reader.consumer}.${filter}`, {
    stream_name: stream,
    action: "create",
    config: {
      name: reader.consumer, filter_subject: filter, ack_policy: "none", deliver_policy: "all", replay_policy: "instant",
      mem_storage: true, inactive_threshold: 30_000_000_000,
    },
  });
};

/** One history read as the client makes it: a single-filter create, one pull, a delete. */
async function readAllowed(reader: Reader, space: string, filter: string, expected: string, ck: Ck): Promise<void> {
  const stream = chatStream(space);
  const created = await createOn(reader, space, filter);
  ck.eq(`${reader.label}: the create on the allowed filter answers with its consumer`, [field(created, "error"), field(created, "name")], [undefined, reader.consumer]);
  const next = await pull(reader.live, `$JS.API.CONSUMER.MSG.NEXT.${stream}.${reader.consumer}`, enc(JSON.stringify({ batch: 1, expires: 2_000_000_000 })));
  ck.eq(`${reader.label}: the fetch returns the stored message`, dec(next), expected);
  const removed = await api(reader.live.nc, `$JS.API.CONSUMER.DELETE.${stream}.${reader.consumer}`, {});
  ck.eq(`${reader.label}: its own reader is deleted`, field(removed, "success"), true);
}

type Fixture = {
  readonly agent: Reader;
  readonly observer: Reader;
  readonly admin: Reader;
  readonly filter: string;
  readonly stored: string;
  readonly anySubject: string;
};

async function fixture(env: HistoryEnv): Promise<Fixture> {
  const { auth, space } = env;
  await setupSpaceStreams({ servers: env.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const poster = newIdentity();
  const posting = await env.open(await mintCreds(auth, poster, "operator"), poster.id);
  const stored = "the allowed message";
  for (const [channel, text] of [["work.open", stored], ["work.other", "another channel"]] as const) {
    const ack = await posting.nc.request(chatSubject(space, DEV_OWNER, poster.id, channel), enc(text), { timeout: 3000 });
    const reply: unknown = JSON.parse(dec(ack.data));
    if (field(reply, "stream") !== chatStream(space)) throw new Error(`the ${channel} message was not stored in ${chatStream(space)}`);
  }
  const agentId = newIdentity(), observerId = newIdentity(), adminId = newIdentity();
  const uid = mintLifecycleUid();
  const agentCreds = await mintCreds(auth, agentId, "agent", { lifecycleUid: uid, allowSubscribe: ["work.open"] });
  return {
    agent: { label: "agent", live: await env.open(agentCreds, agentId.id), id: agentId.id, consumer: chatHistDurable(DEV_OWNER, agentId.id, uid) },
    observer: { label: "observer", live: await env.open(await mintCreds(auth, observerId, "observer"), observerId.id), id: observerId.id, consumer: historyReaderConsumer(observerId.id, 0) },
    admin: { label: "admin", live: await env.open(await mintCreds(auth, adminId, "admin"), adminId.id), id: adminId.id, consumer: historyReaderConsumer(adminId.id, 0) },
    filter: chatSubject(space, "*", "*", "work.open"),
    stored,
    anySubject: chatSubject(space, DEV_OWNER, poster.id, "work.other"),
  };
}

export async function historyLiveCells(env: HistoryEnv): Promise<void> {
  const f = await fixture(env);
  const { space } = env;

  await env.cell("K1 an allowed concrete history read and its fetch succeed", async ck => {
    for (const reader of [f.agent, f.observer, f.admin]) {
      await readAllowed(reader, space, f.filter, f.stored, ck);
      ck.eq(`${reader.label}: the allowed read draws no violation`, reader.live.violations, []);
    }
    console.log("    K1 checked 3 readers: create, fetch and delete each succeeded");
  });

  await env.cell("H2 no stream-wide get is available, and the broker refuses each", async ck => {
    await readAllowed(f.agent, space, f.filter, f.stored, ck);
    let refused = 0;
    for (const reader of [f.agent, f.observer, f.admin]) {
      const attempts: string[] = [];
      for (const stream of [chatStream(space), eventPayloadStream(space)])
        attempts.push(`$JS.API.DIRECT.GET.${stream}`, `$JS.API.DIRECT.GET.${stream}.${f.anySubject}`, `$JS.API.STREAM.MSG.GET.${stream}`);
      for (const subject of attempts) reader.live.nc.publish(subject, enc(JSON.stringify({ seq: 1 })), { reply: `_INBOX_${reader.id}.h2` });
      await reader.live.nc.flush().catch(() => {});
      await wait(500);
      for (const subject of attempts) {
        ck.ok(`${reader.label}: ${subject} is a permissions violation`, reader.live.violations.some(v => v.operation === "publish" && v.subject === subject));
        refused++;
      }
      ck.eq(`${reader.label}: nothing else was refused`, reader.live.violations.filter(v => !attempts.includes(v.subject)), []);
    }
    console.log(`    H2 refused ${refused} stream-wide gets as the broker's own permission violation, after a read that succeeded`);
  });

  await env.cell("H3 a governed observer reads only its own readers on allowed filters, and the broker refuses the rest", async ck => {
    const stream = chatStream(space);
    const id = newIdentity();
    const governed = { allowSubscribe: ["work.open"], literalSubscribe: [], denySubscribe: [], eventActors: [] };
    const creds = await mintCreds(env.auth, id, "observer", { governedRead: governed });
    const observer: Reader = { label: "observer", live: await env.open(creds, id.id), id: id.id, consumer: historyReaderConsumer(id.id, 0) };
    await readAllowed(observer, space, f.filter, f.stored, ck);
    ck.eq("the allowed read draws no violation", observer.live.violations, []);

    const other = chatSubject(space, "*", "*", "work.other");
    const holder: Reader = { ...f.admin, consumer: historyReaderConsumer(f.admin.id, 1) };
    ck.eq("control: the admin's reader holds the other channel", field(await createOn(holder, space, other), "error"), undefined);
    const fetched = await arrival(observer.live, `$JS.API.CONSUMER.MSG.NEXT.${stream}.${holder.consumer}`, enc(JSON.stringify({ batch: 1, expires: 1_000_000_000 })), 2500);
    const served = fetched !== undefined && isDelivery(fetched, space) ? fetched : undefined;
    const apiReply = fetched !== undefined && served === undefined ? fetched : undefined;
    if (fetched !== undefined) console.log(`    H3 the fetch drew ${served === undefined ? "an API reply" : "a served message"} on ${shown(fetched)}`);
    ck.eq(`a fetch from another reader's consumer is refused${served === undefined ? "" : `: served ${shown(served)}`}`, served === undefined ? undefined : dec(served.data), undefined);
    ck.ok(`a fetch from another reader's consumer draws no JetStream API or status reply${apiReply === undefined ? "" : `: arrived ${shown(apiReply)}`}`, apiReply === undefined);
    ck.ok("and the refusal is the broker's permission violation", observer.live.violations.some(v => v.operation === "publish" && v.subject === `$JS.API.CONSUMER.MSG.NEXT.${stream}.${holder.consumer}`));

    const own: Reader = { ...observer, consumer: historyReaderConsumer(id.id, 1) };
    const created = await ask(own.live, `$JS.API.CONSUMER.CREATE.${stream}.${own.consumer}.${other}`, enc(JSON.stringify({
      stream_name: stream, action: "create",
      config: { name: own.consumer, filter_subject: other, ack_policy: "none", deliver_policy: "all", replay_policy: "instant", mem_storage: true, inactive_threshold: 30_000_000_000 },
    })), 2500);
    ck.eq("a create on a filter outside its reads is refused", created === undefined ? undefined : dec(created), undefined);
    ck.ok("and the refusal is the broker's permission violation", observer.live.violations.some(v => v.operation === "publish" && v.subject === `$JS.API.CONSUMER.CREATE.${stream}.${own.consumer}.${other}`));
    ck.eq("nothing else was refused", observer.live.violations.length, 2);
    const removed = await api(holder.live.nc, `$JS.API.CONSUMER.DELETE.${stream}.${holder.consumer}`, {});
    ck.eq("the admin's reader is deleted", field(removed, "success"), true);
    console.log("    H3 checked 2 refusals as the broker's own permission violation, after an allowed read that succeeded");
  });
}
