/**
 * An OpenCode seat's database lives as long as its lifecycle, and no longer.
 *
 * The launcher kept each seat's database in a folder named after the agent and nothing ever removed
 * it: every despawned seat and every run-once helper left its folder behind, and a later seat of the
 * same name opened the old database. A restart, a wake and a resumed seat must still reopen their
 * own lifecycle's database, so the folder may go only when that lifecycle is retired.
 *
 * Drives the connector's real `buildLaunch` and launcher (`dist/serve.js`, headless) against a stub
 * `opencode` that writes the database it was given, then the Manager's real stop and retire paths.
 *
 * Run: pnpm smoke:opencode-seat-store   (POSIX; needs the OpenCode connector built)
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { opencodeConnector } from "@cotal-ai/connector-opencode";
import { discardLaunchArtifacts, mintLifecycleUid, newIdentity, type AgentHandle, type AttachSession } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { Manager, type FreeSlotCause } from "../src/manager.js";
import { retireFencedSleepingSeat } from "../src/sleep-relaunch.js";

if (process.platform === "win32") skipSuite("opencode-seat-store drives a POSIX stub opencode");

let checks = 0, failures = 0;
function check(label: string, condition: boolean, extra?: unknown): void {
  checks++;
  console.log(`${condition ? "ok" : "not ok"} - ${label}${condition ? "" : `: ${JSON.stringify(extra)}`}`);
  if (!condition) failures++;
}

const root = mkdtempSync(join(tmpdir(), "cotal-oc-store-"));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
writeFileSync(join(root, ".cotal", "agents", "worker.md"), "---\nname: worker\n---\nworker persona\n");
const stub = join(root, "opencode");
writeFileSync(stub, `#!/bin/sh
case "$1" in
  --version) echo "1.2.3" ;;
  serve)
    printf %s "$OPENCODE_DB" > "$0.db"
    [ -e "$OPENCODE_DB" ] || printf %s "$STUB_WRITER" > "$OPENCODE_DB"
    echo "[cotal-session] stub-session"; trap 'kill $! 2>/dev/null; exit 0' TERM; sleep 600 & wait ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });

/** One nkey identity per lifecycle, as the Manager mints for a seat it spawns. */
const seatIds = new Map<string, string>();
function seatId(lifecycleUid: string): string {
  const id = seatIds.get(lifecycleUid) ?? newIdentity().id;
  seatIds.set(lifecycleUid, id);
  return id;
}

/** The boot log each launch named, by the database it was given. */
const bootLogs = new Map<string, string>();

/** Run one seat's launch until its server is up, then stop it as a stop or a sleep does. Returns the
 *  database the server was given. */
