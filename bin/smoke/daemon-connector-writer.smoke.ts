/** The service's one connector writer (`connector-writer.ts`, which `manager.ts` uses): an account's repair
 *  never makes another account's launch wait on it or take its result, and its update check and hold are one
 *  step. Running agent hosts, of any account, never refuse it: the repair writes a new connector copy beside
 *  theirs. Each cell drives the real module with recording reconcile and repair functions it holds open or fails.
 *  The reason the service records for a failed connector install is the CLI's own refusal with its next step. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { connectorWriter, ConnectorRepairRefusal } from "../daemon/connector-writer.js";
import { refusalLine } from "../daemon/generation.js";
import { firstStart, named } from "../daemon/manager-program.js";
import type { HostedManager } from "../daemon/protocol.js";

const failed: string[] = [];
let cells = 0;
async function cell(name: string, run: () => Promise<void>): Promise<void> {
  cells++;
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed.push(name); console.log(`FAIL ${name}: ${(error as Error).message.split("\n")[0]}`); }
}
/** A reconcile or repair that waits until the cell releases or fails it, and counts its runs. */
function gate() {
  let runs = 0;
  const pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const work = () => { runs++; return new Promise<void>((resolve, reject) => pending.push({ resolve, reject })); };
  return { work, runs: () => runs, release: () => pending.shift()!.resolve(), fail: (message: string) => pending.shift()!.reject(new Error(message)) };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const settled = async <T>(promise: Promise<T>) => { const state = { done: false, error: undefined as unknown }; promise.then(() => { state.done = true; }, error => { state.done = true; state.error = error; }); await tick(); await tick(); return state; };
const none = () => false;

await cell("W1 another account's launch during an account repair waits, then runs its own reconcile, and never takes A's failure", async () => {
  const reconcile = gate(), repair = gate();
  const writer = connectorWriter({ reconcile: reconcile.work, repair: repair.work });
  const repairing = writer.repairFor(["team"], none);
  await tick();
  assert.equal(repair.runs(), 1, "A's repair runs");
  const other = writer.reconcile("other");
  assert.equal((await settled(other)).done, false, "B's launch waits while A's repair runs");
  assert.equal(reconcile.runs(), 0, "and does not join it");
  repair.fail("connector repair failed (exit 1)");
  await assert.rejects(repairing, /connector repair failed/, "A's repair fails");
  await tick(); await tick();
  assert.equal(reconcile.runs(), 1, "B then runs its own reconcile");
  reconcile.release();
  await other;
});
await cell("W2 the account's own launch during its repair joins it and takes its result", async () => {
  const reconcile = gate(), repair = gate();
  const writer = connectorWriter({ reconcile: reconcile.work, repair: repair.work });
  const repairing = writer.repairFor(["team"], none);
  await tick();
  const own = writer.reconcile("team");
  repair.fail("connector repair failed (exit 1)");
  await assert.rejects(repairing, /connector repair failed/);
  await assert.rejects(own, /connector repair failed/, "A's own launch takes A's repair result");
  assert.equal(reconcile.runs(), 0, "no second reconcile for A's own launch");
});
await cell("W3 another account's running agent host does not refuse an account repair: it runs, and that host's next launch reconciles after it", async () => {
  const reconcile = gate(), repair = gate();
  const writer = connectorWriter({ reconcile: reconcile.work, repair: repair.work });
  // The writer is never asked who is running: there is no such argument, and the repair starts at once.
  assert.equal(writer.repairFor.length, 2, "repairFor takes the spaces and the update check only");
  const repairing = writer.repairFor(["team"], none);
  await tick();
  assert.equal(repair.runs(), 1, "the repair runs while another account's host is up");
  const later = writer.reconcile("other");
  assert.equal((await settled(later)).done, false, "that account's next launch waits for the repair");
  repair.release(); await repairing;
  await tick(); await tick();
  assert.equal(reconcile.runs(), 1, "then runs its own reconcile");
  reconcile.release(); await later;
});
await cell("W4 an update in progress refuses the account repair as GENERATION_PENDING and runs nothing", async () => {
  const repair = gate();
  const writer = connectorWriter({ reconcile: gate().work, repair: repair.work });
  await assert.rejects(writer.repairFor(["team"], () => true), (error: unknown) => error instanceof ConnectorRepairRefusal && error.code === "GENERATION_PENDING");
  assert.equal(repair.runs(), 0);
});
await cell("W5 the check runs after any reconcile in flight ends, with no wait between the check and the hold", async () => {
  const reconcile = gate(), repair = gate();
  const writer = connectorWriter({ reconcile: reconcile.work, repair: repair.work });
  const launching = writer.reconcile("other");
  await tick();
  let checks = 0;
  const repairing = writer.repairFor(["team"], () => { checks++; return false; });
  await tick();
  assert.equal(checks, 0, "no check while B's reconcile is still running");
  reconcile.release(); await launching;
  await tick(); await tick();
  assert.equal(checks, 1, "checked once it ended");
  assert.equal(repair.runs(), 1, "and the repair started in the same turn");
  const other = writer.reconcile("other");
  assert.equal((await settled(other)).done, false, "a launch after the check waits for the repair");
  repair.release(); await repairing;
  await tick(); await tick();
  assert.equal(reconcile.runs(), 2, "then runs its own reconcile");
  reconcile.release(); await other;
});
await cell("W6 the local repair is unchanged: it waits for a reconcile in flight, and later launches join it", async () => {
  const reconcile = gate(), repair = gate();
  const writer = connectorWriter({ reconcile: reconcile.work, repair: repair.work });
  const launching = writer.reconcile("other");
  await tick();
  const local = writer.repair();
  await tick();
  assert.equal(repair.runs(), 0, "waits for the reconcile");
  reconcile.release(); await launching;
  await tick(); await tick();
  assert.equal(repair.runs(), 1);
  const after = writer.reconcile("other");
  repair.fail("connector repair failed (exit 1)");
  await assert.rejects(local, /connector repair failed/);
  await assert.rejects(after, /connector repair failed/, "as on main, a launch during the local repair takes its result");
});

await cell("A1 a reconcile ahead of any launch is the one a launch joins, and it waits for an account's repair", async () => {
  const reconcile = gate(), repair = gate();
  const writer = connectorWriter({ reconcile: reconcile.work, repair: repair.work });
  const ahead = writer.reconcile(), launching = writer.reconcile("team");
  await tick();
  assert.equal(reconcile.runs(), 1);
  reconcile.release();
  await Promise.all([ahead, launching]);
  const repairing = writer.repairFor(["team"], none);
  await tick();
  const later = writer.reconcile();
  assert.equal((await settled(later)).done, false, "it waits for the repair");
  repair.fail("connector repair failed (exit 1)");
  await assert.rejects(repairing, /connector repair failed/);
  await tick(); await tick();
  assert.equal(reconcile.runs(), 2, "then runs, and doesn't take the repair's failure");
  reconcile.release(); await later;
});
await cell("A2 a computer's first start is prepared once: the connectors, then the program, and a failure is left to the start", async () => {
  const connectors = gate(), program = gate();
  let wanted = true;
  const ahead = firstStart(() => wanted, connectors.work, program.work);
  ahead.prepare(); ahead.prepare();
  assert.deepEqual([connectors.runs(), program.runs()], [1, 0]);
  connectors.release(); await tick(); await tick();
  assert.deepEqual([program.runs(), ahead.running() !== undefined], [1, true]);
  program.release(); await ahead.running();
  assert.equal(ahead.running(), undefined);
  ahead.prepare();
  wanted = false; connectors.release(); await ahead.running();
  ahead.prepare();
  assert.deepEqual([connectors.runs(), program.runs()], [2, 1], "a start that came meanwhile, a stop or an update takes the rest over");
  wanted = true;
  ahead.prepare(); connectors.fail("no npm"); await ahead.running();
  assert.deepEqual([connectors.runs(), program.runs(), ahead.running()], [3, 1, undefined]);
});

await cell("A3 what a start waits for is named once it takes more than a moment, and not after it", async () => {
  const host = { view: { space: "team", state: "starting", restarts: 0 } as HostedManager, stopping: false }, told: unknown[] = [];
  const say = () => { told.push(host.view.startupPhase?.kind); };
  assert.equal(await named(host, "program", Promise.resolve("ready"), say), "ready");
  await pause(1_200);
  assert.deepEqual(told, [], "nothing is said about what is there at once");
  await named(host, "connectors", pause(1_200), say);
  await assert.rejects(named(host, "program", pause(1_200).then(() => { throw new Error("disk full"); }), say), /disk full/);
  assert.deepEqual(told, ["connectors", undefined, "program", undefined]);
  // Something else took the view over in the meantime, and it stays as that left it.
  const refused = named(host, "program", pause(1_200), say);
  await pause(1_100);
  host.view = { ...host.view, state: "refused", startupPhase: undefined };
  await refused;
  assert.deepEqual([told.length, host.view.state, host.view.startupPhase], [5, "refused", undefined]);
  host.stopping = true;
  await named(host, "program", pause(1_200), say);
  assert.deepEqual([told.length, host.view.state], [5, "refused"], "a space that is being turned off isn't on its way");
});
await cell("R1 a failed connector install is recorded with the CLI's refusal and its next step, in one line, in any locale", async () => {
  // An extensions folder that is a link refuses with a next step on every platform.
  const home = mkdtempSync(join(tmpdir(), "connector-writer-")), config = join(home, "config", "cotal"), linked = join(home, "linked"), onPath = join(home, "bin");
  // The refusal names the `cotal` on PATH, so the fixture puts one there. It is never run.
  const launcher = process.platform === "win32" ? "cotal.cmd" : "cotal";
  try {
    mkdirSync(config, { recursive: true });
    mkdirSync(linked);
    mkdirSync(onPath);
    writeFileSync(join(onPath, launcher), "", { mode: 0o755 });
    symlinkSync(linked, join(config, "extensions"), "junction");
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(COTAL_|LC_|LANG)/.test(key)));
    for (const [locale, color] of [["C.UTF-8", {}], ["C", {}], ["C.UTF-8", { FORCE_COLOR: "1" }]] as const) {
      const { status, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, "..", "dist", "cotal.js"), "ext", "seed", "--repair"], {
        encoding: "utf8", env: smokeTelemetryEnv({ ...base, PATH: `${onPath}${delimiter}${process.env.PATH}`, HOME: home, COTAL_HOME: join(home, "cotal"), XDG_CONFIG_HOME: join(home, "config"), COTAL_ALLOW_CHECKOUT_SEED: "1", LC_ALL: locale, ...color }),
      });
      const line = refusalLine(stderr) ?? "";
      assert.equal(status, 1, `${locale}: ${stderr}`);
      assert.match(line, /^\S the extensions folder .+ is a symbolic link, .+\. Next: put the folder it links to at .+, then run `/, `${locale}: ${line}`);
      assert.ok(line.endsWith(`then run \`${launcher} ext seed --repair\``), `${locale}: ${line}`);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
  assert.equal(refusalLine("→ Installing 7 connectors\n× npm is not on PATH - fix that, then retry\r\n"), "× npm is not on PATH - fix that, then retry", "a refusal without a separate step");
  assert.equal(refusalLine("\n"), undefined, "a child that said nothing");
});

if (failed.length) { console.log(`${failed.length} of ${cells} cells failed`); process.exit(1); }
console.log(`${cells} of ${cells} cells passed`);
