/**
 * The held-agents read of a stopped service, in this process, with no daemon, no service manager and no signal (`bin/daemon/held-display.ts`, `bin/daemon/held-agents.ts`).
 *
 * And which agents go on while the service restarts (`bin/daemon/agents-outside-service.ts`). That part starts one `sleep` in a systemd scope of its own, where a user manager answers.
 *
 * Off Linux: `heldAgentsForDisplay` answers known 0 with no read. The cell sets the platform in its own process and sets `COTAL_SEAT_ROOT`, a home a real read refuses
 * (held-agents.ts:79 answers unknown for it). So known 0 can only come from the guard at held-display.ts:11, and an unknown there would show the guard missing. The same
 * environment on the real platform reads unknown, which shows the home is one a read refuses.
 *
 * Two real inputs that could make the read throw past its own handling, for the reviewer's rule that no seam exists only for a test: a seat root that is a regular file, and
 * a record that parses and holds a value of the wrong kind (a child pid that is an integer and no pid). Each is read by `readHeldAgents` itself, with the throw caught here and
 * printed as a closed word. If one throws, that input is the cell for the catch in `heldAgentsForDisplay`, and the cell fails with `threw`. If neither does, both pass and the gap is the
 * one the PR names.
 *
 * Nothing printed names a path, a seat or an identity: closed words and counts only.
 *
 * Predicted at f92df9cbb5: every cell PASSES (the off-Linux cell and the controls pin what the head does; none is red). The two probes are predicted to print `resolved-unknown` and `resolved-known-0`.
 *
 * Run: pnpm smoke:held-display-reads
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bootToken, processStartToken, seatId } from "@cotal-ai/seat";
import { createSuite } from "@cotal-ai/smoke-kit";
import { agentsOutsideService } from "../daemon/agents-outside-service.js";
import { readHeldAgents, type HeldAgents } from "../daemon/held-agents.js";
import { heldAgentsForDisplay } from "../daemon/held-display.js";

if (process.platform !== "linux") {
  console.log("GATED the probes read /proc and a Linux custody root; nothing was read");
  process.exit(0);
}

const { check, finish } = createSuite();
const scratch = mkdtempSync(join(tmpdir(), "held-display-reads-"));
chmodSync(scratch, 0o700);
const ready = (path: string): void => { mkdirSync(path, { recursive: true, mode: 0o700 }); chmodSync(path, 0o700); };
const word = (held: HeldAgents): string => held.state === "known" ? `known-${held.count}` : "unknown";

/** A home of its own: the machine home the registrations live under, and an account home whose `.cotal/seats` the caller fills. */
function home(label: string): { cotal: string; account: string; seats: string } {
  const root = join(scratch, label);
  const cotal = join(root, "cotal"), account = join(root, "account");
  ready(root); ready(cotal); ready(account); ready(join(account, ".cotal"));
  return { cotal, account, seats: join(account, ".cotal", "seats") };
}

/** The read itself, with a throw caught and named. */
async function probe(setup: { cotal: string; account: string }): Promise<"threw" | string> {
  try { return `resolved-${word(await readHeldAgents(setup.cotal, { HOME: setup.account }))}`; } catch { return "threw"; }
}

