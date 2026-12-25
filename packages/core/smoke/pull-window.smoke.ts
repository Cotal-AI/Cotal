/**
 * `pullWindow` against a real broker: what one window asks for, and that a read made of windows never
 * passes over a stored message without saying so. The cells that cut the link do it at several points
 * of the read, and the oversized message is stored while the broker's payload limit is higher.
 *
 * Run: pnpm smoke:pull-window
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager, type Consumer } from "@nats-io/jetstream";
import { createSuite, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import { assertReadEnded, pullWindow } from "../src/pull-window.js";

const { check, finish } = createSuite();
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
teardownPathOnSignal(dir);
const port = await pickFreePort(), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let broker: ChildProcess | undefined;
const boot = async (maxPayload: string): Promise<NatsConnection> => {
  if (broker) await killAndAwaitExit(broker, "SIGTERM");
  writeFileSync(join(dir, "c.conf"), `listen: 127.0.0.1:${port}\nmax_payload: ${maxPayload}\njetstream { store_dir: ${JSON.stringify(join(dir, "js"))} }\n`);
  broker = spawn("nats-server", ["-c", join(dir, "c.conf")], { stdio: "ignore" });
  for (let i = 0; ; i++) try { return await connect({ servers: `127.0.0.1:${port}`, reconnect: false }); } catch (e) { if (i > 50) throw e; await sleep(100); }
};
const reader = async (nc: NatsConnection, stream: string): Promise<Consumer> => {
  const info = await (await jetstreamManager(nc)).consumers.add(stream, {
    name: `r${Math.random().toString(36).slice(2)}`, ack_policy: AckPolicy.None, deliver_policy: DeliverPolicy.All, mem_storage: true, inactive_threshold: 30e9 });
  return jetstream(nc).consumers.getConsumerFromInfo(info);
};
/** A whole read the way the history readers make it: windows until nothing is left. */
const readAll = async (nc: NatsConnection, consumer: Consumer, seen?: (n: number) => void): Promise<{ seqs: number[]; windows: number[] }> => {
  const seqs: number[] = [], windows: number[] = [];
  for (let left = (await consumer.info(true)).num_pending; left > 0;) {
    const before = seqs.length;
    let held = 0;
    for await (const m of pullWindow(nc, consumer, left, before, 2_000)) { seqs.push(m.seq); held = m.info.pending; seen?.(seqs.length); }
    if (seqs.length === before) { await assertReadEnded(consumer, before); break; }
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

let nc = await boot("8MB");
try {
  await fill(nc, "old", [10, 5_000_000, 10, 6_000_000, 10]);
  await nc.close();
  nc = await boot("1MB");
  const old = await readAll(nc, await reader(nc, "old"));
  check("messages stored under a higher payload limit are read, each alone, and the small ones around them too", same(old.seqs, upTo(5)), old);

  await fill(nc, "small", Array(250).fill(100));
  const small = await readAll(nc, await reader(nc, "small"));
  check("250 short messages arrive in order in windows of 100", same(small.seqs, upTo(250)) && same(small.windows, [100, 100, 50]), small.windows);

  await fill(nc, "large", Array(12).fill(1_000_000));
  const large = await readAll(nc, await reader(nc, "large"));
  check("large messages arrive in order, about 4 MB a window", same(large.seqs, upTo(12)) && large.windows.every((n) => n <= 4), large.windows);

  const few = await reader(nc, "large");
  let first = 0;
  for await (const m of pullWindow(nc, few, 2, 0, 2_000)) first = m.seq;
  await sleep(300);
  const sent = (await few.info()).delivered.consumer_seq;
  check("a window for two messages asks the broker for two, whatever else is stored", first === 2 && sent === 2, { first, sent });

  // A link that breaks after some bytes of the read. The client reconnects by itself and asks again.
  let budget = Infinity, cuts = 0;
  const linkPort = await pickFreePort();
  const link = net.createServer((near) => {
    const far = net.connect(port, "127.0.0.1");
    near.on("error", () => {}); far.on("error", () => {});
    near.pipe(far);
    far.on("data", (chunk: Buffer) => {
      if (chunk.length > budget) { near.write(chunk.subarray(0, budget)); budget = Infinity; cuts++; far.destroy(); setTimeout(() => near.destroy(), 20); return; }
      budget -= chunk.length;
      near.write(chunk);
    });
    far.on("close", () => near.destroy()); near.on("close", () => far.destroy());
  });
  await new Promise<void>((done) => link.listen(linkPort, "127.0.0.1", done));
  await fill(nc, "cut", Array(150).fill(2_000));
  const outcomes: string[] = [];
  let wrong = 0;
  for (const after of [1_000, 20_000, 60_000, 120_000, 180_000, 215_000, 250_000, 300_000]) {
    const far = await connect({ servers: `127.0.0.1:${linkPort}`, reconnectTimeWait: 50, maxReconnectAttempts: 20 });
    const consumer = await reader(far, "cut");
    budget = after;
    let end: string;
    try {
      const { seqs } = await readAll(far, consumer);
      const whole = same(seqs, upTo(150));
      if (!whole) wrong++;
      end = whole ? "whole" : `short: ${seqs.length}`;
    } catch (e) { end = `refused: ${(e as Error).message.slice(0, 40)}`; }
    budget = Infinity;
    outcomes.push(end);
    await far.close();
  }
  check("a link that breaks during a read never makes it a shorter read that looks complete", wrong === 0, outcomes);
  check("control: the link broke in every one of those reads", cuts === 8, { cuts });

  // The link loses nothing here: it pauses, the client reconnects and asks again for a full window.
  let paused = 0;
  const again = await connect({ servers: `127.0.0.1:${linkPort}`, reconnectTimeWait: 20, maxReconnectAttempts: 20 });
  const held = await reader(again, "cut");
  let result: string;
  try {
    const { seqs } = await readAll(again, held, (n) => { if (n === 20) { paused++; void again.reconnect(); } });
    result = same(seqs, upTo(150)) ? "whole" : `short: ${seqs.length}`;
  } catch (e) { result = `refused: ${(e as Error).message}`; }
  check("a reconnect of the same client in the middle of a window does not pass over messages", paused === 1 && !result.startsWith("short"), { result });
  await again.close();
  link.close();
} finally {
  await nc.close().catch(() => {});
  if (broker) await killAndAwaitExit(broker, "SIGTERM");
  rmSync(dir, { recursive: true, force: true });
}
finish();
