/**
 * The custody census names a held seat, and one held seat can be ended by its id
 * (`packages/seat/smoke/held-census.smoke.ts`).
 *
 * `drainSeats` lists a live child whose custodian holds it for the next claim as `held`, with the instance,
 * lifecycle and release time from hold.json, and `--drain` skips it. `stopHeldSeat(root, id)` reads the seat's
 * own record, says hello without claiming, sends stop-held, and waits a bounded time for the child to be gone.
 * It answers one closed refusal for an id that is unknown or not held. Synthetic seats only.
 *
 * Lines:
 *  - C1 the census lists a released held seat as held, with its instance, lifecycle and release time;
 *  - C2 a drain keeps the held seat running and lists it as held;
 *  - C3 stopHeldSeat ends the held seat: it answers ended, and the child is gone;
 *  - C4 guard: stopHeldSeat on a seat a live controller holds answers the closed refusal, and the child runs;
 *  - C5 guard: stopHeldSeat on an id with no record answers the same closed refusal;
 *  - C6 an accepted stop whose child is still running reads unconfirmed, with a reason that names no pid;
 *  - C7 an ended held seat is listed as ended, its authority awaiting retirement by the next start of its Manager.
 * Cleanup signals only the pids the custody records name, after re-reading their start tokens.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { FrameReader, encodeFrame } from "../src/protocol.js";
import * as seat from "../src/index.js";
import { launchSeat, processStartToken, seatId, type SeatRecord } from "../src/index.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEAT HELD CENSUS COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}

const LINES = [
  "C1 the census lists a released held seat as held, with its instance, lifecycle and release time",
  "C2 a drain keeps the held seat running and lists it as held",
  "C3 stopHeldSeat ends the held seat: it answers ended, and the child is gone",
  "C4 guard: stopHeldSeat on a seat a live controller holds answers the closed refusal, and the child runs",
  "C5 guard: stopHeldSeat on an id with no record answers the same closed refusal",
  "C6 an accepted stop whose child is still running reads unconfirmed, with a reason that names no pid",
  "C7 an ended held seat is listed as ended, its authority awaiting retirement by the next start of its Manager",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, unknown>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Reached through the namespace so this file compiles before stopHeldSeat exists. */
type StopHeld = (root: string, id: string) => Promise<{ state?: unknown }>;
const stopHeldSeat = (seat as unknown as { stopHeldSeat?: StopHeld }).stopHeldSeat;
type Row = { id: string; state: string; instanceId?: unknown; lifecycleUid?: unknown; releasedAt?: unknown };

const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const LIFECYCLE = "heldcensuslifecycleuidunde0";
const root = makeSeatRoot("cotal-seat-hcen-");
const sockets: Socket[] = [];
const seats: SeatRecord[] = [];

