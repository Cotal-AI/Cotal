/**
 * Custodian protocol v2: one controller per custodian, fenced by a claim generation.
 * Synthetic seats only: the child is a node process that appends every byte it reads to a file.
 * E: what the note of a run says decides a takeover only when it is readable, of this run and asks for a stop.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { FrameReader, encodeFrame } from "../src/protocol.js";
import { endingBytes, launchSeat, readRunEnding, recordPath, seatId, type RunEnding, type RunEndingTarget, type SeatRecord } from "../src/index.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEAT CONTROLLER GENERATION COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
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
const state = (pid: number): string => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[0] ?? "unknown";
  } catch {
    return "gone";
  }
};
const live = (pid: number): boolean => state(pid) !== "gone" && state(pid) !== "Z";

type Msg = Record<string, unknown>;

/** One connection to a custodian, local or held by another process, seen as frames in and out. */
class Wire {
  readonly messages: Msg[] = [];
  closed = false;
  /** The code of the error that ended a local socket, such as a write that met a peer already gone. */
  failure?: string;
  private nextId = 1;
  constructor(
    private readonly push: (m: Msg) => void,
    readonly sock?: Socket,
  ) {}
  receive(m: Msg): void {
    this.messages.push(m);
  }
  send(op: string, fields: Msg = {}): number {
    const id = this.nextId++;
    this.push({ id, op, ...fields });
    return id;
  }
  async reply(id: number, ms = 2_000): Promise<Msg | undefined> {
    await until(() => this.closed || this.messages.some((m) => m.id === id), ms);
    return this.messages.find((m) => m.id === id);
  }
  async call(op: string, fields: Msg = {}, ms = 2_000): Promise<Msg | undefined> {
    return this.reply(this.send(op, fields), ms);
  }
  event(name: string): Msg | undefined {
    return this.messages.find((m) => m.event === name);
  }
}

const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const root = makeSeatRoot("cotal-seat-gen-");
const sockets: Socket[] = [];
const remotes: ChildProcess[] = [];
const seats: SeatRecord[] = [];

async function dial(path: string): Promise<{ wire: Wire; sock: Socket }> {
  const sock = await new Promise<Socket>((resolve, reject) => {
    const s = connect(path);
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
  sockets.push(sock);
  const reader = new FrameReader();
  const wire = new Wire((m) => {
    if (sock.writable) sock.write(encodeFrame(m));
  }, sock);
  sock.on("data", (chunk) => {
    for (const m of reader.push(chunk)) wire.receive(m as Msg);
  });
  sock.on("close", () => {
    wire.closed = true;
  });
  sock.on("error", (err: NodeJS.ErrnoException) => {
    wire.failure = err.code;
    wire.closed = true;
  });
  return { wire, sock };
}

/** A controller in its own process, so the custodian sees a different peer pid that can be killed. */
const REMOTE = `
const net = require("node:net");
const s = net.connect(process.argv[1]);
let buf = Buffer.alloc(0);
let line = "";
s.on("connect", () => process.stdout.write('{"connected":true}\\n'));
s.on("data", (c) => {
  buf = Buffer.concat([buf, c]);
  while (buf.length >= 4) {
    const n = buf.readUInt32BE(0);
    if (buf.length < 4 + n) break;
    process.stdout.write(buf.subarray(4, 4 + n).toString("utf8") + "\\n");
    buf = buf.subarray(4 + n);
  }
});
s.on("close", () => process.stdout.write('{"closed":true}\\n'));
s.on("error", () => {});
process.stdin.on("data", (d) => {
  line += d;
  let i;
  while ((i = line.indexOf("\\n")) >= 0) {
    const body = Buffer.from(line.slice(0, i), "utf8");
    line = line.slice(i + 1);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length, 0);
    s.write(Buffer.concat([head, body]));
  }
});
`;

async function dialRemote(path: string): Promise<{ wire: Wire; proc: ChildProcess }> {
  const proc = spawn(process.execPath, ["-e", REMOTE, path], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH ?? "" } });
  remotes.push(proc);
  proc.stdin?.on("error", () => {});
  const wire = new Wire((m) => {
    proc.stdin?.write(`${JSON.stringify(m)}\n`);
  });
  let connected = false;
  let pending = "";
  proc.stdout?.on("data", (d: Buffer) => {
    pending += d.toString("utf8");
    let i;
    while ((i = pending.indexOf("\n")) >= 0) {
      const m = JSON.parse(pending.slice(0, i)) as Msg;
      pending = pending.slice(i + 1);
      if (m.connected === true) connected = true;
      else if (m.closed === true) wire.closed = true;
      else wire.receive(m);
    }
  });
  proc.on("exit", () => {
    wire.closed = true;
  });
  if (!(await until(() => connected, 5_000))) throw new Error("remote controller did not connect");
  return { wire, proc };
}

