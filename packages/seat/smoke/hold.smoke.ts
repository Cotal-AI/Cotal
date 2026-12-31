/**
 * A custodian holds a released seat with no time bound (`packages/seat/smoke/hold.smoke.ts`).
 *
 * A seat launched with an assignment and a hold lifecycle, then released by its current holder at the
 * current generation, is held: `hold.json` (0600) sits beside the custody record, and the unattended
 * clock does not run. Only a claim at the next generation ends the hold. Synthetic seats only: the child
 * is a node process that appends what it reads to a file.
 *
 * Lines:
 *  - H1 the holder's release writes hold.json, 0600, naming the instance, lifecycle and generation;
 *  - H2 that released seat is still alive once the unattended window has passed;
 *  - H3 while held, a hello that never claims neither arms the clock nor ends the hold;
 *  - H4 while held, a claim at the next generation is granted and removes hold.json;
 *  - H5 guard: a release from a socket that does not hold the seat is refused and writes no hold.json;
 *  - H6 guard: a holder that goes away without a release leaves the clock running, and the child stops;
 *  - H7 guard: a release of a seat launched without a hold lifecycle arms the clock as before.
 * A line after a failed one it depends on is NOT REACHED, which fails the suite.
 *
 * The window is set short through `COTAL_SEAT_UNATTENDED_MS`, which the launcher reads for each seat.
 * Processes: each seat's custodian and child pids come from its custody record with their start tokens;
 * cleanup signals only those, after re-reading the token, never pid 0, a negative pid or a group.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { FrameReader, encodeFrame } from "../src/protocol.js";
import { launchSeat, processStartToken, recordPath, type SeatRecord } from "../src/index.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEAT HOLD NOT RUN on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(1);
}

const UNATTENDED_MS = 2_000;
process.env.COTAL_SEAT_UNATTENDED_MS = String(UNATTENDED_MS);
/** Past the window, the custodian's 3 s escalation from SIGTERM to SIGKILL, and a margin. */
const PAST_WINDOW_MS = UNATTENDED_MS + 3_000 + 1_500;

const LINES = [
  "H1 the holder's release writes hold.json, 0600, naming the instance, lifecycle and generation",
  "H2 that released seat is still alive once the unattended window has passed",
  "H3 while held, a hello that never claims neither arms the clock nor ends the hold",
  "H4 while held, a claim at the next generation is granted and removes hold.json",
  "H5 guard: a release from a socket that does not hold the seat is refused and writes no hold.json",
  "H6 guard: a holder that goes away without a release leaves the clock running, and the child stops",
  "H7 guard: a release of a seat launched without a hold lifecycle arms the clock as before",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, unknown>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await wait(25);
  return predicate();
};

type Msg = Record<string, unknown>;
class Wire {
  readonly messages: Msg[] = [];
  closed = false;
  private nextId = 1;
  constructor(readonly sock: Socket) {}
  send(op: string, fields: Msg = {}): number {
    const id = this.nextId++;
    if (this.sock.writable) this.sock.write(encodeFrame({ id, op, ...fields }));
    return id;
  }
  async call(op: string, fields: Msg = {}, ms = 2_000): Promise<Msg | undefined> {
    const id = this.send(op, fields);
    await until(() => this.closed || this.messages.some((m) => m.id === id), ms);
    return this.messages.find((m) => m.id === id);
  }
}

const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const LIFECYCLE = "holdlifecycleuidundertest0";
const root = makeSeatRoot("cotal-seat-hold-");
const sockets: Socket[] = [];
const seats: SeatRecord[] = [];

