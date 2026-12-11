/**
 * A handover releases a seat under the generation its holder claimed, and only with the custodian's
 * acknowledgement. Part H runs against real custodians with synthetic children; part L against a
 * scripted custodian whose reply to the release is lost.
 */
import { readFileSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { FrameReader, encodeFrame } from "../src/protocol.js";
import * as seat from "../src/index.js";
import { launchSeat, seatId, type SeatHandle, type SeatRecord } from "../src/index.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEAT HANDOVER COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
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
  while (!predicate() && Date.now() < deadline) await wait(25);
  return predicate();
};
const settle = async <T>(p: Promise<T> | undefined, ms = 3_000): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
  try {
    if (!p) throw new Error("not available");
    return { ok: true, value: await Promise.race([p, wait(ms).then(() => { throw new Error("timed out"); })]) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
};

type Held = { handle: SeatHandle; handOver(): Promise<number> };
// Reached by name so this suite compiles before the export exists, and fails its cells instead.
const adoptHeld = (seat as unknown as { adoptSeatHeld?: (record: SeatRecord) => Held }).adoptSeatHeld;
const hold = (record: SeatRecord): Held | undefined => {
  try {
    return adoptHeld?.(record);
  } catch {
    return undefined;
  }
};

type Msg = Record<string, unknown>;
const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const root = makeSeatRoot("cotal-seat-hand-");
const seats: SeatRecord[] = [];
const servers: Server[] = [];
const held: Held[] = [];
const CHILD = "const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.on('data',(d)=>fs.appendFileSync(process.env.SINK,d));setInterval(()=>{},1000)";
const sink = (name: string): string => {
  try {
    return readFileSync(join(root, `${name}.sink`), "utf8");
  } catch {
    return "";
  }
};

function launch(name: string): SeatRecord {
  const rec = launchSeat({ root, name, spec: { command: process.execPath, args: ["-e", CHILD], env: { PATH: process.env.PATH ?? "", SINK: join(root, `${name}.sink`) } }, cwd: process.cwd(), space: SPACE, managerInstanceId: MANAGER });
  seats.push(rec);
  return rec;
}

/** A raw v2 connection that says hello and sends `frames` in order, collecting every reply. */
async function raw(rec: SeatRecord, frames: Msg[]): Promise<Msg[]> {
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
  frames.forEach((f, i) => sock.write(encodeFrame({ id: i + 2, ...f })));
  await until(() => got.filter((m) => typeof m.id === "number").length >= frames.length + 1 || sock.destroyed, 2_000);
  sock.destroy();
  return got;
}

async function handoverOnRealSeat(): Promise<void> {
  const rec = launch("hand");
  const h = hold(rec);
  if (h) held.push(h);
  const wrote = await settle(h?.handle.write("BEFORE"));
  check("H1 a held seat comes back with a working handle and no release on it", wrote.ok && h !== undefined && typeof h.handle.release !== "function" && (await until(() => sink("hand").includes("BEFORE"), 2_000)), { wrote, release: typeof h?.handle.release });
  const gen = await settle(h?.handOver());
  check("H2 handOver resolves with the generation the holder claimed, after the custodian's reply", gen.ok && gen.value === 1, gen);
  const late = await settle(h?.handle.write("AFTER-HANDOVER"));
  await wait(300);
  check("H3 every later call on the handed-over handle rejects as superseded, and nothing reaches the child", !late.ok && /^superseded/.test(late.error) && !sink("hand").includes("AFTER-HANDOVER"), late);
  const again = await settle(h?.handOver());
  check("H4 a second handOver of the same handle is refused; it cannot make the release fresh", !again.ok, again);
  const next = await raw(rec, [{ op: "claim", gen: 2 }]);
  const claim = next.find((m) => m.id === 2);
  check("H5 after the acknowledged release, a successor's claim of generation 2 is granted", claim?.ok === true && claim.gen === 2, claim);
  const replay = await raw(rec, [{ op: "release", gen: 1 }]);
  check("H6 a release replayed for the old generation by another connection is refused", replay.find((m) => m.id === 2)?.ok === false, replay.find((m) => m.id === 2));
}

async function wrongGeneration(): Promise<void> {
  const rec = launch("wronggen");
  const got = await raw(rec, [{ op: "claim", gen: 1 }, { op: "release", gen: 2 }]);
  check("H7 a release naming a generation the caller does not hold is refused", got.find((m) => m.id === 3)?.ok === false, got.find((m) => m.id === 3));
  const probe = await raw(rec, []);
  const greeting = probe.find((m) => m.id === 1);
  check("H8 after that refused release the custodian reports generation 1 as not released", greeting?.ok === true && greeting.gen === 1 && greeting.released === false, greeting);
}

/** A scripted custodian: answers hello and claim, swallows the release, and ends the socket. */
async function lostReply(name: string, releasedAfter: boolean | "silent" | "reclaimed" | "omitted" | "refused"): Promise<{ record: SeatRecord; hellos: () => number }> {
  const id = seatId();
  const path = join(root, `${name}.sock`);
  let hellos = 0;
  const server = createServer((sock) => {
    const reader = new FrameReader();
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      for (const m of reader.push(chunk) as Msg[]) {
        if (m.op === "hello") {
          hellos++;
          if (hellos > 1 && releasedAfter === "silent") { sock.destroy(); return; }
          // "refused": the follow-up hello is refused with text that happens to contain the words the
          // client used to match on, so a classification by prose would read it as an answer.
          if (hellos > 1 && releasedAfter === "refused") { sock.write(encodeFrame({ id: m.id, ok: false, op: "hello", error: "generation 2 was not released" })); return; }
          // The first hello offers generation 1 to claim as 2; the follow-up read reports generation 2,
          // or 3 held when another holder claimed after the release ("reclaimed").
          sock.write(encodeFrame({ id: m.id, ok: true, op: "hello", name, pid: process.pid, cols: 120, rows: 32, status: "running", gen: hellos > 1 ? (releasedAfter === "reclaimed" ? 3 : 2) : 1, protocol: 2, ...(hellos > 1 && releasedAfter !== "omitted" ? { released: releasedAfter === true } : {}) }));
        } else if (m.op === "claim") sock.write(encodeFrame({ id: m.id, ok: true, op: "claim", gen: m.gen, startup: "pending" }));
        else if (m.op === "release") sock.destroy();
        else sock.write(encodeFrame({ id: m.id, ok: true, op: m.op }));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const record: SeatRecord = { version: 1, id, name, socket: path, token: `token-${name}`, custodianPid: process.pid, childPid: process.pid, space: SPACE, managerInstanceId: MANAGER };
  return { record, hellos: () => hellos };
}

async function lostReplies(): Promise<void> {
  {
    const s = await lostReply("lost-released", true);
    const h = hold(s.record);
    await settle(h?.handle.write("X"));
    const out = await settle(h?.handOver());
    check("L1 a lost reply is not taken as a release: the caller asks again and learns the release took", out.ok && out.value === 2 && s.hellos() === 2, { out, hellos: s.hellos() });
  }
  {
    const s = await lostReply("lost-kept", false);
    const h = hold(s.record);
    await settle(h?.handle.write("X"));
    const out = await settle(h?.handOver());
    check("L2 a lost reply whose follow-up read shows no release rejects as not released", !out.ok && /not released/.test(out.error) && s.hellos() === 2, { out, hellos: s.hellos() });
  }
  {
    const s = await lostReply("lost-silent", "silent");
    const h = hold(s.record);
    await settle(h?.handle.write("X"));
    const out = await settle(h?.handOver());
    check("L3 a lost reply whose outcome cannot be read rejects as unknown, never as released", !out.ok && /unknown/.test(out.error), out);
  }
  {
    const s = await lostReply("lost-reclaimed", "reclaimed");
    const h = hold(s.record);
    await settle(h?.handle.write("X"));
    const out = await settle(h?.handOver());
    check("L4 a lost reply whose follow-up read shows a later generation held rejects as unknown, never as not released", !out.ok && /unknown/.test(out.error) && !/was not released/.test(out.error) && s.hellos() === 2, { out, hellos: s.hellos() });
  }
  {
    // The base v2 custodian's hello reply carries no `released` field at all.
    const s = await lostReply("lost-omitted", "omitted");
    const h = hold(s.record);
    await settle(h?.handle.write("X"));
    const out = await settle(h?.handOver());
    check("L5 a lost reply whose follow-up read shows the same generation with no released field rejects as unknown, never as not released", !out.ok && /unknown/.test(out.error) && !/^generation \d+ was not released/.test(out.error) && s.hellos() === 2, { out, hellos: s.hellos() });
  }
  {
    const s = await lostReply("lost-refused", "refused");
    const h = hold(s.record);
    await settle(h?.handle.write("X"));
    const out = await settle(h?.handOver());
    check("L6 a follow-up read the custodian refuses is an unknown outcome, even when its error text reads like an answer", !out.ok && /unknown outcome/.test(out.error), out);
  }
}

try {
  await handoverOnRealSeat();
  await wrongGeneration();
  await lostReplies();
} finally {
  for (const h of held) {
    try {
      h.handle.close();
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

console.log(`\nSEAT HANDOVER ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
