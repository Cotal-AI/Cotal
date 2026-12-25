/**
 * `pullWindow` against a real broker: what one window asks for, and that a read made of windows never
 * passes over a stored message without saying so. The oversized messages are stored while the broker's
 * payload limit is higher. A proxy cuts the link: at several points with messages under way, and once
 * between the last message of a pull and its end, where nothing is lost.
 *
 * Run: pnpm smoke:pull-window:live
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager, type Consumer } from "@nats-io/jetstream";
import { createSuite, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import { leftToRead, pullWindow } from "../src/pull-window.js";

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
const readAll = async (nc: NatsConnection, consumer: Consumer, until?: number): Promise<{ seqs: number[]; windows: number[] }> => {
  const seqs: number[] = [], windows: number[] = [];
  for (let left = (await consumer.info(true)).num_pending; left > 0 && (until === undefined || (seqs.at(-1) ?? 0) < until);) {
    const before = seqs.length;
    let held = 0;
    for await (const m of pullWindow(nc, consumer, { pending: left, delivered: before, until, expires: 2_000 })) { seqs.push(m.seq); held = m.info.pending; }
    if (seqs.length === before) { left = await leftToRead(consumer, before); continue; }
    windows.push(seqs.length - before);
    left = Math.min(left - (seqs.length - before), held);
  }
  return { seqs, windows };
};
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);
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

  await fill(nc, "small", Array(250).fill(100));
  const small = await readAll(nc, await reader(nc, "small"));
  check("250 short messages arrive in order in windows of 100", same(small.seqs, upTo(250)) && same(small.windows, [100, 100, 50]), small.windows);

  // 4 MB hold 41 of these: more than the payload limit alone would allow, fewer than the count of 100.
  await fill(nc, "medium", Array(100).fill(100_000));
  const medium = await readAll(nc, await reader(nc, "medium")), first = await reader(nc, "medium");
  let got = 0;
  for await (const _ of pullWindow(nc, first, { pending: 100, delivered: 0, expires: 2_000 })) got++;
  await sleep(300);
  const sent = (await first.info()).delivered.consumer_seq;
  check("messages of 100 KB arrive in order, about 4 MB a window", same(medium.seqs, upTo(100)) && medium.windows.slice(0, -1).every((n) => n > 35 && n < 42), medium.windows);
  check("and the broker sent no more than the window yielded", got > 35 && sent === got, { got, sent });

  const until = await readAll(nc, await reader(nc, "small"), 100);
  check("a read up to a position ends with the message at it", same(until.seqs, upTo(100)), until);

  // The link. `cut` looks at each chunk from the broker and says how much of it still gets through.
  let cut: ((chunk: Buffer) => number | undefined) | undefined, cuts = 0;
  const linkPort = await pickFreePort();
  const link = net.createServer((near) => {
    const far = net.connect(port, "127.0.0.1");
    near.on("error", () => {}); far.on("error", () => {});
    near.pipe(far);
    far.on("data", (chunk: Buffer) => {
      const at = cut?.(chunk);
      if (at === undefined) { near.write(chunk); return; }
      cut = undefined; cuts++;
      near.write(chunk.subarray(0, at)); far.destroy(); setTimeout(() => near.destroy(), 20);
    });
    far.on("close", () => near.destroy()); near.on("close", () => far.destroy());
  });
  await new Promise<void>((done) => link.listen(linkPort, "127.0.0.1", done));
  /** Reads `stream` over the link, cut as `where` says once the read has started. */
  const readCut = async (stream: string, where: (chunk: Buffer) => number | undefined): Promise<{ end: string; reconnects: number; sent: number }> => {
    const far = await connect({ servers: `127.0.0.1:${linkPort}`, reconnectTimeWait: 50, maxReconnectAttempts: 20 });
    let reconnects = 0;
    void (async () => { for await (const s of far.status()) if (s.type === "reconnect") reconnects++; })();
    const consumer = await reader(far, stream);
    cut = where;
    let end: string;
    try {
      const { seqs } = await readAll(far, consumer);
      end = same(seqs, upTo(150)) ? "whole" : `short: ${seqs.length}`;
    } catch (e) { end = /were lost on the way|the read is not complete/.test((e as Error).message) ? "loss reported" : `failed: ${(e as Error).message}`; }
    cut = undefined;
    const { consumer_seq: sent } = (await consumer.info()).delivered;
    await far.close();
    return { end, reconnects, sent };
  };

  // 150 messages of 2 KB, about 100 to a pull. Each cut falls into a message, so that one is lost.
  await fill(nc, "cut", Array(150).fill(2_000));
  const lost: { end: string; reconnects: number }[] = [];
  for (const after of [1, 30, 60, 99, 101, 120, 149]) {
    let rows = 0;
    lost.push(await readCut("cut", (chunk) => {
      for (let at = chunk.indexOf("$JS.ACK."); at >= 0; at = chunk.indexOf("$JS.ACK.", at + 1)) if (++rows === after) return at + 100;
      return undefined;
    }));
  }
  check("a message lost with the link is reported, never left out", lost.every((r) => r.end === "loss reported"), lost);
  check("control: the link broke once in each of these reads, and the client came back", cuts === 7 && lost.every((r) => r.reconnects === 1), { cuts, lost });

  // The first pull holds 20 messages, and the next one does not fit. The link breaks after them, before
  // the broker's word that the pull is over, so the client asks again for a full pull of 100.
  cuts = 0;
  await fill(nc, "again", [...Array<number>(20).fill(200_000), 500_000, ...Array<number>(129).fill(10)]);
  const again = await readCut("again", (chunk) => {
    const at = chunk.indexOf("NATS/1.0 409");
    return at < 0 ? undefined : chunk.lastIndexOf("HMSG ", at);
  });
  check("a reconnect in the middle of a pull that lost nothing leaves the read whole", again.end === "whole", again);
  check("control: the link broke once, the client came back, and the broker sent every message once", cuts === 1 && again.reconnects === 1 && again.sent === 150, { cuts, again });
  link.close();
} finally {
  await nc?.close().catch(() => {});
  if (broker) await killAndAwaitExit(broker, "SIGTERM");
  release();
  rmSync(dir, { recursive: true, force: true });
}
finish();