const sinkPath = (name: string): string => join(root, `${name}.sink`);
const sink = (name: string): string => {
  try {
    return readFileSync(sinkPath(name), "utf8");
  } catch {
    return "";
  }
};
const CHILD = "const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.on('data',(d)=>fs.appendFileSync(process.env.SINK,d));setInterval(()=>process.stdout.write('tick\\n'),100)";

function launch(name: string, ending?: RunEndingTarget, child = CHILD): SeatRecord {
  // The assignment is spread in, so the call also compiles against a launcher that does not know it.
  const assignment = { space: SPACE, managerInstanceId: MANAGER };
  const rec = launchSeat({
    root,
    name,
    spec: { command: process.execPath, args: ["-e", child], env: { PATH: process.env.PATH ?? "", SINK: sinkPath(name) } },
    cwd: process.cwd(),
    ...(ending ? { ending } : {}),
    ...assignment,
  });
  seats.push(rec);
  return rec;
}

const hello = (wire: Wire, rec: SeatRecord, over: Msg = {}): Promise<Msg | undefined> =>
  wire.call("hello", { token: rec.token, seat: rec.id, space: SPACE, managerInstanceId: MANAGER, ...over });
const refused = (reply: Msg | undefined): boolean => reply?.ok === false && reply.error === "superseded";
const granted = (reply: Msg | undefined, gen: number): boolean => reply?.ok === true && reply.gen === gen;

/** A v2 socket that said hello and never claimed. */
async function bystander(rec: SeatRecord): Promise<Wire> {
  const { wire } = await dial(rec.socket);
  await hello(wire, rec);
  return wire;
}

/** Starts a write frame on `sock`, lets `cut` run, then finishes the frame. */
async function writeAcross(sock: Socket, data: string, cut: () => Promise<unknown>): Promise<void> {
  const frame = encodeFrame({ id: 900, op: "write", data });
  sock.write(frame.subarray(0, 6));
  await wait(150);
  await cut();
  if (sock.writable) sock.write(frame.subarray(6));
  await wait(400);
}

