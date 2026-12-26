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
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager, type Consumer } from "@nats-io/jetstream";
import { createSuite, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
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
