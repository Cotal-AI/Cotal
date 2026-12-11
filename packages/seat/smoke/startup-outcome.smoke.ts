/**
 * A custodian reports how its startup watch ended: in the hello reply, as a `startup` event when the
 * gate settles, and through `startupOutcome()` on the client and the handle. A successor that adopts
 * and claims the seat reads the outcome the gate settled, not a fresh wait. A protocol 2 custodian
 * that sends no outcome is reported as `pending`, never `confirmed`. Synthetic children only.
 */
import { readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { FrameReader, encodeFrame } from "../src/protocol.js";
import { adoptSeatSync, launchSeat, seatId, type SeatHandle, type SeatRecord } from "../src/index.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEAT STARTUP OUTCOME COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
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
const until = async (predicate: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await wait(50);
  return predicate();
};

type Outcomes = SeatHandle & { startupOutcome(): string };
const outcomeOf = (h: SeatHandle): string | undefined => {
  try {
    return (h as Outcomes).startupOutcome?.();
  } catch (e) {
    return `threw: ${(e as Error).message}`;
  }
};

const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const PROMPT = "Enter to confirm";
const NOTICE = "messages from server:cotal inject directly in this session";
const root = makeSeatRoot("cotal-seat-out-");
const handles: SeatHandle[] = [];
const seats: SeatRecord[] = [];
const servers: Server[] = [];

/** Prints the prompt; after the Enter, prints the notice unless told to stay silent. */
const CHILD = `
const fs = require("node:fs");
const mode = process.argv[1];
process.stdin.setRawMode(true);
process.stdin.resume();
setTimeout(() => process.stdout.write("\\r\\n${PROMPT}\\r\\n"), 100);
process.stdin.on("data", (d) => {
  fs.appendFileSync(process.env.SINK, d);
  if (d.includes(13) && mode === "notice") setTimeout(() => process.stdout.write("\\r\\n${NOTICE}\\r\\n"), 100);
});
setInterval(() => {}, 1000);
`;

function launch(name: string, mode: "notice" | "silent" | "plain", withNotice: boolean): SeatRecord {
  const rec = launchSeat({
    root,
    name,
    spec: {
      command: process.execPath,
      args: ["-e", CHILD, mode],
      env: { PATH: process.env.PATH ?? "", SINK: join(root, `${name}.sink`) },
      confirm: PROMPT,
      ...(withNotice ? { confirmNotice: NOTICE } : {}),
    } as Parameters<typeof launchSeat>[0]["spec"],
    cwd: process.cwd(),
    space: SPACE,
    managerInstanceId: MANAGER,
  });
  seats.push(rec);
  return rec;
}

async function plainPrompt(): Promise<void> {
  const rec = launch("plain", "plain", false);
  const h = adoptSeatSync(rec);
  handles.push(h);
  const settled = await until(() => outcomeOf(h) === "confirmed", 5_000);
  check("S1 a bare prompt answered by the custodian reaches the handle as confirmed", settled, outcomeOf(h));
}

async function noticeArrives(): Promise<SeatRecord> {
  const rec = launch("notice", "notice", true);
  const h = adoptSeatSync(rec);
  handles.push(h);
  await h.custody().catch(() => undefined);
  check("S2 right after adoption, before the notice, the handle reports pending", outcomeOf(h) === "pending", outcomeOf(h));
  const settled = await until(() => outcomeOf(h) === "confirmed", 8_000);
  check("S3 the notice declared at launch reaches the custodian's gate: prompt plus notice reads confirmed", settled, outcomeOf(h));
  let log = "";
  try {
    log = readFileSync(join(root, rec.id, "custodian.log"), "utf8");
  } catch {
    /* no log written */
  }
  check("S4 the custodian log does not carry the token", !log.includes(rec.token));
  h.release();
  return rec;
}

async function noticeMissing(): Promise<void> {
  const rec = launch("silent", "silent", true);
  const h = adoptSeatSync(rec);
  handles.push(h);
  const settled = await until(() => outcomeOf(h) === "failed", 20_000);
  check("S5 a prompt answered with no notice after it reads failed once the notice's bound passes", settled, outcomeOf(h));
}

async function successorReadsSettled(rec: SeatRecord): Promise<void> {
  const sink = join(root, "notice.sink");
  const enters = (): number => (readFileSync(sink, "utf8").match(/\r/g) ?? []).length;
  const before = enters();
  const h = adoptSeatSync(rec);
  handles.push(h);
  let gen: number | undefined;
  try {
    gen = (await h.custody()).gen;
  } catch {
    /* reported below */
  }
  check("S6 a successor adopts and claims generation 2 of the same custodian", gen === 2, gen);
  check("S7 the successor's handle reads the settled outcome at once: confirmed, with no new wait", outcomeOf(h) === "confirmed", outcomeOf(h));
  await wait(500);
  check("S8 the successor's adoption sends the child no further Enter", enters() === before, { before, after: enters() });
}

/** A protocol 2 custodian of the release before this change: a hello with gen and no outcome. */
async function olderCustodian(): Promise<void> {
  const id = seatId();
  const path = join(root, "older.sock");
  const pushes: Socket[] = [];
  const server = createServer((sock) => {
    pushes.push(sock);
    const reader = new FrameReader();
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      for (const raw of reader.push(chunk)) {
        const m = raw as Record<string, unknown>;
        const reply = m.op === "hello"
          ? { ok: true, op: "hello", name: "older", pid: process.pid, cols: 120, rows: 32, status: "running", gen: 0, protocol: 2 }
          : m.op === "claim" ? { ok: true, op: "claim", gen: m.gen } : { ok: true, op: m.op };
        sock.write(encodeFrame({ id: m.id, ...reply }));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const record: SeatRecord = { version: 1, id, name: "older", socket: path, token: "older-token", custodianPid: process.pid, childPid: process.pid, space: SPACE, managerInstanceId: MANAGER };
  const h = adoptSeatSync(record);
  handles.push(h);
  await h.custody().catch(() => undefined);
  check("O1 a protocol 2 custodian that sends no outcome is reported as pending", outcomeOf(h) === "pending", outcomeOf(h));
  for (const sock of pushes) sock.write(encodeFrame({ event: "output", sub: 1, data: Buffer.from(PROMPT).toString("base64") }));
  await wait(300);
  check("O2 output that looks like the prompt never makes the client report confirmed", outcomeOf(h) === "pending", outcomeOf(h));
}

try {
  await plainPrompt();
  const rec = await noticeArrives();
  await noticeMissing();
  await successorReadsSettled(rec);
  await olderCustodian();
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

console.log(`\nSEAT STARTUP OUTCOME ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