async function assignmentAndFences(): Promise<void> {
  const rec = launch("fences");
  const raw = JSON.parse(readFileSync(recordPath(root, rec.id), "utf8")) as Msg;
  check("A1 the seat record carries the space and manager instance it was launched for", raw.space === SPACE && raw.managerInstanceId === MANAGER, { space: raw.space, managerInstanceId: raw.managerInstanceId });

  for (const [cell, over] of [
    ["A2 hello naming another seat is refused", { seat: seatId() }],
    ["A3 hello naming another space is refused", { space: "other-space" }],
    ["A4 hello naming another manager instance is refused", { managerInstanceId: "other-manager" }],
  ] as const) {
    const { wire } = await dial(rec.socket);
    const reply = await hello(wire, rec, over);
    check(cell, reply?.ok === false, reply);
  }

  const { wire: v2 } = await dial(rec.socket);
  const greeting = await hello(v2, rec);
  check("A5 v2 hello answers protocol 2 and gen 0 with no screen", greeting?.ok === true && greeting.protocol === 2 && greeting.gen === 0 && !("screen" in greeting) && !("data" in greeting), greeting);
  const health = await v2.call("health");
  check("A6 health after a v2 hello reports protocol 2", health?.ok === true && health.protocol === 2, health);

  const w = await bystander(rec);
  const write = await w.call("write", { data: "UNCLAIMED-WRITE" });
  await wait(300);
  check("A7 an unclaimed socket's write is refused as superseded", refused(write), write);
  check("A7 the unclaimed write never reaches the child", !sink("fences").includes("UNCLAIMED-WRITE"));
  check("A7 the refused socket is closed", await until(() => w.closed, 1_500));

  for (const [cell, op, fields] of [
    ["A8 an unclaimed socket cannot subscribe to output", "subscribe-output", {}],
    ["A9 an unclaimed socket cannot read the screen", "snapshot", {}],
    ["A10 an unclaimed socket cannot resize", "resize", { cols: 80, rows: 24 }],
    ["A11 an unclaimed socket cannot wait on the exit", "wait-exit", {}],
  ] as const) {
    const s = await bystander(rec);
    const reply = await s.call(op, fields, 1_000);
    check(cell, refused(reply), reply);
  }
  const intr = await bystander(rec);
  const intrReply = await intr.call("interrupt");
  await wait(300);
  check("A12 an unclaimed socket's interrupt is refused and no ^C reaches the child", refused(intrReply) && !sink("fences").includes("\x03"), intrReply);

  const { wire: c1 } = await dial(rec.socket);
  const { wire: c2 } = await dial(rec.socket);
  await hello(c1, rec);
  await hello(c2, rec);
  const r1 = c1.send("claim", { gen: 1 });
  const r2 = c2.send("claim", { gen: 1 });
  const [a, b] = [await c1.reply(r1), await c2.reply(r2)];
  // The loser may be cut by the winner's claim before its own frame is read, so it sees only the
  // event. Its frame may also leave after the custodian has dropped the socket: that write fails
  // with EPIPE, and Node destroys a socket on a failed write without reading the event still
  // waiting in it. A14 then shows the custodian alive under the winner, so the cut was a claim's.
  const cut = (wire: Wire): boolean => wire.event("superseded")?.gen === 1 || wire.failure === "EPIPE";
  const lost = (wire: Wire, reply: Msg | undefined): boolean => refused(reply) || (reply === undefined && cut(wire));
  check("A13 two concurrent claims of gen 1: one wins, the other is superseded", (granted(a, 1) && lost(c2, b)) || (granted(b, 1) && lost(c1, a)), { a, b, failures: [c1.failure, c2.failure] });
  const holder = granted(a, 1) ? c1 : c2;
  await holder.call("write", { data: "HOLDER-ONE" });
  check("A14 the holder's write reaches the child", await until(() => sink("fences").includes("HOLDER-ONE"), 2_000));

  const skip = await bystander(rec);
  const skipped = await skip.call("claim", { gen: 3 });
  check("A15 a claim that skips a generation is refused as superseded", refused(skipped), skipped);
  const early = await bystander(rec);
  const tooEarly = await early.call("claim", { gen: 2 });
  check("A16 claim gen 2 is refused while the holder is connected and alive", refused(tooEarly), tooEarly);

  const { wire: v1 } = await dial(rec.socket);
  const v1Reply = await v1.call("hello", { token: rec.token });
  check("A17 a v1 hello after a claim is refused as superseded", refused(v1Reply), v1Reply);
  check("A17 the v1 socket is closed", await until(() => v1.closed, 1_500));

  const released = await holder.call("release", { gen: 1 });
  check("A18 the holder releases gen 1", released?.ok === true, released);

  const next = await bystander(rec);
  let nextClaim: Msg | undefined;
  if (!holder.sock) throw new Error("local wire without a socket");
  await writeAcross(holder.sock, "OLD-ACROSS-CUT", async () => {
    nextClaim = await next.call("claim", { gen: 2 });
  });
  check("A19 after the release, claim gen 2 is granted", granted(nextClaim, 2), nextClaim);
  check("A20 the old holder is told it was superseded at gen 2", holder.event("superseded")?.gen === 2, holder.event("superseded"));
  check("A20 the old holder's socket is closed", await until(() => holder.closed, 1_500));
  check("A21 a write the old holder began before the cut never reaches the child", !sink("fences").includes("OLD-ACROSS-CUT"));
  await next.call("write", { data: "HOLDER-TWO" });
  check("A22 the new holder's write reaches the child", await until(() => sink("fences").includes("HOLDER-TWO"), 2_000));

  const stopper = await bystander(rec);
  const stop = await stopper.call("stop", { mode: "hard" });
  await wait(500);
  check("A23 a non-holder's hard stop is refused and the child lives", refused(stop) && live(rec.childPid), { stop, child: state(rec.childPid) });
}

