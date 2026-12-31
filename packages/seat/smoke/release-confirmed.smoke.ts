/**
 * A controller can ask whether its release left the seat held (`packages/seat/smoke/release-confirmed.smoke.ts`).
 *
 * `releaseConfirmed()` sends the release, waits a bounded time for the custodian's answer, then closes, and
 * reports one of three outcomes. Only an answer that says the seat entered the hold reads as held:
 *  - R1 a real custodian launched with a hold lifecycle answers held, with the generation it released;
 *  - R2 a refused release reads not held;
 *  - R3 a custodian that never answers reads no reply, within the bound, and never held;
 *  - R4 an answer in the old shape, with no `held`, reads not held;
 *  - R5 a real custodian launched without a hold lifecycle reads not held;
 *  - G  guard: the existing `release()` still returns at once and sends the release with the held generation.
 * The scripted cells answer from a socket in this suite's scratch; the real ones are synthetic seats. Cleanup
 * signals only the pids the custody records name, after re-reading their start tokens.
 */
import { rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { FrameReader, encodeFrame } from "../src/protocol.js";
import { adoptSeatSync, launchSeat, processStartToken, seatId, type SeatHandle, type SeatRecord } from "../src/index.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEAT RELEASE CONFIRMED COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}

const LINES = [
  "R1 a custodian launched with a hold lifecycle answers held, with the released generation",
  "R2 a refused release reads not held",
  "R3 a custodian that never answers reads no reply within the bound, never held",
  "R4 an answer with no held field reads not held",
  "R5 a custodian launched without a hold lifecycle reads not held",
  "G guard: release() still returns at once and sends the release with the held generation",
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

/** What these cells read of a confirmed release. Reached through a cast so this file compiles before it exists. */
type Outcome = { state?: unknown; gen?: unknown; reason?: unknown };
type Confirming = SeatHandle & { releaseConfirmed?: (timeoutMs?: number) => Promise<Outcome> };
const confirm = async (h: SeatHandle, timeoutMs?: number): Promise<Outcome | string> => {
  const fn = (h as Confirming).releaseConfirmed;
  if (typeof fn !== "function") return "releaseConfirmed is not a function";
  try { return await fn.call(h, timeoutMs); }
  catch (e) { return `threw: ${(e as Error).message}`; }
};
const stateOf = (o: Outcome | string): unknown => (typeof o === "string" ? o : o.state);

type Msg = Record<string, unknown>;
const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const LIFECYCLE = "releaseconfirmedlifecycle0";
const root = makeSeatRoot("cotal-seat-relc-");
const servers: Server[] = [];
const handles: SeatHandle[] = [];
const seats: SeatRecord[] = [];

/** A scripted v2 custodian: hello at generation 4, the claim granted, and the release answered by `release`
 *  (undefined sends no answer). Every frame it reads is recorded. */
async function scripted(name: string, release: (m: Msg) => Msg | undefined): Promise<{ record: SeatRecord; frames: Msg[] }> {
  const path = join(root, `${name}.sock`);
  const frames: Msg[] = [];
  const server = createServer((sock: Socket) => {
    const reader = new FrameReader();
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      for (const raw of reader.push(chunk)) {
        const m = raw as Msg;
        frames.push(m);
        const reply = m.op === "hello" ? { ok: true, op: "hello", name, pid: process.pid, cols: 120, rows: 32, status: "running", gen: 4, protocol: 2 }
          : m.op === "claim" ? { ok: true, op: "claim", gen: m.gen }
          : m.op === "release" ? release(m)
          : { ok: true, op: m.op };
        if (reply && sock.writable) sock.write(encodeFrame({ id: m.id, ...reply }));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const record: SeatRecord = { version: 1, id: seatId(), name, socket: path, token: `token-${name}`, custodianPid: process.pid, childPid: process.pid, space: SPACE, managerInstanceId: MANAGER };
  return { record, frames };
}

async function adopted(record: SeatRecord): Promise<SeatHandle> {
  const h = adoptSeatSync(record);
  handles.push(h);
  await h.custody();
  return h;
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

async function scriptedCells(): Promise<void> {
  const refused = await scripted("refused", () => ({ ok: false, error: "superseded" }));
  const r2 = await confirm(await adopted(refused.record));
  grade(LINES[1], stateOf(r2) === "not-held", { outcome: r2 });

  const silent = await scripted("silent", () => undefined);
  const started = Date.now();
  const r3 = await confirm(await adopted(silent.record), 1_000);
  const tookMs = Date.now() - started;
  grade(LINES[2], stateOf(r3) === "no-reply" && tookMs < 3_000, { outcome: r3, tookMs });

  const old = await scripted("old-shape", (m) => ({ ok: true, op: "release", gen: m.gen }));
  const r4 = await confirm(await adopted(old.record));
  grade(LINES[3], stateOf(r4) === "not-held", { outcome: r4 });

  const plain = await scripted("plain", (m) => ({ ok: true, op: "release", gen: m.gen }));
  const h = await adopted(plain.record);
  const before = Date.now();
  h.release();
  const returnedMs = Date.now() - before;
  const sent = await until(() => plain.frames.some((f) => f.op === "release" && f.gen === 5), 2_000);
  grade(LINES[5], returnedMs < 50 && sent, { returnedMs, sent });
}

async function realCells(): Promise<void> {
  const held = launch("held", true);
  const r1 = await confirm(await adopted(held));
  grade(LINES[0], stateOf(r1) === "held" && typeof r1 !== "string" && r1.gen === 1, { outcome: r1 });

  const unheld = launch("unheld", false);
  const r5 = await confirm(await adopted(unheld));
  grade(LINES[4], stateOf(r5) === "not-held", { outcome: r5 });
}

let fatal = false;
try {
  await scriptedCells();
  await realCells();
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? error.name : "error"}`);
} finally {
  for (const h of handles) {
    try { h.close(); } catch { /* closed */ }
  }
  for (const server of servers) server.close();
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
console.log(`seat release confirmed: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
