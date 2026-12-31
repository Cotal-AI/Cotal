/**
 * `cotal manager seats` names a held seat, and `--stop-held <seat-id>` ends it
 * (`implementations/manager/smoke/seats-stop-held.smoke.ts`).
 *
 * A synthetic seat is launched with an assignment and a hold lifecycle, claimed and released, so its
 * custodian holds it. The published binary then reads and ends it, with no broker and no Manager:
 *  - P1 the census lists the seat as held, with the ruled detail, and its JSON row carries the instance,
 *    lifecycle and release time;
 *  - P2 a drain preview keeps it and its detail says --drain skips it;
 *  - P3 --stop-held without --yes, in a script, refuses for confirmation and the child runs;
 *  - P4 --stop-held --yes ends it: the ended sentence, and the child is gone;
 *  - P5 a second --stop-held of the same id reads the closed refusal;
 *  - P6 a stop the custodian accepts while its process keeps running prints the unconfirmed sentence, with no pid;
 *  - P7 after it ends, the census lists the seat as ended, its authority awaiting retirement by the next start of its Manager.
 * Cleanup signals only the pids the custody record names, after re-reading their start tokens.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SeatClient, launchSeat, processStartToken, type SeatRecord } from "@cotal-ai/seat";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`SEATS STOP HELD COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}
const bin = resolve(import.meta.dirname, "../../../bin/dist/cotal.js");
if (!existsSync(bin)) { console.log("FATAL build the binary first: pnpm --filter cotal-ai... build"); process.exit(1); }

const LINES = [
  "P1 the census lists the seat as held, with the ruled detail and its JSON fields",
  "P2 a drain preview keeps it and says --drain skips it",
  "P3 --stop-held without --yes in a script refuses for confirmation, and the child runs",
  "P4 --stop-held --yes ends it with the ended sentence, and the child is gone",
  "P5 a second --stop-held of the same id reads the closed refusal",
  "P6 a stop the custodian accepts while its process keeps running prints the unconfirmed sentence, with no pid",
  "P7 after it ends, the census lists the seat as ended, its authority awaiting retirement by the next start of its Manager",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, unknown>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const SPACE = "space-under-test";
const MANAGER = "manager-instance-under-test";
const LIFECYCLE = "seatsstopheldlifecycleuidx0";
const seatRoot = makeSeatRoot("cotal-seats-sh-");
const scratch = mkdtempSync(join(tmpdir(), "cotal-seats-stop-held-"));
const home = join(scratch, "home");
mkdirSync(home);
const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
const cotalEnv = { ...hostEnv, HOME: home, USERPROFILE: home, COTAL_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "config"), COTAL_SKIP_CONNECTOR_SEED: "1",
  COTAL_TELEMETRY: "off", COTAL_NO_PROMPT: "1", COTAL_SEAT_ROOT: seatRoot, NO_COLOR: "1", COLUMNS: "240" };
function cotal(args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: scratch,
    env: cotalEnv,
    encoding: "utf8", timeout: 30_000,
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}`, stdout: result.stdout };
}
const json = (stdout: string): any => { try { return JSON.parse(stdout); } catch { return undefined; } };
/** The seat socket's framing (a 4-byte big-endian length, then JSON), for the scripted custodian below. */
const frame = (value: unknown): Buffer => { const body = Buffer.from(JSON.stringify(value)); const head = Buffer.alloc(4); head.writeUInt32BE(body.length, 0); return Buffer.concat([head, body]); };

let rec: SeatRecord | undefined;
const alive = (): boolean => rec?.childStart !== undefined && processStartToken(rec.childPid) === rec.childStart;

/** Claim and release through the published client, as a Manager's stop does, so the custodian holds the seat. */
async function release(r: SeatRecord): Promise<void> {
  const client = new SeatClient(r);
  await client.connect();
  client.release();
  await wait(300);
}

