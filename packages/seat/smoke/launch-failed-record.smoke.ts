/**
 * A launch that failed after its seat scope may exist leaves a record of that scope, so the scope is
 * never known only from one error at spawn time. The record names no process: its pids are 0 and it
 * carries no start identity, and `launchFailed` marks it. A reap signals nothing for it. While a unit
 * is loaded under its scope name the reap refuses, names the scope and keeps the record; once the
 * occurrence is gone the reap removes the record and says so. Adoption refuses it, and a drain lists it.
 *
 * Runs against a fake `systemctl` first on PATH, which answers from a state file and records every
 * call, so no unit is started or stopped. Every reap runs in a child process in a process group of its
 * own, so a signal to pid 0 could reach nothing but that child.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainSeats, loadSeat, reapSeat, recordPath, seatId, seatScopeName, type SeatRecord } from "../src/index.js";

if (process.platform !== "linux") {
  console.log(`SEAT LAUNCH FAILED RECORD COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}

// The child mode: one reap, its outcome printed as JSON. Started by the parent below.
if (process.argv[2] === "reap-child") {
  const [root, id] = process.argv.slice(3);
  try {
    const evidence = await reapSeat(root!, id!, { graceMs: 300 });
    console.log(JSON.stringify({ ok: true, evidence }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, message: (e as Error).message }));
  }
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

const work = mkdtempSync(join(tmpdir(), "seat-launch-failed-"));
const bin = join(work, "bin");
const state = join(work, "state.json");
const calls = join(work, "calls.log");
mkdirSync(bin);
writeFileSync(join(bin, "systemctl"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const u = st[args[args.length - 1]];
if (args.includes("stop")) { if (u) u.loaded = false; fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(st)); process.exit(0); }
if (args.includes("show")) {
  const loaded = u && u.loaded;
  if (args.includes("--value")) { process.stdout.write(loaded ? "loaded\\n" : "not-found\\n"); process.exit(0); }
  process.stdout.write(loaded ? "LoadState=loaded\\nInvocationID=" + u.invocation + "\\n" : "LoadState=not-found\\nInvocationID=\\n");
  process.exit(0);
}
process.exit(0);
`);
chmodSync(join(bin, "systemctl"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;

const OURS = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const setState = (value: Record<string, unknown>): void => writeFileSync(state, JSON.stringify(value));
const stops = (): string[] => (existsSync(calls) ? readFileSync(calls, "utf8") : "").split("\n").filter((l) => l.startsWith("--user stop "));
const resetCalls = (): void => writeFileSync(calls, "");

/** The record a failed scoped launch leaves, as the launcher writes it: no process, the scope named. */
function launchFailedRecord(root: string, opts: { invocation?: string; marked?: boolean } = {}): SeatRecord {
  const id = seatId();
  const rec = {
    version: 1, id, name: `failed-${id.slice(0, 6)}`, socket: join(root, id, "s"), token: "fake-token",
    custodianPid: 0, childPid: 0, bootId: boot, space: "space-under-test", managerInstanceId: "manager-under-test",
    scope: seatScopeName(id),
    ...(opts.marked === false ? {} : { launchFailed: { at: new Date(0).toISOString(), ...(opts.invocation ? { invocation: opts.invocation } : {}) } }),
  };
  mkdirSync(join(root, id), { recursive: true, mode: 0o700 });
  writeFileSync(recordPath(root, id), JSON.stringify(rec), { mode: 0o600 });
  return rec as SeatRecord;
}

/** One reap in a child process that leads its own process group. */
async function reapInChild(root: string, id: string): Promise<{ ok: boolean; message?: string; evidence?: { outcome: string; detail?: string }; alive: boolean }> {
  const child = spawn(process.execPath, [...process.execArgv, import.meta.filename, "reap-child", root, id], { detached: true, stdio: ["ignore", "pipe", "ignore"], env: process.env });
  let out = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  const code = await new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
  const line = out.trim().split("\n").at(-1) ?? "";
  try {
    return { ...(JSON.parse(line) as { ok: boolean; message?: string; evidence?: { outcome: string; detail?: string } }), alive: code === 0 };
  } catch {
    return { ok: false, message: `no answer (exit ${String(code)})`, alive: false };
  }
}

try {
  const root = join(work, "root");
  mkdirSync(root, { recursive: true, mode: 0o700 });

  {
    const rec = launchFailedRecord(root, { invocation: OURS });
    setState({ [rec.scope!]: { loaded: true, invocation: OURS } });
    resetCalls();
    const r = await reapInChild(root, rec.id);
    check("LF1 a reap of a launch-failed record whose scope is loaded refuses, names the scope and keeps the record",
      !r.ok && (r.message ?? "").includes(rec.scope!) && /launch failed/.test(r.message ?? "") && existsSync(recordPath(root, rec.id)), r);
    check("LF2 that reap signals nothing and issues no stop: its child process ended normally", r.alive && stops().length === 0, { alive: r.alive, stops: stops() });

    setState({ [rec.scope!]: { loaded: false } });
    resetCalls();
    const after = await reapInChild(root, rec.id);
    check("LF3 once the scope has unloaded, a reap removes the record and reports the failed launch's scope as gone",
      after.ok && after.evidence?.outcome === "reaped" && !existsSync(recordPath(root, rec.id)) && (after.evidence?.detail ?? "").includes(rec.scope!), after);
  }
  {
    const rec = launchFailedRecord(root, { invocation: OURS });
    setState({ [rec.scope!]: { loaded: true, invocation: OTHER } });
    resetCalls();
    const r = await reapInChild(root, rec.id);
    check("LF4 a later occurrence under the scope name (another invocation) means the failed launch's occurrence is gone: the record is removed and that unit is not stopped",
      r.ok && r.evidence?.outcome === "reaped" && !existsSync(recordPath(root, rec.id)) && stops().length === 0, { r, stops: stops() });
  }
  {
    const rec = launchFailedRecord(root);
    setState({ [rec.scope!]: { loaded: true, invocation: OTHER } });
    resetCalls();
    const r = await reapInChild(root, rec.id);
    check("LF5 with no invocation recorded and a unit loaded under the name, the reap cannot tell: it refuses, names the scope and keeps the record",
      !r.ok && (r.message ?? "").includes(rec.scope!) && existsSync(recordPath(root, rec.id)) && stops().length === 0, r);
    let adopted = "";
    try {
      loadSeat(root, rec.id);
    } catch (e) {
      adopted = (e as Error).message;
    }
    check("LF6 adoption refuses a launch-failed record: there is no seat to adopt", /launch failed/.test(adopted), adopted);
    const listed = (await drainSeats(root)).find((e) => e.id === rec.id);
    check("LF7 an inventory lists the launch-failed record as refused and names its scope", listed?.state === "refused" && listed.detail.includes(rec.scope!) && /launch failed/.test(listed.detail), listed);
  }
  {
    // An older reader's rule, on a record with no marker: no process start identity is never signalled.
    const rec = launchFailedRecord(root, { marked: false });
    setState({});
    resetCalls();
    const r = await reapInChild(root, rec.id);
    check("LF8 a record with pid 0 and no start identity, without the marker, is refused, signals nothing and is kept",
      !r.ok && /no process start identity/.test(r.message ?? "") && r.alive && existsSync(recordPath(root, rec.id)) && stops().length === 0, r);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\nSEAT LAUNCH FAILED RECORD ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