async function dial(path: string): Promise<Wire> {
  const sock = await new Promise<Socket>((resolve, reject) => {
    const s = connect(path);
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
  sockets.push(sock);
  const wire = new Wire(sock);
  const reader = new FrameReader();
  sock.on("data", (chunk) => { for (const m of reader.push(chunk)) wire.messages.push(m as Msg); });
  sock.on("close", () => { wire.closed = true; });
  sock.on("error", () => { wire.closed = true; });
  return wire;
}

const CHILD = "const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.on('data',(d)=>fs.appendFileSync(process.env.SINK,d));setInterval(()=>process.stdout.write('tick\\n'),100)";

/** The hold lifecycle is spread in, so the call also compiles against a launcher that does not know it. */
function launch(name: string, holdEligible: boolean): SeatRecord {
  const hold = holdEligible ? { holdLifecycleUid: LIFECYCLE } : {};
  const rec = launchSeat({
    root,
    name,
    spec: { command: process.execPath, args: ["-e", CHILD], env: { PATH: process.env.PATH ?? "", SINK: join(root, `${name}.sink`) } },
    cwd: process.cwd(),
    space: SPACE,
    managerInstanceId: MANAGER,
    ...hold,
  });
  seats.push(rec);
  return rec;
}

const hello = (wire: Wire, rec: SeatRecord): Promise<Msg | undefined> =>
  wire.call("hello", { token: rec.token, seat: rec.id, space: SPACE, managerInstanceId: MANAGER });
const alive = (rec: SeatRecord): boolean => rec.childStart !== undefined && processStartToken(rec.childPid) === rec.childStart;
const holdPath = (rec: SeatRecord): string => join(dirname(recordPath(root, rec.id)), "hold.json");
function readHold(rec: SeatRecord): { mode: number; body: Msg } | undefined {
  const path = holdPath(rec);
  if (!existsSync(path)) return undefined;
  try { return { mode: statSync(path).mode & 0o777, body: JSON.parse(readFileSync(path, "utf8")) as Msg }; }
  catch { return { mode: statSync(path).mode & 0o777, body: {} }; }
}

async function heldSeat(): Promise<void> {
  const rec = launch("held", true);
  const holder = await dial(rec.socket);
  await hello(holder, rec);
  const claim = await holder.call("claim", { gen: 1 });
  const released = await holder.call("release", { gen: 1 });
  const releasedAt = Date.now();
  await wait(200);
  const hold = readHold(rec);
  grade(LINES[0], claim?.ok === true && released?.ok === true && hold?.mode === 0o600 && hold.body.held === true &&
    hold.body.instanceId === MANAGER && hold.body.lifecycleUid === LIFECYCLE && hold.body.gen === 1,
  { claimed: claim?.ok === true, released: released?.ok === true, hold: hold !== undefined, mode: hold ? hold.mode.toString(8) : null });

  await wait(Math.max(0, PAST_WINDOW_MS - (Date.now() - releasedAt)));
  grade(LINES[1], alive(rec), { alive: alive(rec), windowMs: UNATTENDED_MS });
  if (graded.get(LINES[1]) !== true) return;

  const before = readFileSync(holdPath(rec), "utf8");
  const stray = await dial(rec.socket);
  const strayHello = await hello(stray, rec);
  const cut = await until(() => stray.closed, 7_000);
  await wait(PAST_WINDOW_MS);
  const unchanged = existsSync(holdPath(rec)) && readFileSync(holdPath(rec), "utf8") === before;
  grade(LINES[2], strayHello?.ok === true && cut && alive(rec) && unchanged, { hello: strayHello?.ok === true, cut, alive: alive(rec), unchanged });
  if (graded.get(LINES[2]) !== true) return;

  const next = await dial(rec.socket);
  await hello(next, rec);
  const taken = await next.call("claim", { gen: 2 });
  await wait(200);
  grade(LINES[3], taken?.ok === true && taken.gen === 2 && !existsSync(holdPath(rec)) && alive(rec),
    { granted: taken?.ok === true, holdLeft: existsSync(holdPath(rec)), alive: alive(rec) });
}

async function nonHolderRelease(): Promise<void> {
  const rec = launch("non-holder", true);
  const holder = await dial(rec.socket);
  await hello(holder, rec);
  await holder.call("claim", { gen: 1 });
  const other = await dial(rec.socket);
  await hello(other, rec);
  const refusedReply = await other.call("release", { gen: 1 });
  await wait(200);
  grade(LINES[4], refusedReply?.ok === false && refusedReply.error === "superseded" && readHold(rec) === undefined,
    { refused: refusedReply?.ok === false, error: refusedReply?.error ?? null, hold: readHold(rec) !== undefined });

  holder.sock.destroy();
  const goneAt = Date.now();
  const stopped = await until(() => !alive(rec), PAST_WINDOW_MS + 2_000);
  grade(LINES[5], stopped && readHold(rec) === undefined, { stopped, afterMs: Date.now() - goneAt, hold: readHold(rec) !== undefined });
}

async function notEligible(): Promise<void> {
  const rec = launch("not-eligible", false);
  const holder = await dial(rec.socket);
  await hello(holder, rec);
  await holder.call("claim", { gen: 1 });
  const released = await holder.call("release", { gen: 1 });
  const stopped = await until(() => !alive(rec), PAST_WINDOW_MS + 2_000);
  grade(LINES[6], released?.ok === true && stopped && readHold(rec) === undefined, { released: released?.ok === true, stopped, hold: readHold(rec) !== undefined });
}

let fatal = false;
try {
  await heldSeat();
  await nonHolderRelease();
  await notEligible();
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? error.name : "error"}`);
} finally {
  for (const sock of sockets) sock.destroy();
  for (const rec of seats) {
    for (const [pid, start] of [[rec.childPid, rec.childStart], [rec.custodianPid, rec.custodianStart]] as const) {
      if (start === undefined || !(Number.isSafeInteger(pid) && pid > 1) || processStartToken(pid) !== start) continue;
      try { process.kill(pid, "SIGKILL"); } catch { /* gone between the read and the signal */ }
    }
  }
  rmSync(root, { recursive: true, force: true });
}

let passed = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const ok = graded.get(line);
  if (ok === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (ok) passed++;
  else failed++;
}
console.log(`seat hold: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