type Msg = Record<string, unknown>;
async function call(sock: Socket, got: Msg[], id: number, op: string, fields: Msg = {}): Promise<Msg | undefined> {
  sock.write(encodeFrame({ id, op, ...fields }));
  for (let i = 0; i < 80 && !got.some((m) => m.id === id); i++) await wait(25);
  return got.find((m) => m.id === id);
}
async function dial(rec: SeatRecord): Promise<{ sock: Socket; got: Msg[] }> {
  const sock = await new Promise<Socket>((resolve, reject) => {
    const s = connect(rec.socket);
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
  sockets.push(sock);
  const got: Msg[] = [];
  const reader = new FrameReader();
  sock.on("data", (c) => got.push(...(reader.push(c) as Msg[])));
  sock.on("error", () => {});
  return { sock, got };
}

const CHILD = "setInterval(()=>process.stdout.write('tick\\n'),100)";
async function heldSeat(name: string, release: boolean): Promise<SeatRecord> {
  const rec = launchSeat({
    root, name, spec: { command: process.execPath, args: ["-e", CHILD], env: { PATH: process.env.PATH ?? "" } },
    cwd: process.cwd(), space: SPACE, managerInstanceId: MANAGER, holdLifecycleUid: LIFECYCLE,
  });
  seats.push(rec);
  const { sock, got } = await dial(rec);
  await call(sock, got, 1, "hello", { token: rec.token, seat: rec.id, space: SPACE, managerInstanceId: MANAGER });
  await call(sock, got, 2, "claim", { gen: 1 });
  if (release) {
    await call(sock, got, 3, "release", { gen: 1 });
    sock.destroy();
    await wait(200);
  }
  return rec;
}
const alive = (rec: SeatRecord): boolean => rec.childStart !== undefined && processStartToken(rec.childPid) === rec.childStart;
const rowOf = (rows: Row[], id: string): Row | undefined => rows.find((r) => r.id === id);

async function cells(): Promise<void> {
  const held = await heldSeat("held", true);
  const census = (await seat.drainSeats(root)) as unknown as Row[];
  const row = rowOf(census, held.id);
  grade(LINES[0], row?.state === "held" && row.instanceId === MANAGER && row.lifecycleUid === LIFECYCLE && typeof row.releasedAt === "string",
    { state: row?.state ?? null, instance: row?.instanceId === MANAGER, lifecycle: row?.lifecycleUid === LIFECYCLE, releasedAt: typeof row?.releasedAt });

  const drained = (await seat.drainSeats(root, { drain: true })) as unknown as Row[];
  grade(LINES[1], rowOf(drained, held.id)?.state === "held" && alive(held), { state: rowOf(drained, held.id)?.state ?? null, alive: alive(held) });

  if (typeof stopHeldSeat !== "function") {
    grade(LINES[2], false, { stopHeldSeat: "not a function" });
    grade(LINES[3], false, { stopHeldSeat: "not a function" });
    grade(LINES[4], false, { stopHeldSeat: "not a function" });
    grade(LINES[5], false, { stopHeldSeat: "not a function" });
    grade(LINES[6], false, { stopHeldSeat: "not a function" });
    return;
  }
  const ended = await stopHeldSeat(root, held.id);
  grade(LINES[2], ended.state === "ended" && !alive(held), { outcome: ended.state ?? null, alive: alive(held) });
  // The ended seat's custody record stays until the next start of its Manager reaps it, and the census
  // names it as ended, awaiting that retirement, with the Manager's instance.
  for (let i = 0; i < 40 && !rowOf((await seat.drainSeats(root)) as unknown as Row[], held.id)?.state?.startsWith("ended"); i++) await wait(100);
  const endedRow = rowOf((await seat.drainSeats(root)) as unknown as Row[], held.id) as (Row & { detail?: unknown }) | undefined;
  grade(LINES[6], endedRow?.state === "ended" && endedRow.instanceId === MANAGER
    && endedRow.detail === `ended; its authority awaits retirement by the next start of Manager ${MANAGER}`, { state: endedRow?.state ?? null, detail: String(endedRow?.detail ?? "") });

  const claimed = await heldSeat("claimed", false);
  const refused = await stopHeldSeat(root, claimed.id);
  await wait(200);
  grade(LINES[3], refused.state === "not-held" && alive(claimed), { outcome: refused.state ?? null, alive: alive(claimed) });

  const unknown = await stopHeldSeat(root, seatId());
  grade(LINES[4], unknown.state === "not-held", { outcome: unknown.state ?? null });

  // A custodian that accepts stop-held while its child keeps running: a scripted socket, and a record whose
  // child is this suite's own process, so the child is still there when the wait ends. Nothing is signalled.
  const id = seatId(), dir = join(root, id), sockPath = join(dir, "seat.sock");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const server = createServer((sock) => {
    const reader = new FrameReader();
    sock.on("error", () => {});
    sock.on("data", (chunk) => { for (const m of reader.push(chunk) as Msg[]) sock.write(encodeFrame({ id: m.id, ok: true, op: m.op })); });
  });
  await new Promise<void>((r) => server.listen(sockPath, r));
  writeFileSync(join(dir, "record.json"), `${JSON.stringify({ version: 1, id, name: "lingering", socket: sockPath, token: "t".repeat(64),
    custodianPid: process.pid, childPid: process.pid, custodianStart: processStartToken(process.pid), childStart: processStartToken(process.pid),
    space: SPACE, managerInstanceId: MANAGER })}\n`, { mode: 0o600 });
  try {
    const lingering = await stopHeldSeat(root, id) as { state?: unknown; reason?: unknown };
    const reason = String(lingering.reason ?? "");
    grade(LINES[5], lingering.state === "unconfirmed" && reason === "its process was still running after the stop was accepted" && !reason.includes(String(process.pid)),
      { outcome: lingering.state ?? null, reason });
  } finally {
    server.close();
  }
}

let fatal = false;
try {
  await cells();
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
console.log(`seat held census: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