async function holderDeath(): Promise<void> {
  const rec = launch("death");
  const { wire: remote, proc } = await dialRemote(rec.socket);
  const greeting = await hello(remote, rec);
  const claim = await remote.call("claim", { gen: 1 });
  check("B1 a controller in another process claims gen 1", greeting?.ok === true && granted(claim, 1), { greeting, claim });

  const local = await bystander(rec);
  const early = await local.call("claim", { gen: 2 });
  check("B2 claim gen 2 is refused while the holder process lives", refused(early), early);
  await remote.call("write", { data: "REMOTE-STILL" });
  check("B3 the holder is not displaced by the refused claim", await until(() => sink("death").includes("REMOTE-STILL"), 2_000));

  proc.kill("SIGKILL");
  await until(() => proc.exitCode !== null || proc.signalCode !== null, 5_000);
  const after = await bystander(rec);
  const taken = await after.call("claim", { gen: 2 });
  check("B4 once the holder process is gone, claim gen 2 is granted", granted(taken, 2), taken);
  check("B4 the seat's child survives the takeover", live(rec.childPid), state(rec.childPid));
}

async function v1Compatibility(): Promise<void> {
  const rec = launch("compat");
  const { wire: v1, sock } = await dial(rec.socket);
  const greeting = await v1.call("hello", { token: rec.token });
  check("C1 a v1 hello before any claim is accepted", greeting?.ok === true, greeting);
  await v1.call("write", { data: "V1-WRITE" });
  check("C2 the v1 controller's write reaches the child", await until(() => sink("compat").includes("V1-WRITE"), 2_000));

  const v2 = await bystander(rec);
  let claim: Msg | undefined;
  await writeAcross(sock, "V1-ACROSS-CUT", async () => {
    claim = await v2.call("claim", { gen: 1 });
  });
  check("C3 a v2 claim of gen 1 is granted while a v1 controller is attached", granted(claim, 1), claim);
  check("C4 the v1 controller is told it was superseded and closed", v1.event("superseded")?.gen === 1 && (await until(() => v1.closed, 1_500)), v1.event("superseded"));
  check("C5 a write the v1 controller began before the cut never reaches the child", !sink("compat").includes("V1-ACROSS-CUT"));
}

async function claimWindow(): Promise<void> {
  const rec = launch("window");
  const { wire: v2 } = await dial(rec.socket);
  const { wire: v1 } = await dial(rec.socket);
  const greeting = await hello(v2, rec);
  const v1Greeting = await v1.call("hello", { token: rec.token });
  check("D0 a v2 and a v1 controller both said hello", greeting?.ok === true && v1Greeting?.ok === true, { greeting, v1Greeting });
  check("D1 a v2 socket that said hello and never claimed is closed by the custodian", await until(() => v2.closed, 7_000));
  check("D2 a v1 controller is not closed by that bound", !v1.closed);
  check("D2 the child is still running", live(rec.childPid), state(rec.childPid));
}

const uid = (tag: string): string => tag.padEnd(32, "0");
const noteBytes = (runId: string, state: RunEnding["state"], cause?: string): Buffer => endingBytes({
  version: 1, lifecycleUid: uid("life"), instanceId: uid("instance"), runId, boot: "boot-under-test", host: "a".repeat(64), once: false,
  recordDigest: null, state, at: 1, ...(cause ? { cause } : {}),
});
const noted = (target: RunEndingTarget): string => {
  try {
    const row = readRunEnding(target.path);
    return `${row.runId === target.runId ? "this" : "other"}:${row.state}`;
  } catch { return existsSync(target.path) ? "damaged" : "missing"; }
};

