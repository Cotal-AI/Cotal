/**
 * A person can end a held seat without claiming it (`packages/seat/smoke/stop-held.smoke.ts`).
 *
 * A held seat waits for the next claim with no time bound, so a person needs a way to end it. A socket that
 * authenticates with the seat's token and assignment sends `stop-held`; the custodian accepts it only while
 * the seat is held, stops the child gracefully, and settles. It is not a claim, so the hold's rule that only
 * the next claim takes the seat stands. Synthetic seats only.
 *
 * Lines:
 *  - S1 while held, an authenticated `stop-held` is accepted and the child stops;
 *  - S2 after it, the custodian has exited and hold.json remains as an ended record of the seat's lifecycle, no longer held;
 *  - S3 guard: `stop-held` on a seat that is held by a live controller (not released) is refused and the child runs;
 *  - S4 guard: `stop-held` with a wrong token never authenticates, and the held child runs;
 *  - S5 guard: `stop-held` on a seat launched without a hold lifecycle, after its release, is refused;
 *  - S6 the ended seat reads as stopped on request, also when its exit record is missing.
 * A line after a failed one it depends on is NOT REACHED, which fails the suite.
 *
 * Cleanup signals only the pids the custody records name, after re-reading their start tokens.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { readHoldDisplay } from "../src/hold.js";
import { FrameReader, encodeFrame } from "../src/protocol.js";
import { launchSeat, processStartToken, readRecordedSeatExit, recordPath, type SeatRecord } from "../src/index.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEAT STOP HELD COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}

const LINES = [
  "S1 while held, an authenticated stop-held is accepted and the child stops",
  "S2 after it, the custodian has exited and hold.json remains as an ended record of the seat's lifecycle, no longer held",
  "S3 guard: stop-held on a seat held by a live controller is refused and the child runs",
  "S4 guard: stop-held with a wrong token never authenticates, and the held child runs",
  "S5 guard: stop-held on a released seat launched without a hold lifecycle is refused",
  "S6 the ended seat reads as stopped on request, also when its exit record is missing",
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
  async call(op: string, fields: Msg = {}, ms = 2_000): Promise<Msg | undefined> {
    const id = this.nextId++;
    if (this.sock.writable) this.sock.write(encodeFrame({ id, op, ...fields }));
    await until(() => this.closed || this.messages.some((m) => m.id === id), ms);
    return this.messages.find((m) => m.id === id);
  }
}

const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const LIFECYCLE = "stopheldlifecycleuidundert0";
const root = makeSeatRoot("cotal-seat-stoph-");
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

const CHILD = "setInterval(()=>process.stdout.write('tick\\n'),100)";
function launch(name: string, holdEligible: boolean): SeatRecord {
  const rec = launchSeat({
    root,
    name,
    spec: { command: process.execPath, args: ["-e", CHILD], env: { PATH: process.env.PATH ?? "" } },
    cwd: process.cwd(),
    space: SPACE,
    managerInstanceId: MANAGER,
    ...(holdEligible ? { holdLifecycleUid: LIFECYCLE } : {}),
  });
  seats.push(rec);
  return rec;
}
const hello = (wire: Wire, rec: SeatRecord, token = rec.token): Promise<Msg | undefined> =>
  wire.call("hello", { token, seat: rec.id, space: SPACE, managerInstanceId: MANAGER });
const alive = (pid: number, start: string | undefined): boolean => start !== undefined && processStartToken(pid) === start;
const holdPath = (rec: SeatRecord): string => join(dirname(recordPath(root, rec.id)), "hold.json");

/** Launch, claim and release, so the seat is held (or, without a hold lifecycle, on its clock). */
async function released(name: string, holdEligible: boolean): Promise<SeatRecord> {
  const rec = launch(name, holdEligible);
  const holder = await dial(rec.socket);
  await hello(holder, rec);
  await holder.call("claim", { gen: 1 });
  await holder.call("release", { gen: 1 });
  holder.sock.destroy();
  await wait(200);
  return rec;
}

async function heldStop(): Promise<void> {
  const rec = await released("held", true);
  const person = await dial(rec.socket);
  await hello(person, rec);
  const reply = await person.call("stop-held");
  const stopped = await until(() => !alive(rec.childPid, rec.childStart), 6_000);
  grade(LINES[0], reply?.ok === true && stopped, { accepted: reply?.ok === true, error: reply?.error ?? null, stopped });
  if (graded.get(LINES[0]) !== true) return;
  const exited = await until(() => !alive(rec.custodianPid, rec.custodianStart), 6_000);
  // The record stays, rewritten as ended, so a reader sees the authority still awaits the Manager's next start.
  const display = readHoldDisplay(recordPath(root, rec.id));
  let raw: Record<string, unknown> | undefined;
  try { raw = JSON.parse(readFileSync(holdPath(rec), "utf8")) as Record<string, unknown>; } catch { raw = undefined; }
  grade(LINES[1], display?.ended === true && display.lifecycleUid === LIFECYCLE && raw !== undefined && raw.held !== true && exited,
    { display: display ?? null, rawHeld: raw?.held ?? null, custodianExited: exited });
  const recorded = readRecordedSeatExit(root, rec.id)?.requested === true;
  rmSync(join(dirname(recordPath(root, rec.id)), "exit.json"));
  const missing = readRecordedSeatExit(root, rec.id)?.requested === true;
  grade(LINES[5], recorded && missing, { recorded, missing });
}

async function guards(): Promise<void> {
  const rec = launch("claimed", true);
  const holder = await dial(rec.socket);
  await hello(holder, rec);
  await holder.call("claim", { gen: 1 });
  const other = await dial(rec.socket);
  await hello(other, rec);
  const refused = await other.call("stop-held");
  await wait(300);
  grade(LINES[2], refused?.ok !== true && alive(rec.childPid, rec.childStart), { refused: refused?.ok !== true, error: refused?.error ?? null, alive: alive(rec.childPid, rec.childStart) });

  const held = await released("held-bad-token", true);
  const stranger = await dial(held.socket);
  const greeted = await hello(stranger, held, "0".repeat(64));
  const tried = await stranger.call("stop-held");
  await wait(300);
  grade(LINES[3], greeted?.ok !== true && tried?.ok !== true && alive(held.childPid, held.childStart) && existsSync(holdPath(held)),
    { greeted: greeted?.ok === true, tried: tried?.ok === true, alive: alive(held.childPid, held.childStart) });

  const plain = await released("not-eligible", false);
  const person = await dial(plain.socket);
  await hello(person, plain);
  const answer = await person.call("stop-held");
  grade(LINES[4], answer?.ok !== true, { accepted: answer?.ok === true, error: answer?.error ?? null });
}

let fatal = false;
try {
  await heldStop();
  await guards();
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
console.log(`seat stop held: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