let fatal = false;
try {
  rec = launchSeat({
    root: seatRoot, name: "held_seat",
    spec: { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } },
    cwd: scratch, space: SPACE, managerInstanceId: MANAGER, holdLifecycleUid: LIFECYCLE,
  });
  await release(rec);
  const id = rec.id;

  const census = cotal(["manager", "seats", "--json"]);
  const row = json(census.stdout)?.result?.entries?.find((e: { id: string }) => e.id === id);
  const plain = cotal(["manager", "seats", "--plain"]);
  grade(LINES[0], row?.state === "held" && row.instanceId === MANAGER && row.lifecycleUid === LIFECYCLE && typeof row.releasedAt === "string"
    && plain.out.includes(`held for the next start of Manager ${MANAGER} since `) && plain.out.includes(`; lifecycle ${LIFECYCLE}`),
  { state: row?.state ?? null, status: census.status });

  const preview = cotal(["manager", "seats", "--drain", "--dry-run", "--plain"]);
  grade(LINES[1], preview.out.includes("; --drain skips it") && alive(), { status: preview.status, alive: alive() });

  const unconfirmed = cotal(["manager", "seats", "--stop-held", id, "--plain"]);
  grade(LINES[2], unconfirmed.status !== 0 && alive(), { status: unconfirmed.status, alive: alive() });

  const ended = cotal(["manager", "seats", "--stop-held", id, "--yes", "--plain"]);
  for (let i = 0; i < 40 && alive(); i++) await wait(100);
  grade(LINES[3], ended.status === 0 && ended.out.includes(`Held seat ${id} ended. Its secrets and its authority were left for the next start of Manager ${MANAGER} to retire.`) && !alive(),
    { status: ended.status, alive: alive() });
  // Until the next start of that Manager retires it, the census keeps the ended seat, as ended.
  const after = cotal(["manager", "seats", "--plain"]);
  const afterRow = json(cotal(["manager", "seats", "--json"]).stdout)?.result?.entries?.find((e: { id: string }) => e.id === id);
  grade(LINES[6], afterRow?.state === "ended" && after.out.includes(`ended; its authority awaits retirement by the next start of Manager ${MANAGER}`),
    { state: afterRow?.state ?? null });

  const again = cotal(["manager", "seats", "--stop-held", id, "--yes", "--plain"]);
  // A custodian that accepts stop-held while the record's child, this suite's own process, keeps running.
  // The binary runs in a child process, so this process answers on the socket while it waits.
  const lingerId = "f".repeat(32), lingerDir = join(seatRoot, lingerId), lingerSock = join(lingerDir, "seat.sock");
  mkdirSync(lingerDir, { recursive: true, mode: 0o700 });
  const server = createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on("error", () => {});
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const size = buf.readUInt32BE(0), m = JSON.parse(buf.subarray(4, 4 + size).toString()) as { id: number; op: string };
        buf = buf.subarray(4 + size);
        sock.write(frame({ id: m.id, ok: true, op: m.op }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(lingerSock, r));
  writeFileSync(join(lingerDir, "record.json"), `${JSON.stringify({ version: 1, id: lingerId, name: "lingering", socket: lingerSock, token: "t".repeat(64),
    custodianPid: process.pid, childPid: process.pid, custodianStart: processStartToken(process.pid), childStart: processStartToken(process.pid),
    space: SPACE, managerInstanceId: MANAGER })}\n`, { mode: 0o600 });
  try {
    const lingering = await new Promise<{ status: number | null; out: string }>((done) => {
      const child = spawn(process.execPath, [bin, "manager", "seats", "--stop-held", lingerId, "--yes", "--plain"], { cwd: scratch, env: cotalEnv, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => { out += String(d); });
      child.stderr.on("data", (d) => { out += String(d); });
      child.on("close", (status) => done({ status, out }));
    });
    const sentence = `the custodian of held seat ${lingerId} accepted the stop, but its process was still running after the stop was accepted; nothing was retried. \`cotal manager seats\` shows when it is gone.`;
    grade(LINES[5], lingering.status !== 0 && lingering.out.replace(/\s+/g, " ").includes(sentence) && !lingering.out.includes(String(process.pid)),
      { status: lingering.status, sentence: lingering.out.replace(/\s+/g, " ").includes(sentence) });
  } finally {
    server.close();
  }
  grade(LINES[4], again.status === 2 && again.out.includes(`${id} is not a held seat in this store. Nothing was stopped.`), { status: again.status });
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? error.name : "error"}`);
} finally {
  if (rec) for (const [pid, start] of [[rec.childPid, rec.childStart], [rec.custodianPid, rec.custodianStart]] as const) {
    if (start === undefined || !(Number.isSafeInteger(pid) && pid > 1) || processStartToken(pid) !== start) continue;
    try { process.kill(pid, "SIGKILL"); } catch { /* gone between the read and the signal */ }
  }
  rmSync(seatRoot, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}

let passed = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const ok = graded.get(line);
  if (ok === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (ok) passed++;
  else failed++;
}
console.log(`seats stop held: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
