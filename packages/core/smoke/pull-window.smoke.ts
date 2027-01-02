/**
 * `pullWindow` against a real broker: what one window asks for, and that a read made of windows yields
 * every stored message once and in order. The oversized messages are stored while the broker's payload
 * limit is higher. A proxy that reads the protocol frame by frame cuts the link once, between the last
 * message of a pull and its end, where nothing is lost.
 *
 * Run: pnpm smoke:pull-window:live
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { AckPolicy, DeliverPolicy, JetStreamError, jetstream, jetstreamManager, type Consumer, type ConsumerConfig } from "@nats-io/jetstream";
import { createSuite, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import { InboxReader } from "../src/inbox-reader.js";
import { pullWindow } from "../src/pull-window.js";

const { check, finish } = createSuite();
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
teardownPathOnSignal(dir);
const port = await pickFreePort(), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let broker: ChildProcess | undefined, release = () => {};
const boot = async (maxPayload: string): Promise<NatsConnection> => {
  if (broker) { await killAndAwaitExit(broker, "SIGTERM"); release(); }
  writeFileSync(join(dir, "c.conf"), `listen: 127.0.0.1:${port}\nmax_payload: ${maxPayload}\njetstream { store_dir: ${JSON.stringify(join(dir, "js"))} }\n`);
  broker = spawn("nats-server", ["-c", join(dir, "c.conf")], { stdio: "ignore" });
  release = teardownOnSignal(broker);
  for (let i = 0; ; i++) try { return await connect({ servers: `127.0.0.1:${port}`, reconnect: false }); } catch (e) { if (i > 50) throw e; await sleep(100); }
};
const reader = async (nc: NatsConnection, stream: string): Promise<Consumer> => {
  const info = await (await jetstreamManager(nc)).consumers.add(stream, {
    name: `r${Math.random().toString(36).slice(2)}`, ack_policy: AckPolicy.None, deliver_policy: DeliverPolicy.All, mem_storage: true, inactive_threshold: 30e9 });
  return jetstream(nc).consumers.getConsumerFromInfo(info);
};
/** A whole read the way the history readers make it: windows until nothing is left. */
const readAll = async (nc: NatsConnection, consumer: Consumer): Promise<{ seqs: number[]; windows: number[] }> => {
  const seqs: number[] = [], windows: number[] = [];
  for (let left = (await consumer.info(true)).num_pending; left > 0;) {
    let got = 0, held = 0;
    for await (const m of pullWindow(nc, consumer, left, 2_000)) { got++; seqs.push(m.seq); held = m.info.pending; }
    if (got === 0) throw new Error(`a window yielded nothing with ${left} messages left`);
    windows.push(got);
    left = Math.min(left - got, held);
  }
  return { seqs, windows };
};
/** The bytes of the first whole protocol frame from the broker, 0 while it is not all there. */
const frameSize = (data: Buffer): number => {
  const line = data.indexOf("\r\n");
  if (line < 0) return 0;
  const words = data.subarray(0, line).toString().split(" ");
  const size = line + 2 + (words[0] === "MSG" || words[0] === "HMSG" ? Number(words.at(-1)) + 2 : 0);
  return data.length < size ? 0 : size;
};
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const same = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const fill = async (nc: NatsConnection, stream: string, sizes: number[]) => {
  await (await jetstreamManager(nc)).streams.add({ name: stream, subjects: [stream] });
  for (const size of sizes) await jetstream(nc).publish(stream, new Uint8Array(size));
};