try {
  // Off Linux. The platform is this process's own and is restored in the finally.
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const before = process.env.COTAL_SEAT_ROOT;
  const refused = home("off-linux");
  process.env.COTAL_SEAT_ROOT = join(scratch, "a-root-the-manager-never-uses");
  let off = "none", on = "none";
  try {
    on = word(await heldAgentsForDisplay(refused.cotal));
    Object.defineProperty(process, "platform", { value: "darwin" });
    off = word(await heldAgentsForDisplay(refused.cotal));
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (before === undefined) delete process.env.COTAL_SEAT_ROOT; else process.env.COTAL_SEAT_ROOT = before;
  }
  check("the same home reads unknown on this platform, so it is a home a read refuses", on === "unknown", { word: on });
  check("off Linux the answer is known 0 with no read, though a read of that home would answer unknown", off === "known-0", { word: off });

  // A seat root that is a regular file.
  const asFile = home("root-is-a-file");
  writeFileSync(asFile.seats, "not a folder\n", { mode: 0o600 });
  const fileWord = await probe(asFile);
  console.log(`COUNT probe seat-root-is-a-file ${fileWord}`);
  check("a seat root that is a regular file reads unknown and does not throw", fileWord === "resolved-unknown", { word: fileWord });

  // A record that parses and holds a child pid that is an integer and no pid, beside a live-looking identity.
  const wrong = home("record-wrong-kind");
  ready(wrong.seats);
  const id = seatId(), dir = join(wrong.seats, id);
  ready(dir);
  const own = processStartToken(process.pid)!;
  const text = `{"version":1,"id":"${id}","name":"synthetic-seat","socket":"${join(dir, "seat.sock")}","token":"synthetic-token","custodianPid":${process.pid},"childPid":1e21,"custodianStart":"${own}","childStart":"${own}","bootId":"${bootToken()}","space":"synthetic-space","managerInstanceId":"stoppedportraitinstancea000"}\n`;
  writeFileSync(join(dir, "record.json"), text, { mode: 0o600 });
  const wrongWord = await probe(wrong);
  console.log(`COUNT probe record-child-pid-not-a-pid ${wrongWord}`);
  check("a record whose child pid is an integer and no pid does not throw", wrongWord !== "threw", { word: wrongWord });

  // A hold file that parses and holds an instance id of the wrong kind.
  const hold = home("hold-wrong-kind");
  ready(hold.seats);
  const holdId = seatId(), holdDir = join(hold.seats, holdId);
  ready(holdDir);
  writeFileSync(join(holdDir, "record.json"), text.replace(id, holdId).replace(join(dir, "seat.sock"), join(holdDir, "seat.sock")).replace("1e21", String(process.pid)), { mode: 0o600 });
  writeFileSync(join(holdDir, "hold.json"), `${JSON.stringify({ v: 1, held: true, instanceId: 7, lifecycleUid: "stoppedportraitlifecycleuid1", releasedAt: "2026-12-14T00:00:00.000Z", gen: 1 })}\n`, { mode: 0o600 });
  const holdWord = await probe(hold);
  console.log(`COUNT probe hold-instance-id-not-a-string ${holdWord}`);
  check("a hold file whose instance id is not a string reads unknown and does not throw", holdWord === "resolved-unknown", { word: holdWord });

  // Which agents go on while the service restarts. Only a live custodian in the scope named after its own seat proves it.
  const outside = home("outside-service"), uid = "outsideservicelifecycleuid1", kept = () => [...agentsOutsideService({ HOME: outside.account })];
  const record = (custodian: number, over: object = {}): string => {
    const seat = "id" in over ? String(over.id) : seatId(), at = join(outside.seats, seat);
    ready(at);
    writeFileSync(join(at, "record.json"), JSON.stringify({ version: 1, id: seat, name: "synthetic-seat", socket: join(at, "seat.sock"), token: "synthetic-token", custodianPid: custodian, childPid: process.pid,
      custodianStart: processStartToken(custodian), childStart: own, bootId: bootToken(), space: "synthetic-space", managerInstanceId: "outsideserviceinstancea000", lifecycleUid: uid, ...over }), { mode: 0o600 });
    return seat;
  };
  check("a computer without custody records names no agent that goes on", kept().length === 0, { kept: kept().length });
  ready(outside.seats); writeFileSync(join(outside.seats, "not-a-seat"), "", { mode: 0o600 });
  record(process.pid);
  check("a custodian that is not in a scope of its own is not named", kept().length === 0, { kept: kept().length });
  if (spawnSync("systemctl", ["--user", "show", "--property=Version", "--value"], { encoding: "utf8", timeout: 5_000 }).stdout?.trim()) {
    const seat = seatId(), scope = `cotal-seat-${uid}-${seat}.scope`, custodian = spawn("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=${scope}`, "--", "sleep", "300"], { stdio: "ignore" });
    try {
      for (let i = 0; i < 100 && spawnSync("systemctl", ["--user", "is-active", scope], { encoding: "utf8" }).stdout.trim() !== "active"; i++) await delay(100);
      record(custodian.pid!, { id: seat });
      check("a live custodian in the scope of its own seat is named", kept().join() === uid, { kept: kept().length });
      check("nothing is named for another place of the records or without a home", agentsOutsideService({ HOME: outside.account, COTAL_SEAT_ROOT: outside.seats }).size + agentsOutsideService({}).size === 0, {});
      record(custodian.pid!, { id: seat, childStart: "1" });
      check("an agent whose own process is another one is not named", kept().length === 0, { kept: kept().length });
      record(custodian.pid!, { id: seat, bootId: "another-boot" });
      check("a record of an earlier start of the computer is not named", kept().length === 0, { kept: kept().length });
      record(custodian.pid!, { id: seat, lifecycleUid: "outsideservicelifecycleuid2" });
      check("a scope of another agent is not proof", kept().length === 0, { kept: kept().length });
    } finally { custodian.kill("SIGKILL"); }
  } else console.log("GATED no systemd user manager answers, so no custodian could be started in a scope of its own");
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
