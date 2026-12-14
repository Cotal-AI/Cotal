/**
 * The two readers of the local custody store tell a person the same thing about the same records
 * (`implementations/cli/smoke/held-seat-readers.smoke.ts`).
 *
 * `cotal manager seats --json` lists every record `drainSeats` finds, refused ones included. `readHeldSeats`, which
 * `cotal doctor` prints from, keeps only held and ended seats and says a store is unreadable only when the
 * store itself cannot be listed. Each cell below writes SYNTHETIC records by hand into a store of its own, with
 * no custodian, no service manager and no signal, and asks both readers about that store. A synthetic held seat
 * names this process as its running child, so its start identity is read from this process's own
 * `/proc/<pid>/stat`, and no other process is read or signalled.
 *
 * A cell passes when every seat the census reports as held, ended or refused is accounted for by `readHeldSeats`:
 * a row with the same id, or the store marked unreadable. It prints state counts only, never an id.
 *
 * Predicted at main, per cell:
 *  - C1 no records: both report none. PASS.
 *  - C2 one refused record (unreadable): the census lists it as refused, `readHeldSeats` drops it and sets no
 *    unreadable mark, because it marks only a store that cannot be listed. FAIL.
 *  - C3 one held seat and one refused record: both report the held seat, only the census reports the refused one,
 *    and `readHeldSeats` sets no unreadable mark. FAIL.
 *  - C4 one ended seat: both report it. PASS.
 *  - C5 one held seat: both report it. PASS.
 *  - C6 one seat held for another Manager: both report it, `readHeldSeats` applies no Manager filter. PASS.
 *  - C7 a store neither can list: the census fails and `readHeldSeats` marks it unreadable. PASS (guard).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bootToken, drainSeats, processStartToken, seatId } from "@cotal-ai/seat";
import { readHeldSeats } from "../src/lib/held-seats.js";

const bin = resolve(import.meta.dirname, "../../../bin/dist/cotal.js");
const OWN_MANAGER = "manager-instance-under-test";
const OTHER_MANAGER = "another-manager-instance";
const LIFECYCLE = "heldseatreaderslifecycleuid0";

type Hold = { held?: true; ended?: true; instanceId: string };
type Seat = { child: "live" | "gone"; unreadable?: true; hold?: Hold };
type Facts = { drained: Record<string, number>; census: Record<string, number> | "failed"; censusOutcome: string; kept: number; unreadable: boolean };
/** What the setup must produce for a cell to be graded at all (`census`, `outcome`), and what a reader that tells the truth does with it.
 *  Every seat with a hold is a positive: its id must be among the rows `readHeldSeats` keeps. Every refused record must be kept or the
 *  store marked unreadable. A healthy store (`healthy`) is never marked unreadable and keeps exactly its positives; `mayMark` allows a
 *  store with a refused record to be marked unreadable, which one truthful way of saying so is. */
type Case = { title: string; seats: Seat[]; storeIsAFile?: true; census: Record<string, number> | "fails"; outcome: "ok" | "partial" | "none"; healthy?: true; mayMark?: true };

const CASES: Case[] = [
  { title: "C1 synthetic records: no records, both readers report none", seats: [], census: {}, outcome: "ok", healthy: true },
  { title: "C2 synthetic records: one refused record, both readers account for it", seats: [{ child: "gone", unreadable: true }], census: { refused: 1 }, outcome: "partial", mayMark: true },
  { title: "C3 synthetic records: one held seat and one refused record, both readers account for both",
    seats: [{ child: "live", hold: { held: true, instanceId: OWN_MANAGER } }, { child: "gone", unreadable: true }], census: { held: 1, refused: 1 }, outcome: "partial", mayMark: true },
  { title: "C4 synthetic records: one ended seat, both readers report it", seats: [{ child: "gone", hold: { ended: true, instanceId: OWN_MANAGER } }], census: { ended: 1 }, outcome: "ok", healthy: true },
  { title: "C5 synthetic records: one held seat, both readers report it", seats: [{ child: "live", hold: { held: true, instanceId: OWN_MANAGER } }], census: { held: 1 }, outcome: "ok", healthy: true },
  { title: "C6 synthetic records: one seat held for another Manager, both readers report it", seats: [{ child: "live", hold: { held: true, instanceId: OTHER_MANAGER } }], census: { held: 1 }, outcome: "ok", healthy: true },
  { title: "C7 synthetic store: a store neither reader can list, the census fails and the other marks it unreadable", seats: [], storeIsAFile: true, census: "fails", outcome: "none" },
];

const boot = bootToken();
const own = processStartToken(process.pid);
const scratch = mkdtempSync(join(tmpdir(), "cotal-held-readers-"));
const saved = { COTAL_SEAT_ROOT: process.env.COTAL_SEAT_ROOT };
const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));

const counts = (states: string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const state of states) out[state] = (out[state] ?? 0) + 1;
  return out;
};

