/**
 * The Manager's side of custodian protocol v2: the one SeatClient per seat says hello with the seat's
 * assignment, claims the next generation, releases on a clean stop, treats a hello with no
 * generation as a v1 custodian, and stops using a seat it lost without claiming again.
 * Part E drives the client against a scripted custodian socket; part F against real synthetic seats.
 */
import { readFileSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { FrameReader, encodeFrame } from "../src/protocol.js";
import { SeatClient, adoptSeatSync, launchSeat, seatId, type SeatHandle, type SeatRecord } from "../src/index.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEAT CONTROLLER CLIENT COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}

let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
    return;
  }
  fail++;
  console.log(`  ✗ FAIL: ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await wait(25);
  return predicate();
};
const settle = async <T>(p: Promise<T>, ms = 2_000): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
  try {
    const value = await Promise.race([p, wait(ms).then(() => { throw new Error("timed out"); })]);
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
};
const live = (pid: number): boolean => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const s = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[0];
    return s !== undefined && s !== "Z";
  } catch {
    return false;
  }
};

type Msg = Record<string, unknown>;
/** The parts of the v2 handle these cells read. Reached through a cast so this file compiles before they exist. */
type V2Handle = SeatHandle & {
  custody(): Promise<{ protocol: number; gen?: number }>;
  onSuperseded(fn: () => void): () => void;
};
const v2 = (h: SeatHandle): V2Handle => h as V2Handle;

const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const root = makeSeatRoot("cotal-seat-cli-");
const handles: SeatHandle[] = [];
const servers: Server[] = [];
const seats: SeatRecord[] = [];

/** A scripted custodian: records every frame and answers from `script`, or a plain ok. `null` says the script wrote the answer itself. */
async function scripted(name: string, script: (m: Msg, sock: Socket) => Msg | null | undefined): Promise<{ record: SeatRecord; frames: Msg[]; connections: () => number; socks: Socket[] }> {
  const id = seatId();
  const path = join(root, `${name}.sock`);
  const frames: Msg[] = [];
  const socks: Socket[] = [];
  let connections = 0;
  const server = createServer((sock) => {
    connections++;
    socks.push(sock);
    const reader = new FrameReader();
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      for (const raw of reader.push(chunk)) {
        const m = raw as Msg;
        frames.push(m);
        const scriptedReply = script(m, sock);
        const reply = scriptedReply === undefined ? plain(m) : scriptedReply;
        if (reply && sock.writable) sock.write(encodeFrame({ id: m.id, ...reply }));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const record: SeatRecord = { version: 1, id, name, socket: path, token: `token-${name}`, custodianPid: process.pid, childPid: process.pid, space: SPACE, managerInstanceId: MANAGER };
  return { record, frames, connections: () => connections, socks };
}

function plain(m: Msg): Msg {
  switch (m.op) {
    case "hello":
      return { ok: true, op: "hello", name: "scripted", pid: process.pid, cols: 120, rows: 32, status: "running", gen: 4, protocol: 2 };
    case "claim":
      return { ok: true, op: "claim", gen: m.gen };
    case "release":
      return { ok: true, op: "release", gen: m.gen };
    case "write":
      return { ok: true, op: "write", bytes: String(m.data).length };
    case "snapshot":
      return { ok: true, op: "snapshot", data: "", cols: 120, rows: 32 };
    case "subscribe-output":
      return { ok: true, op: "subscribe-output", sub: 1 };
    default:
      return { ok: true, op: m.op };
  }
}

const ops = (frames: Msg[]): unknown[] => frames.map((f) => f.op);

async function scriptedV2(): Promise<void> {
  const s = await scripted("v2", () => undefined);
  const h = adoptSeatSync(s.record);
  handles.push(h);
  const wrote = await settle(h.write("AFTER-CLAIM"));
  const hello = s.frames.find((f) => f.op === "hello");
  check("E1 hello carries the token, the seat id, the space and the manager instance", hello?.token === s.record.token && hello?.seat === s.record.id && hello?.space === SPACE && hello?.managerInstanceId === MANAGER, hello);
  check("E2 the first frame after hello claims the hello's generation plus one", s.frames[1]?.op === "claim" && s.frames[1]?.gen === 5, ops(s.frames));
  check("E3 a write goes out only after the claim was granted", wrote.ok && ops(s.frames).indexOf("write") > ops(s.frames).indexOf("claim") && ops(s.frames).includes("claim"), { wrote, ops: ops(s.frames) });
  const custody = await settle(Promise.resolve().then(() => v2(h).custody()));
  check("E4 the handle reports protocol 2 with the claimed generation", custody.ok && custody.value.protocol === 2 && custody.value.gen === 5, custody);
  h.release();
  check("E5 release on a clean stop sends release with the held generation", await until(() => s.frames.some((f) => f.op === "release" && f.gen === 5), 2_000), ops(s.frames));
}

async function scriptedV1(): Promise<void> {
  const s = await scripted("v1", (m) => (m.op === "hello" ? { ok: true, op: "hello", name: "scripted", pid: process.pid, cols: 120, rows: 32, status: "running" } : undefined));
  const h = adoptSeatSync(s.record);
  handles.push(h);
  const wrote = await settle(h.write("V1"));
  check("E6 a hello reply without a generation: no claim is sent", wrote.ok && !ops(s.frames).includes("claim"), { wrote, ops: ops(s.frames) });
  const custody = await settle(Promise.resolve().then(() => v2(h).custody()));
  check("E7 the handle reports the seat as a v1 custodian (not proven survivable)", custody.ok && custody.value.protocol === 1 && custody.value.gen === undefined, custody);
  h.release();
  await wait(200);
  check("E8 releasing a v1 seat sends no release frame", !ops(s.frames).includes("release"), ops(s.frames));
}

async function scriptedRefusal(): Promise<void> {
  const s = await scripted("refused", (m) => (m.op === "claim" ? { ok: false, error: "superseded" } : undefined));
  const h = adoptSeatSync(s.record);
  handles.push(h);
  const wrote = await settle(h.write("NEVER"));
  check("E9 a refused claim fails the handle's operations", !wrote.ok && /superseded/.test(wrote.error), wrote);
  await wait(1_000);
  check("E10 a refused claim is never retried: one claim, one connection, no write", s.frames.filter((f) => f.op === "claim").length === 1 && s.connections() === 1 && !ops(s.frames).includes("write"), { ops: ops(s.frames), connections: s.connections() });
}

async function scriptedCut(): Promise<void> {
  const s = await scripted("cut", () => undefined);
  const h = adoptSeatSync(s.record);
  handles.push(h);
  await settle(h.write("BEFORE-CUT"));
  let told = 0;
  try {
    v2(h).onSuperseded(() => told++);
  } catch {
    /* the cell below reports it */
  }
  const sent = s.frames.length;
  for (const sock of s.socks) sock.write(encodeFrame({ event: "superseded", gen: 6 }));
  await wait(300);
  const after = await settle(h.write("AFTER-CUT"));
  check("E11 a superseded event is reported to the Manager once", told === 1, { told });
  check("E12 after a superseded event the handle refuses operations as superseded", !after.ok && /superseded/.test(after.error), after);
  await wait(500);
  check("E13 after a superseded event nothing more is sent and nothing reconnects", s.frames.length === sent && s.connections() === 1, { ops: ops(s.frames.slice(sent)), connections: s.connections() });
}

async function scriptedUnassigned(): Promise<void> {
  const s = await scripted("unassigned", () => undefined);
  const unassigned: SeatRecord = { ...s.record };
  delete unassigned.space;
  delete unassigned.managerInstanceId;
  const h = adoptSeatSync(unassigned);
  handles.push(h);
  await settle(h.write("V1-PATH"));
  const hello = s.frames.find((f) => f.op === "hello");
  check("E14 a record without an assignment says a v1 hello and claims nothing", hello !== undefined && hello.seat === undefined && !ops(s.frames).includes("claim"), ops(s.frames));
}

/** One attach to an exited child, whose custodian sends `events` after it granted the subscription, or in one write with
 *  that answer if `together`. `act` runs once they are sent. Returns the output seen when the exit was reported, or
 *  undefined if it was not within 1.5 seconds. */
async function replay(name: string, events: (Msg | "pause")[], { act, status = "exited", together = false }: { act?: (sock: Socket, stop: () => void) => void; status?: string; together?: boolean } = {}): Promise<string | undefined> {
  const s = await scripted(name, (m, sock) => {
    if (m.op === "hello") return { ...plain(m), status };
    if (m.op !== "subscribe-output") return undefined;
    if (together) {
      sock.write(Buffer.concat([{ id: m.id, ...plain(m) }, ...events].map(encodeFrame)));
      return null;
    }
    void (async () => {
      await wait(50);
      for (const event of events) {
        if (event === "pause") await wait(150);
        else sock.write(encodeFrame(event.ok === false ? { id: m.id, ...event } : event));
      }
      act?.(sock, stop);
    })();
    return undefined;
  });
  const h = adoptSeatSync(s.record);
  handles.push(h);
  const session = h.attach();
  let seen = "";
  const stop = session.onData((data) => { seen += data.toString("utf8"); });
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 1_500);
    session.onExit(() => { clearTimeout(timer); resolve(seen); });
  });
}

async function scriptedReplay(): Promise<void> {
  const output = (text: string): Msg => ({ event: "output", sub: 1, data: Buffer.from(text, "utf8").toString("base64") });
  const end: Msg = { event: "exit", sub: 1, exit: { code: 3 } };
  const split = await replay("replay-split", ["pause", output("first "), "pause", output("last"), "pause", end]);
  check("E15 the exit waits for a replay that arrives in parts after the subscription was granted", split === "first last", { split });
  // One write need not arrive as one read, so look at what each read of a socket here parsed.
  const reads: string[] = [], push = FrameReader.prototype.push;
  FrameReader.prototype.push = function (chunk) {
    const frames = push.call(this, chunk);
    reads.push(frames.map((f) => (f as Msg).event ?? (f as Msg).op).join(" "));
    return frames;
  };
  let joined: string | undefined;
  try {
    joined = await replay("replay-joined", [output("whole"), end], { together: true });
  } finally {
    FrameReader.prototype.push = push;
  }
  check("E16 a replay and its end that arrive in one read with the answer are not waited for again", joined === "whole" && reads.some((frames) => frames.endsWith("subscribe-output output exit")), { joined, reads });
  const refused = await replay("replay-refused", [{ ok: false, error: "frame length exceeds the limit" }]);
  check("E17 a replay the custodian could not send does not hold back the exit", refused === "", { refused });
  const closed = await replay("replay-closed", [output("part")], { act: (sock) => sock.destroy() });
  check("E18 a connection that closes during the replay does not hold back the exit", closed === "part", { closed });
  const given = await replay("replay-cancelled", [output("part")], { act: (_sock, stop) => setTimeout(stop, 100) });
  check("E19 giving up the output during the replay does not hold back the exit", given === "part", { given });
  const running = await replay("replay-running", [output("live"), "pause", { event: "exit", exit: { code: 0 } }], { status: "running" });
  check("E20 a child that exits after the subscription reports it after its output", running === "live", { running });
}

/** The package exports the client, so `const off = await client.subscribeOutput(fn); off()` has to keep working. */
async function exportedClient(): Promise<void> {
  const s = await scripted("exported-client", (m) => plain(m));
  const client = new SeatClient(s.record);
  await client.connect();
  let seen = "";
  const off: () => void = await client.subscribeOutput((data) => { seen += data.toString("utf8"); });
  const output = (text: string): void => { s.socks[0]!.write(encodeFrame({ event: "output", sub: 1, data: Buffer.from(text, "utf8").toString("base64") })); };
  output("before");
  await until(() => seen === "before", 2_000);
  off();
  const told = await until(() => s.frames.some((m) => m.op === "unsubscribe-output" && m.sub === 1), 2_000);
  output("after");
  await wait(100);
  check("E21 the exported client's subscription is the function that gives it up", seen === "before" && told, { seen, told });
  client.close();
}

const CHILD = "const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.on('data',(d)=>fs.appendFileSync(process.env.SINK,d));setInterval(()=>{},1000)";
const sink = (name: string): string => {
  try {
    return readFileSync(join(root, `${name}.sink`), "utf8");
  } catch {
    return "";
  }
};

function launch(name: string): SeatRecord {
  const rec = launchSeat({
    root,
    name,
    spec: { command: process.execPath, args: ["-e", CHILD], env: { PATH: process.env.PATH ?? "", SINK: join(root, `${name}.sink`) } },
    cwd: process.cwd(),
    space: SPACE,
    managerInstanceId: MANAGER,
  });
  seats.push(rec);
  return rec;
}

/** A raw v2 socket on a real custodian that says hello and tries one claim. */
async function rawClaim(rec: SeatRecord, gen: number): Promise<Msg | undefined> {
  const sock = await new Promise<Socket>((resolve, reject) => {
    const s = connect(rec.socket);
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
  const reader = new FrameReader();
  const got: Msg[] = [];
  sock.on("data", (c) => got.push(...(reader.push(c) as Msg[])));
  sock.on("error", () => {});
  sock.write(encodeFrame({ id: 1, op: "hello", token: rec.token, seat: rec.id, space: SPACE, managerInstanceId: MANAGER }));
  sock.write(encodeFrame({ id: 2, op: "claim", gen }));
  await until(() => got.some((m) => m.id === 2), 2_000);
  sock.destroy();
  return got.find((m) => m.id === 2);
}

async function realSeats(): Promise<void> {
  const rec = launch("real");
  const h = adoptSeatSync(rec);
  handles.push(h);
  const wrote = await settle(h.write("HELD"));
  check("F1 the handle on an assigned real seat writes to the child", wrote.ok && (await until(() => sink("real").includes("HELD"), 2_000)), wrote);
  const custody = await settle(Promise.resolve().then(() => v2(h).custody()));
  check("F2 the handle holds generation 1 of the real custodian", custody.ok && custody.value.protocol === 2 && custody.value.gen === 1, custody);
  const stale = await rawClaim(rec, 1);
  check("F3 another controller's claim of the held generation 1 is refused", stale?.ok === false && stale.error === "superseded", stale);
  const over = await rawClaim(rec, 2);
  check("F3 another controller's claim of gen 2 is refused while the handle holds the seat", over?.ok === false && over.error === "superseded", over);

  const second = adoptSeatSync(rec);
  handles.push(second);
  const lost = await settle(second.write("SECOND"));
  await wait(300);
  check("F4 a second handle on a held seat fails and its write never reaches the child", !lost.ok && !sink("real").includes("SECOND"), lost);
  const still = await settle(h.write("STILL"));
  check("F5 the first handle keeps the seat", still.ok && (await until(() => sink("real").includes("STILL"), 2_000)), still);

  h.release();
  await wait(300);
  const next = await rawClaim(rec, 2);
  check("F6 after the handle releases, the next controller's claim of gen 2 is granted", next?.ok === true && next.gen === 2, next);
  check("F6 the child survives the release and the takeover", live(rec.childPid));
}

try {
  await scriptedV2();
  await scriptedV1();
  await scriptedRefusal();
  await scriptedCut();
  await scriptedUnassigned();
  await scriptedReplay();
  await exportedClient();
  await realSeats();
} finally {
  for (const h of handles) {
    try {
      h.close();
    } catch {
      /* closed */
    }
  }
  for (const server of servers) server.close();
  for (const rec of seats) {
    for (const pid of [rec.custodianPid, rec.childPid]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  }
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nSEAT CONTROLLER CLIENT ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