/** Launches a seat with a note, changes the note while no controller holds the seat, and takes the seat over. */
async function takeOver(name: string, change: (target: RunEndingTarget) => void): Promise<{ rec: SeatRecord; target: RunEndingTarget; next: Wire; claim: Msg | undefined }> {
  const target = { path: join(root, `${name}.note`), runId: uid(name) };
  writeFileSync(target.path, noteBytes(target.runId, "running"), { mode: 0o600 });
  const rec = launch(name, target);
  const first = await bystander(rec);
  await first.call("claim", { gen: 1 });
  await first.call("release", { gen: 1 });
  change(target);
  const next = await bystander(rec);
  return { rec, target, next, claim: await next.call("claim", { gen: 2 }) };
}

async function runNotes(): Promise<void> {
  const over: Array<[string, string, (target: RunEndingTarget) => void, string]> = [
    ["E1", "says that the run goes on", () => {}, "this:running"],
    ["E2", "is missing", (target) => rmSync(target.path), "missing"],
    ["E3", "is damaged", (target) => writeFileSync(target.path, Buffer.alloc(4096, "x")), "damaged"],
    ["E4", "is of another run", (target) => writeFileSync(target.path, noteBytes(uid("other"), "requested", "sleep")), "other:requested"],
    ["E5", "says that the run has ended", (target) => writeFileSync(target.path, noteBytes(target.runId, "shutdown", "manager-observed-exit")), "this:running"],
  ];
  for (const [id, what, change, after] of over) {
    const { rec, target, next, claim } = await takeOver(id.toLowerCase(), change);
    check(`${id} a running seat whose note ${what} is taken over, and its child lives`, granted(claim, 2) && live(rec.childPid), { claim, child: state(rec.childPid) });
    check(`${id} its note then reads ${after}`, noted(target) === after, noted(target));
    const stop = await next.call("stop", { mode: "graceful" });
    check(`${id} the new controller's stop ends the child`, stop?.ok === true && (await until(() => !live(rec.childPid), 5_000)), { stop, child: state(rec.childPid) });
  }
  const asked = await takeOver("e6", (target) => writeFileSync(target.path, noteBytes(target.runId, "requested", "sleep")));
  check("E6 a readable note of this run that asks for a stop refuses the takeover", asked.claim?.ok === false && asked.claim.error === "the seat has a recorded stop request", asked.claim);
  check("E6 and the child ends", await until(() => !live(asked.rec.childPid), 5_000), state(asked.rec.childPid));

  const slow = launch("e7", undefined, `process.on('SIGTERM',()=>{});${CHILD}`);
  await until(() => existsSync(`/proc/${slow.childPid}`), 1_000);
  await wait(500);
  const holder = await bystander(slow);
  await holder.call("claim", { gen: 1 });
  await holder.call("stop", { mode: "graceful" });
  await holder.call("release", { gen: 1 });
  const during = await bystander(slow);
  const claim = await during.call("claim", { gen: 2 });
  check("E7 a stop that is under way refuses the takeover", claim?.ok === false && claim.error === "the seat is already stopping", claim);

  const bound = process.env.COTAL_SEAT_UNATTENDED_MS;
  process.env.COTAL_SEAT_UNATTENDED_MS = "1500";
  try {
    const kept = await takeOver("e8", (target) => rmSync(target.path));
    // A controller closes its connection when its claim is refused.
    if (kept.claim?.ok !== true) kept.next.sock?.destroy();
    await wait(3_000);
    check("E8 a seat taken over without a note is not ended as unattended", granted(kept.claim, 2) && live(kept.rec.childPid), { claim: kept.claim, child: state(kept.rec.childPid) });
  } finally {
    if (bound === undefined) delete process.env.COTAL_SEAT_UNATTENDED_MS;
    else process.env.COTAL_SEAT_UNATTENDED_MS = bound;
  }
}

try {
  await assignmentAndFences();
  await holderDeath();
  await v1Compatibility();
  await claimWindow();
  await runNotes();
} finally {
  for (const sock of sockets) sock.destroy();
  for (const proc of remotes) if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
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

console.log(`\nSEAT CONTROLLER GENERATION ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exitCode = fail === 0 ? 0 : 1;