function writeSeat(root: string, seat: Seat): string {
  const id = seatId();
  const dir = join(root, id);
  mkdirSync(dir, { mode: 0o700 });
  if (seat.unreadable) { writeFileSync(join(dir, "record.json"), "{not json", { mode: 0o600 }); return id; }
  const record = {
    version: 1, id, name: "synthetic-seat", socket: join(dir, "seat.sock"), token: "synthetic-token",
    custodianPid: process.pid, childPid: process.pid,
    custodianStart: own, childStart: seat.child === "live" ? own : "1", bootId: boot,
    space: "synthetic-space", managerInstanceId: seat.hold?.instanceId ?? OWN_MANAGER,
  };
  writeFileSync(join(dir, "record.json"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  if (seat.hold) writeFileSync(join(dir, "hold.json"), JSON.stringify({ ...seat.hold, lifecycleUid: LIFECYCLE, releasedAt: "2026-12-14T00:00:00.000Z" }), { mode: 0o600 });
  return id;
}

const sameCounts = (a: Record<string, number>, b: Record<string, number>): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => (a[key] ?? 0) === (b[key] ?? 0));
};

async function ask(testCase: Case, index: number): Promise<{ facts: Facts; accounted: boolean | undefined }> {
  const root = join(scratch, `store-${index}`);
  const written: Array<{ id: string; seat: Seat }> = [];
  if (testCase.storeIsAFile) writeFileSync(root, "not a directory", { mode: 0o600 });
  else { mkdirSync(root, { mode: 0o700 }); for (const seat of testCase.seats) written.push({ id: writeSeat(root, seat), seat }); }
  process.env.COTAL_SEAT_ROOT = root;
  let drained: Record<string, number> = {};
  try { drained = counts((await drainSeats(root)).map((entry) => entry.state)); } catch { drained = { threw: 1 }; }
  const home = join(scratch, `home-${index}`);
  mkdirSync(home, { mode: 0o700 });
  const env = { ...hostEnv, HOME: home, COTAL_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "config"), COTAL_SKIP_CONNECTOR_SEED: "1",
    COTAL_TELEMETRY: "off", COTAL_NO_PROMPT: "1", COTAL_SEAT_ROOT: root, NO_COLOR: "1" };
  const run = spawnSync(process.execPath, [bin, "manager", "seats", "--json"], { cwd: scratch, env, encoding: "utf8", timeout: 30_000 });
  // A census over a store with a refused record still prints its entries and ends as a partial outcome, so the entries are read whenever
  // they are printed, and only a run that printed none is a census that failed.
  let entries: Array<{ id: string; state: string }> | undefined;
  let outcome = "none";
  try {
    const document = JSON.parse(run.stdout) as { outcome?: unknown; result: { entries?: Array<{ id: string; state: string }> } | null };
    const listed = document.result?.entries;
    entries = Array.isArray(listed) ? listed : undefined;
    outcome = typeof document.outcome === "string" && ["ok", "partial", "refused", "failed", "unknown", "no-op"].includes(document.outcome) ? document.outcome : "other";
  } catch { entries = undefined; }
  const read = await readHeldSeats();
  const kept = new Set(read.seats.map((seat) => seat.id));
  const marked = read.unreadable !== undefined;
  const facts: Facts = { drained, census: entries === undefined ? "failed" : counts(entries.map((entry) => entry.state)), censusOutcome: outcome, kept: read.seats.length, unreadable: marked };

  // The setup must have produced exactly what the case says, or the cell says nothing about the readers.
  const wantCensus = testCase.census;
  const setupHeld = wantCensus === "fails" ? entries === undefined : entries !== undefined && sameCounts(counts(entries.map((entry) => entry.state)), wantCensus) && outcome === testCase.outcome;
  if (!setupHeld) return { facts, accounted: undefined };
  if (wantCensus === "fails") return { facts, accounted: marked && read.seats.length === 0 };

  // Each written seat the census lists as held or ended is a positive: the reader must keep exactly that id. A refused record is kept or
  // the whole store is marked unreadable; a healthy store is never marked and keeps nothing it was not given.
  const positives = written.filter(({ seat }) => seat.hold !== undefined).map(({ id }) => id);
  const refused = written.filter(({ seat }) => seat.unreadable === true).map(({ id }) => id);
  const keepsPositives = positives.every((id) => kept.has(id));
  const accountsForRefused = refused.every((id) => kept.has(id)) || marked;
  const healthyOk = testCase.healthy !== true || (!marked && kept.size === positives.length);
  const markedOk = testCase.mayMark === true || !marked;
  return { facts, accounted: keepsPositives && accountsForRefused && healthyOk && markedOk };
}

const graded = new Map<string, boolean>();
let fatal = false;
try {
  if (process.platform !== "linux" || boot === undefined || own === undefined) {
    console.log("NOT REACHED no custody transport or no boot identity on this host");
    process.exitCode = 1;
  } else {
    console.log("INFO synthetic records only: no custodian, no service manager, no signal");
    for (const [index, testCase] of CASES.entries()) {
      const { facts, accounted } = await ask(testCase, index);
      if (accounted === undefined) { console.log(`NOT REACHED ${testCase.title} ${JSON.stringify(facts)}`); continue; }
      graded.set(testCase.title, accounted);
      console.log(`${accounted ? "PASS" : "FAIL"} ${testCase.title} ${JSON.stringify(facts)}`);
    }
  }
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? error.name : "error"}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
  if (saved.COTAL_SEAT_ROOT === undefined) delete process.env.COTAL_SEAT_ROOT; else process.env.COTAL_SEAT_ROOT = saved.COTAL_SEAT_ROOT;
}

if (process.platform === "linux" && boot !== undefined && own !== undefined) {
  const failed = [...graded.values()].filter((ok) => !ok).length;
  const reached = graded.size;
  const notReached = CASES.length - reached;
  console.log(`held-seat-readers: ${reached - failed} passed, ${failed} failed, ${notReached} not reached`);
  process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
}