let nc: NatsConnection | undefined;
try {
  nc = await boot("8MB");
  await fill(nc, "old", [10, 5_000_000, 10, 6_000_000, 5_500_000, 10]);
  await nc.close();
  nc = await boot("1MB");
  const old = await readAll(nc, await reader(nc, "old"));
  check("messages stored under a higher payload limit arrive in order, each from a pull of its own", same(old.seqs, upTo(6)) && same(old.windows, [1, 1, 1, 1, 1, 1]), old);

  // The same messages through the reader that stays on an inbox. A second connection sees what it asks for.
  const manage = await jetstreamManager(nc), watch = await connect({ servers: `127.0.0.1:${port}` });
  const asked = new Map<string, { max_bytes?: number; batch?: number }[]>();
  watch.subscribe("$JS.API.CONSUMER.MSG.NEXT.>", { callback: (_e, m) => { const name = m.subject.split(".").at(-1)!; asked.set(name, [...asked.get(name) ?? [], m.json()]); } });
  await watch.flush();
  const create = (stream: string, name: string, config: Partial<ConsumerConfig> = {}) => manage.consumers.add(stream,
    { durable_name: name, ack_policy: AckPolicy.Explicit, deliver_policy: DeliverPolicy.All, ...config });
  const inbox = async (stream: string, name: string, config: Partial<ConsumerConfig> = {}): Promise<Consumer> =>
    jetstream(nc!).consumers.getConsumerFromInfo(await create(stream, name, config));
  const until = async (done: () => boolean | Promise<boolean>) => { for (let i = 0; i < 100 && !(await done()); i++) await sleep(50); };
  const collect = (messages: InboxReader) => {
    const seqs: number[] = [];
    return { seqs, end: (async () => { for await (const m of messages) { seqs.push(m.seq); m.ack(); } })().then(() => "ended", (e: Error) => e.message) };
  };
  const waits = async (consumer: Consumer) => (await consumer.info()).num_waiting;
  await manage.streams.add({ name: "empty", subjects: ["empty"] });

  for (const [stream, name, max_bytes] of [["old", "any", undefined], ["old", "capped", 1_000_000], ["empty", "bare", undefined]] as const) {
    const consumer = await inbox(stream, name, { max_bytes }), had = (await consumer.info(true)).num_pending;
    const messages = new InboxReader(nc, consumer);
    await sleep(100);
    const early = asked.get(name)?.length ?? 0, { seqs, end } = collect(messages);
    await until(async () => seqs.length >= had && await waits(consumer) === 1);
    const first = [...seqs];
    await jetstream(nc).publish(stream, new Uint8Array(10));
    await until(async () => seqs.length > had && await waits(consumer) === 1);
    check(`an inbox reader asks for nothing until it is read, gets what waits and then a new message (${name})`,
      early === 0 && same(first, upTo(had)) && same(seqs, upTo(had + 1)), { early, had, first, seqs });
    const requests = asked.get(name) ?? [], budgets = [...new Set(requests.map((r) => r.max_bytes ?? 0))];
    if (had > 0) check(`it asks by bytes, and alone only for the three messages that are larger (${name})`,
      same(budgets, [max_bytes ?? 4 * 1024 * 1024, 0]) && requests.filter((r) => !r.max_bytes).every((r) => r.batch === 1) && requests.filter((r) => !r.max_bytes).length === 3, requests.map((r) => `${r.batch}x${r.max_bytes ?? 0}`).join(" "));
    const waiting = await waits(consumer), began = Date.now();
    await messages.close();
    await until(async () => await waits(consumer) === 0);
    const ms = Date.now() - began;
    check(`a close ends the pull that waits at the broker within a second (${name})`, waiting === 1 && ms < 1_000 && await waits(consumer) === 0 && await end === "ended", { waiting, ms });
  }

  const wide = pullWindow({ info: { max_payload: 40 * 1024 * 1024 } as NatsConnection["info"] }, await inbox("old", "wide"), 2, 2_000);
  await wide.next();
  await wide.return();
  await until(() => asked.has("wide"));
  check("a pull asks for 32 MB at most where the broker allows messages of 40 MB", asked.get("wide")?.[0]?.max_bytes === 32 * 1024 * 1024, asked.get("wide"));

  // The consumer's limit is lowered under a reader. Its next pull is refused, and it goes on under the new limit.
  const lowered = await inbox("empty", "lowered", { deliver_policy: DeliverPolicy.New }), low = collect(new InboxReader(nc, lowered));
  await until(async () => await waits(lowered) === 1);
  await manage.consumers.update("empty", "lowered", { max_bytes: 1_000_000 });
  for (let i = 0; i < 3; i++) { await jetstream(nc).publish("empty", new Uint8Array(10)); await sleep(300); }
  await fill(nc, "empty", Array(150).fill(100));
  await until(() => low.seqs.length >= 153);
  check("a reader goes on when its consumer's byte limit is lowered, and asks for no more than that",
    low.seqs.length === 153 && asked.get("lowered")!.at(-1)!.max_bytes === 1_000_000, { got: low.seqs.length, last: asked.get("lowered")!.at(-1) });

  /** The same consumer, with some of its methods replaced. */
  const patched = (real: Consumer, over: Partial<Pick<Consumer, "info" | "fetch">>): Consumer =>
    new Proxy(real, { get: (t, k) => (over as Record<PropertyKey, unknown>)[k] ?? Reflect.get(t, k).bind?.(t) ?? Reflect.get(t, k) });

  // It is lowered again right after the broker has told the reader the first new limit.
  const stepped = await inbox("empty", "steps", { deliver_policy: DeliverPolicy.New });
  let told = 0;
  const steps = collect(new InboxReader(nc, patched(stepped, { info: async (cached) => {
    const info = await stepped.info(cached);
    if (!cached && told++ === 0) await manage.consumers.update("empty", "steps", { max_bytes: 500_000 });
    return info;
  } })));
  await until(async () => (await manage.consumers.info("empty", "steps")).num_waiting === 1);
  await manage.consumers.update("empty", "steps", { max_bytes: 1_000_000 });
  await fill(nc, "empty", Array(150).fill(100)); // more than the pull that waits takes
  await until(() => steps.seqs.length >= 150);
  const limits = (asked.get("steps") ?? []).map((q) => q.max_bytes ?? 0).filter((b, i, all) => b !== all[i - 1]);
  check("a reader goes on when the limit is lowered twice before its next pull", steps.seqs.length === 150
    && same(limits, [4 * 1024 * 1024, 1_000_000, 500_000]), { got: steps.seqs.length, limits });

  // After a reconnect the client reads the consumer again and repeats the open pull under its first limit.
  const renewed = await inbox("empty", "renewed", { deliver_policy: DeliverPolicy.New });
  let opens = 0, answers = 0;
  const renews = collect(new InboxReader(nc, patched(renewed, {
    fetch: async (opts) => {
      if (opens++ === 0) {
        await manage.consumers.update("empty", "renewed", { max_bytes: 1_000_000 });
        await renewed.info();
      }
      return renewed.fetch(opts);
    },
    info: async (cached) => {
      const info = await renewed.info(cached);
      if (!cached && answers++ === 0) await manage.consumers.update("empty", "renewed", { max_bytes: 500_000 });
      return info;
    },
  })));
  await until(() => (asked.get("renewed") ?? []).some((q) => q.max_bytes === 500_000));
  await fill(nc, "empty", Array(3).fill(100));
  await until(() => renews.seqs.length >= 3);
  check("a reader goes on when the limit is lowered twice and the client has already read the first one",
    renews.seqs.length === 3 && same((asked.get("renewed") ?? []).map((q) => q.max_bytes ?? 0).slice(0, 3), [4 * 1024 * 1024, 1_000_000, 500_000]),
    { got: renews.seqs.length, asked: asked.get("renewed") });

  const strict = await Promise.race([collect(new InboxReader(nc, await inbox("empty", "strict", { max_expires: 1e9 }))).end, sleep(5_000).then(() => "nothing")]);
  check("a pull the consumer never allows ends the read with the broker's reason", /exceeded maxrequestexpires/i.test(strict), strict);

  // The inbox is deleted and comes back, and the first question whether it is there gets no answer. No message
  // arrives. Its next deletion is reported again.
  const reports: string[] = [], real = await inbox("empty", "again", { deliver_policy: DeliverPolicy.New });
  let questions = 0;
  const returned = new InboxReader(nc, patched(real, { info: async (cached) => {
    if (cached) return real.info(cached);
    if (questions++ > 0) return real.info().then((info) => { reports.push("answered"); return info; });
    await create("empty", "again", { deliver_policy: DeliverPolicy.New });
    reports.push("no answer");
    throw new TimeoutError();
  } }), (report) => reports.push(report)), came = collect(returned);
  await until(async () => await waits(real) === 1);
  await manage.consumers.delete("empty", "again");
  await until(async () => await waits(real).catch(() => 0) === 1);
  await manage.consumers.delete("empty", "again");
  await until(() => reports.length >= 5);
  check("a deleted inbox that is back is reported found once the broker says so, and its next deletion is reported again",
    same(reports.slice(0, 5), ["deleted", "no answer", "answered", "found", "deleted"]) && came.seqs.length === 0, { reports, got: came.seqs.length });
  await returned.close();

  // A pull fails for a passing reason, and the limit is lowered right after the broker said that the inbox is there.
  const both = await inbox("old", "both", { deliver_policy: DeliverPolicy.New });
  let broken = 0;
  const twice = collect(new InboxReader(nc, patched(both, {
    fetch: async (opts) => { if (broken++ === 0) throw new JetStreamError("heartbeats missed"); return both.fetch(opts); },
    info: async (cached) => {
      const info = await both.info(cached);
      if (!cached && broken === 1) await manage.consumers.update("old", "both", { max_bytes: 1_000_000 });
      return info;
    } })));
  await until(async () => broken >= 3 && await waits(both) === 1);
  await jetstream(nc).publish("old", new Uint8Array(10));
  await until(() => twice.seqs.length === 1);
  check("a reader follows a lowered limit also right after another failure", twice.seqs.length === 1
    && same((asked.get("both") ?? []).map((q) => q.max_bytes ?? 0).slice(0, 2), [4 * 1024 * 1024, 1_000_000]), { got: twice.seqs, asked: asked.get("both") });

  // The reader is stopped while its pull is being opened.
  const slow = await inbox("old", "slow");
  let opening = false, open = () => {};
  const late = new InboxReader(nc, patched(slow, { fetch: async (opts) => {
    const iter = await slow.fetch(opts);
    opening = true;
    await new Promise<void>((resolve) => { open = resolve; });
    return iter;
  } })), lateRead = collect(late);
  await until(() => opening);
  const closing = late.close();
  open();
  await closing;
  await nc.flush();
  await sleep(300);
  check("a reader stopped while a pull is opening asks for nothing", await lateRead.end === "ended" && !asked.has("slow")
    && (await slow.info()).num_ack_pending === 0, { asked: asked.get("slow"), pending: (await slow.info()).num_ack_pending });

  // Ten messages are here, the caller has the first one, and the reader is closed.
  await fill(nc, "ten", Array(10).fill(10));
  const ten = await inbox("ten", "ten"), left = new InboxReader(nc, ten), leaving = left[Symbol.asyncIterator]();
  const had1 = await leaving.next();
  await until(async () => (await ten.info()).num_ack_pending === 10);
  await sleep(200);
  await left.close();
  const after = await leaving.next(), next = new InboxReader(nc, ten), taken = collect(next), from = Date.now();
  await until(() => taken.seqs.length >= 9);
  check("a closed reader that is read once more hands out nothing, and the next one then gets the rest at once", !had1.done && had1.value.seq === 1 && after.done === true
    && same([...taken.seqs].sort((a, b) => a - b), upTo(10).slice(1)) && Date.now() - from < 5_000, { after: after.done, taken: taken.seqs, ms: Date.now() - from });
  await next.close();

  // The inbox is missing, so the reader waits before it asks again, and the connection closes meanwhile.
  const own = await connect({ servers: `127.0.0.1:${port}` }), said: string[] = [];
  await create("empty", "leaves");
  const leaves = collect(new InboxReader(own, await jetstream(own).consumers.get("empty", "leaves"), (report) => said.push(report)));
  await until(async () => (await manage.consumers.info("empty", "leaves")).num_waiting === 1);
  await manage.consumers.delete("empty", "leaves");
  await until(() => said.includes("missing"));
  await own.close();
  check("a reader that waits because its inbox is missing ends when its connection closes", said.includes("missing")
    && await Promise.race([leaves.end, sleep(2_000).then(() => "nothing")]) === "ended", said);

  // One message has been handed out and the reader is not asked for the next.
  const half = new InboxReader(nc, await inbox("old", "half")), reading = half[Symbol.asyncIterator]();
  const one = await reading.next();
  const second = await (async () => { for await (const _ of half) return "read"; })().catch((e: Error) => e.message);
  const settled = await Promise.race([half.close().then(() => "closed"), sleep(2_000).then(() => "nothing")]);
  check("a reader is read once", one.done === false && /already being read/.test(String(second)), second);
  check("a close settles while a message is with the caller", settled === "closed", settled);
  await reading.return();

  const gone = await connect({ servers: `127.0.0.1:${port}` });
  await gone.close();
  check("a reader is not made on a closed connection", (() => { try { new InboxReader(gone, real); return false; } catch { return true; } })());
  await watch.close();

  await fill(nc, "small", Array(250).fill(100));
  const small = await readAll(nc, await reader(nc, "small"));
  check("250 short messages arrive in order in windows of 100", same(small.seqs, upTo(250)) && same(small.windows, [100, 100, 50]), small.windows);

  // 4 MB hold 41 of these: more than the payload limit alone would allow, fewer than the count of 100.
  await fill(nc, "medium", Array(100).fill(100_000));
  const medium = await readAll(nc, await reader(nc, "medium")), first = await reader(nc, "medium");
  let got = 0;
  for await (const _ of pullWindow(nc, first, 100, 2_000)) got++;
  await sleep(300);
  const sent = (await first.info()).delivered.consumer_seq;
  check("messages of 100 KB arrive in order, about 4 MB a window", same(medium.seqs, upTo(100)) && medium.windows.length === 3 && medium.windows.slice(0, -1).every((n) => n > 35 && n < 42), medium.windows);
  check("and the broker sent no more than the window yielded", got > 35 && got < 42 && sent === got, { got, sent });

  // The pull holds 100 of these, and the caller wants fewer.
  const part = await reader(nc, "small"), few: number[] = [], none: number[] = [];
  for await (const m of pullWindow(nc, part, 0, 2_000)) none.push(m.seq);
  for await (const m of pullWindow(nc, part, 30, 2_000)) few.push(m.seq);
  check("a window yields no more than the count it was given, also none", same(none, []) && same(few, upTo(30)), { none, few });

  // The first pull holds 20 messages, and the next one does not fit. The link breaks after them, in place
  // of the broker's word that the pull is over, so the client asks again for a full pull of 100.
  await fill(nc, "again", [...Array<number>(20).fill(200_000), 500_000, ...Array<number>(129).fill(10)]);
  let armed = false, cuts = 0;
  const linkPort = await pickFreePort();
  const link = net.createServer((near) => {
    const far = net.connect(port, "127.0.0.1");
    near.on("error", () => {}); far.on("error", () => {});
    near.pipe(far);
    let held = Buffer.alloc(0);
    far.on("data", (chunk: Buffer) => {
      held = Buffer.concat([held, chunk]);
      for (let size = frameSize(held); size > 0; size = frameSize(held)) {
        const frame = held.subarray(0, size);
        held = held.subarray(size);
        if (armed && frame.includes("\r\nNATS/1.0 409")) {
          armed = false; cuts++;
          held = Buffer.alloc(0);
          far.destroy();
          return;
        }
        near.write(frame);
      }
    });
    // `end` sends what was written before it closes, so everything ahead of the cut arrives.
    far.on("close", () => near.end()); near.on("close", () => far.destroy());
  });
  await new Promise<void>((done) => link.listen(linkPort, "127.0.0.1", done));
  const far = await connect({ servers: `127.0.0.1:${linkPort}`, reconnectTimeWait: 50, maxReconnectAttempts: 20 });
  let reconnects = 0;
  void (async () => { for await (const s of far.status()) if (s.type === "reconnect") reconnects++; })();
  const over = await reader(far, "again");
  armed = true;
  const again = await readAll(far, over), total = (await over.info()).delivered.consumer_seq;
  check("control: the link was cut once in place of the end of a pull, the client came back, and the broker sent every message once", cuts === 1 && reconnects === 1 && total === 150, { cuts, reconnects, total });
  // More than 100 from one window: the same pull went on after the reconnect.
  check("a pull that is asked again after a reconnect goes on, and the read is whole", same(again.seqs, upTo(150)) && same(again.windows, [120, 30]), again.windows);
  await far.close();
  link.close();
} finally {
  await nc?.close().catch(() => {});
  if (broker) await killAndAwaitExit(broker, "SIGTERM");
  release();
  rmSync(dir, { recursive: true, force: true });
}
finish();
