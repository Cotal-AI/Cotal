/**
 * `cotal doctor auth` lists each held seat from the local custody census
 * (`implementations/cli/smoke/doctor-held-seats.smoke.ts`).
 *
 * A synthetic seat is launched with an assignment and a hold lifecycle, claimed and released, so its
 * custodian holds it. Doctor runs against a staged root with one healthy static space and no broker:
 *  - H1 the text report lists "<seat-id>: held for the next start of Manager <instance-id> since <released-at>";
 *  - H2 the JSON result carries that seat in heldSeats with its id, instance and release time;
 *  - H3 guard: a seat a live controller holds is not listed as held;
 *  - H4 after a person ends the held seat, doctor lists it as ended, its authority awaiting retirement;
 *  - H5 a custody store doctor cannot read is said in one line.
 * Cleanup signals only the pids the custody records name, after re-reading their start tokens.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpaceAuth, newIdentity, mintCreds, mintMembershipObserverCreds } from "@cotal-ai/core";
import { SeatClient, launchSeat, processStartToken, stopHeldSeat, type SeatRecord } from "@cotal-ai/seat";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, spaceMaterialDir } from "@cotal-ai/workspace";
import { doctor } from "../src/commands/doctor.js";

if (process.platform !== "linux") {
  console.log(`DOCTOR HELD SEATS COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}

const LINES = [
  "H1 the text report lists the held seat with its Manager and release time",
  "H2 the JSON result carries the held seat with its id, instance and release time",
  "H3 guard: a seat a live controller holds is not listed as held",
  "H4 after a person ends the held seat, doctor lists it as ended, its authority awaiting retirement by the next start of its Manager",
  "H5 a custody store doctor cannot read is said in one line",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, unknown>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const SPACE = "doctor-held";
const MANAGER = "manager-instance-under-test";
const LIFECYCLE = "doctorheldlifecycleuidxyz0";
const startCwd = process.cwd();
const saved = { COTAL_HOME: process.env.COTAL_HOME, COTAL_SEAT_ROOT: process.env.COTAL_SEAT_ROOT };
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-doctor-held-")));
const seatRoot = makeSeatRoot("cotal-doctor-hs-");
process.env.COTAL_HOME = join(root, "home");
process.env.COTAL_SEAT_ROOT = seatRoot;
const seats: SeatRecord[] = [];
const clients: SeatClient[] = [];

function launch(name: string): SeatRecord {
  const rec = launchSeat({
    root: seatRoot, name,
    spec: { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } },
    cwd: root, space: SPACE, managerInstanceId: MANAGER, holdLifecycleUid: LIFECYCLE,
  });
  seats.push(rec);
  return rec;
}

/** One doctor auth run in the staged root: its captured text, or its JSON result. */
async function runDoctor(json: boolean): Promise<{ text: string; result?: Record<string, unknown> }> {
  const out: string[] = [], lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout), log = console.log, err = console.error;
  process.stdout.write = ((chunk: string | Uint8Array) => (out.push(String(chunk)), true)) as typeof process.stdout.write;
  console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
  process.chdir(root);
  try {
    await doctor({ values: { space: SPACE, ...(json ? { json: true } : {}) }, positionals: ["auth"], raw: [] });
    return { text: lines.join("\n").replace(/\x1b\[[0-9;]*m/g, ""), ...(json ? { result: (JSON.parse(out.join("")) as { result: Record<string, unknown> }).result } : {}) };
  } finally {
    process.stdout.write = write;
    console.log = log;
    console.error = err;
    process.chdir(startCwd);
    process.exitCode = 0;
  }
}

let fatal = false;
try {
  const auth = await createSpaceAuth(SPACE);
  mkdirSync(authDir(root), { recursive: true, mode: 0o700 });
  saveSpaceAuth(authDir(root), auth);
  const material = spaceMaterialDir(root, SPACE);
  mkdirSync(material, { recursive: true, mode: 0o700 });
  writeFileSync(join(material, "membership-observer.creds"), await mintMembershipObserverCreds(auth, newIdentity()), { mode: 0o600 });
  writeFileSync(join(material, "delivery.creds"), await mintCreds(auth, newIdentity(), "delivery", { expiresAt: Math.floor(Date.now() / 1000) + 3600 }), { mode: 0o600 });

  const held = launch("held_seat");
  const releasing = new SeatClient(held);
  await releasing.connect();
  releasing.release();
  const kept = launch("kept_seat");
  const holder = new SeatClient(kept);
  clients.push(holder);
  await holder.connect();
  await wait(300);

  const text = (await runDoctor(false)).text;
  grade(LINES[0], text.includes(`${held.id}: held for the next start of Manager ${MANAGER} since `), { listed: text.includes(held.id) });

  const result = (await runDoctor(true)).result ?? {};
  const rows = Array.isArray(result.heldSeats) ? result.heldSeats as Array<Record<string, unknown>> : [];
  const row = rows.find((r) => r.id === held.id);
  grade(LINES[1], row?.instanceId === MANAGER && typeof row.releasedAt === "string", { rows: rows.length, instance: row?.instanceId === MANAGER });
  grade(LINES[2], !rows.some((r) => r.id === kept.id) && !text.includes(`${kept.id}: held`), { listed: rows.some((r) => r.id === kept.id) });

  // A person ends the held seat. Until its Manager's next start retires it, doctor lists it as ended.
  const stopped = await stopHeldSeat(seatRoot, held.id);
  for (let i = 0; i < 40 && processStartToken(held.childPid) === held.childStart; i++) await wait(100);
  const endedText = (await runDoctor(false)).text;
  grade(LINES[3], stopped.state === "ended" && endedText.includes(`${held.id}: ended; its authority awaits retirement by the next start of Manager ${MANAGER}`),
    { stopped: String(stopped.state), listed: endedText.includes(held.id) });

  // A store doctor cannot read says so, in one line.
  process.env.COTAL_SEAT_ROOT = join(root, "not-a-directory");
  writeFileSync(process.env.COTAL_SEAT_ROOT, "not a store\n");
  const blindText = (await runDoctor(false)).text;
  process.env.COTAL_SEAT_ROOT = seatRoot;
  grade(LINES[4], blindText.includes(`Held seats: unknown. The local custody store at ${join(root, "not-a-directory")} could not be read.`), { said: blindText.includes("Held seats: unknown") });
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? `${error.name}: ${error.message.slice(0, 160)}` : "error"}`);
} finally {
  for (const client of clients) client.close();
  for (const rec of seats) {
    for (const [pid, start] of [[rec.childPid, rec.childStart], [rec.custodianPid, rec.custodianStart]] as const) {
      if (start === undefined || !(Number.isSafeInteger(pid) && pid > 1) || processStartToken(pid) !== start) continue;
      try { process.kill(pid, "SIGKILL"); } catch { /* gone between the read and the signal */ }
    }
  }
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(seatRoot, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

let passed = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const ok = graded.get(line);
  if (ok === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (ok) passed++;
  else failed++;
}
console.log(`doctor held seats: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