async function runSeat(name: string, lifecycleUid: string, writer: string): Promise<string> {
  const spec = await opencodeConnector.buildLaunch({
    space: "store-smoke", name, id: seatId(lifecycleUid), lifecycleUid, servers: "nats://127.0.0.1:1",
    workspaceRoot: root, events: false, resolvedBinaries: { opencode: stub },
  });
  const given = `${stub}.db`;
  rmSync(given, { force: true });
  try {
    const child = spawn(spec.command, spec.args, {
      env: { ...spec.env, COTAL_SERVE_HEADLESS: "1", STUB_WRITER: writer }, cwd: root, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { out += d.toString(); });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    for (const end = Date.now() + 15_000; Date.now() < end && !/\[cotal-serve\]/.test(out) && child.exitCode === null;)
      await new Promise((r) => setTimeout(r, 50));
    child.kill("SIGTERM");
    await exited;
    // The launcher keeps the server's own output to itself, so the stub leaves the path it was given in a file.
    if (!existsSync(given) || !/\[cotal-serve\]/.test(out)) throw new Error(`the seat did not come up: ${out}`);
    const db = readFileSync(given, "utf8");
    const bootLog = /OpenCode boot log: (\S+)/.exec(out)?.[1];
    if (bootLog) bootLogs.set(db, bootLog);
    return db;
  } finally {
    discardLaunchArtifacts(spec.artifacts);
  }
}

function exitedHandle(name: string): AgentHandle {
  const session: AttachSession = {
    cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {},
  };
  return { name, kind: "fake", status: () => "exited", stop: () => {}, waitForExit: async () => {}, interrupt: () => {}, attach: () => session };
}

interface Row {
  id: string; name: string; lifecycleUid: string; handle: AgentHandle; spawner: string;
  suppressCleanup: boolean; terminalizing: boolean; startedAt: number;
  launch: { allowSubscribe: string[]; source: { kind: "persona" } };
}
interface ManagerInternals {
  agents: Map<string, Row>;
  config: unknown;
  startState: unknown;
  namesCapacity: { freeSlot(a: Row, floor: boolean, cause: FreeSlotCause): void };
  opStop(a: Record<string, unknown>, caller: string, admin: boolean): Promise<{ ok: boolean }>;
  teardownManagedAgents(): Promise<void>;
}

/** A Manager on this workspace managing one seat of the given lifecycle, on an open mesh. */
function managerWith(name: string, lifecycleUid: string, suppressCleanup = false): ManagerInternals {
  const manager = new Manager({ space: "store-smoke", runtime: "pty", workspaceRoot: root });
  const m = manager as unknown as ManagerInternals & { runtime: unknown; ep: unknown; attach: unknown };
  m.runtime = { kind: "fake", spawn: () => exitedHandle(name) };
  m.ep = {
    ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
    getRoster: () => [], on: () => {}, off: () => {},
    releaseManagerLease: async () => {}, releaseDaemonRenewalLease: async () => {}, stop: async () => {},
  };
  m.attach = { stop: async () => {} };
  m.agents.set(name, {
    id: seatId(lifecycleUid), name, lifecycleUid, handle: exitedHandle(name), spawner: "u_lead.actor",
    suppressCleanup, terminalizing: false, startedAt: Date.now(), launch: { allowSubscribe: [], source: { kind: "persona" } },
  });
  return m;
}

const quiet = async <T>(run: () => Promise<T> | T): Promise<T> => {
  const real = console.error;
  console.error = () => {};
  try { return await run(); } finally { console.error = real; }
};

try {
  const first = mintLifecycleUid();
  const dbA = await runSeat("worker", first, "worker, first lifecycle");
  const again = await runSeat("worker", first, "worker, first lifecycle relaunched");
  check("a relaunch of the same lifecycle (a restart, a wake) reopens its own database",
    again === dbA && readFileSync(dbA, "utf8") === "worker, first lifecycle", { dbA, again });

  const second = mintLifecycleUid();
  const dbB = await runSeat("worker", second, "worker, second lifecycle");
  check("a later seat of the same name opens a database of its own, not the first lifecycle's",
    dbB !== dbA && readFileSync(dbB, "utf8") === "worker, second lifecycle", { dbA, dbB, content: readFileSync(dbB, "utf8") });

  const kept = managerWith("worker", first, true);
  await quiet(() => kept.namesCapacity.freeSlot(kept.agents.get("worker")!, true, "process-exit"));
  check("a seat freed while its lifecycle is kept (sleep, preservation) keeps its database", existsSync(dbA), { dbA });

  const despawned = managerWith("worker", first);
  const reply = await quiet(() => despawned.opStop({ name: "worker", graceful: true }, "u_lead.actor", false));
  check("a despawn retires the lifecycle and removes its database folder", reply.ok && !existsSync(dirname(dbA)), { reply, dir: dirname(dbA) });
  check("…and leaves the other lifecycle's database", existsSync(dbB), { dbB });
  check("…and keeps the boot log the launch named, which a failed start is read from", existsSync(bootLogs.get(dbA) ?? ""), { bootLog: bootLogs.get(dbA) });

  const helper = mintLifecycleUid();
  const dbHelper = await runSeat("helper", helper, "run-once helper");
  const helperManager = managerWith("helper", helper);
  await quiet(() => helperManager.namesCapacity.freeSlot(helperManager.agents.get("helper")!, true, "process-exit"));
  check("a run-once helper's database folder is gone once it ends", !existsSync(dirname(dbHelper)), { dir: dirname(dbHelper) });

  const shutdown = mintLifecycleUid();
  const dbShutdown = await runSeat("worker", shutdown, "stopped at shutdown");
  await quiet(() => managerWith("worker", shutdown).teardownManagedAgents());
  check("a manager shutdown that stops its seat removes the seat's database folder", !existsSync(dirname(dbShutdown)), { dir: dirname(dbShutdown) });

  const asleep = mintLifecycleUid();
  const dbAsleep = await runSeat("sleeper", asleep, "asleep");
  const sleeping = managerWith("sleeper", asleep);
  sleeping.agents.delete("sleeper");
  const record = {
    version: "cotal-seat-record/v2", state: "asleep",
    agent: { name: "sleeper", identity: { mode: "open", id: seatId(asleep), lifecycleUid: asleep }, launch: { allowSubscribe: [], source: { kind: "persona" } } },
  } as unknown as Parameters<typeof retireFencedSleepingSeat>[4];
  await quiet(() => retireFencedSleepingSeat(sleeping as unknown as Manager, sleeping.config as never, sleeping.startState as never, "sleeper", record));
  check("retiring a sleeping seat removes its database folder", !existsSync(dirname(dbAsleep)), { dir: dirname(dbAsleep) });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
