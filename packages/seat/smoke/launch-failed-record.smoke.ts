/**
 * A launch that failed after its seat scope may exist leaves a record of that scope, so the scope is
 * never known only from one error at spawn time. The evidence names no process. A reap signals nothing
 * for it. While a unit is loaded under its scope name the reap refuses, names the scope and keeps it;
 * once the occurrence is gone the reap removes it and says so. Adoption refuses it, and a drain lists it.
 *
 * LF9-LF12: the failure evidence is a marker file of its own beside the seat's record, never the
 * record itself, because a custodian may still publish a real record after the launcher gave up.
 * A real record, whenever it lands, takes precedence over the marker, and clearing a marker is
 * reported as clearing a stale marker, never as a seat's processes proved gone.
 *
 * LF13-LF15: a drain that selected a stale marker clears only the marker. When a real record with a
 * live process lands after the selection and before the cleanup, the drain signals nothing, leaves
 * the record and the process for normal classification, and never reaps a process from that branch.
 * A cleared marker says no custody record was observed, never that none was ever written.
 *
 * Runs against a fake `systemctl` first on PATH, which answers from a state file and records every
 * call, so no unit is started or stopped. Every reap runs in a child process in a process group of its
 * own, so a signal to pid 0 could reach nothing but that child.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainSeats, loadSeat, processStartToken, reapSeat, recordPath, seatId, seatScopeName, type SeatRecord } from "../src/index.js";
import * as launcher from "../src/launcher.js";

if (process.platform !== "linux") {
  console.log(`SEAT LAUNCH FAILED RECORD COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}

// The child mode: one drain, its inventory printed as JSON.
if (process.argv[2] === "drain-child") {
  const [root] = process.argv.slice(3);
  try {
    console.log(JSON.stringify({ ok: true, entries: await drainSeats(root!, { drain: true, graceMs: 300 }) }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, message: (e as Error).message }));
  }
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
  // An interleaving: after this read is answered, a file lands (a custodian publishing its record).
  if (u && u.writeAfterShow) { const w = u.writeAfterShow; delete u.writeAfterShow; fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(st)); process.on("exit", () => fs.writeFileSync(w.path, w.content, { mode: 0o600 })); }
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

/** What a failed scoped launch leaves: a marker file beside the (absent) record, naming the scope. */
function launchFailedRecord(root: string, opts: { invocation?: string; marked?: boolean } = {}): SeatRecord {
  const id = seatId();
  mkdirSync(join(root, id), { recursive: true, mode: 0o700 });
  if (opts.marked === false) {
    // An older reader's shape: a record with pid 0 and no start identity, and no marker.
    const rec = { version: 1, id, name: `failed-${id.slice(0, 6)}`, socket: join(root, id, "s"), token: "fake-token",
      custodianPid: 0, childPid: 0, bootId: boot, space: "space-under-test", managerInstanceId: "manager-under-test", scope: seatScopeName(id) };
    writeFileSync(recordPath(root, id), JSON.stringify(rec), { mode: 0o600 });
    return rec as SeatRecord;
  }
  writeFileSync(join(root, id, "failed-launch.json"), JSON.stringify({ v: 1, id, scope: seatScopeName(id), at: new Date(0).toISOString(), ...(opts.invocation ? { invocation: opts.invocation } : {}) }), { mode: 0o600 });
  return { id, scope: seatScopeName(id) } as SeatRecord;
}
const markerOf = (root: string, id: string): string => join(root, id, "failed-launch.json");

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
    check("LF1 a reap of a failed launch's marker whose scope is loaded refuses, names the scope and keeps the marker",
      !r.ok && (r.message ?? "").includes(rec.scope!) && /launch failed/.test(r.message ?? "") && existsSync(markerOf(root, rec.id)), r);
    check("LF2 that reap signals nothing and issues no stop: its child process ended normally", r.alive && stops().length === 0, { alive: r.alive, stops: stops() });

    setState({ [rec.scope!]: { loaded: false } });
    resetCalls();
    const after = await reapInChild(root, rec.id);
    check("LF3 once the scope has unloaded, a reap removes the marker and names the scope",
      after.ok && !existsSync(markerOf(root, rec.id)) && (after.evidence?.detail ?? "").includes(rec.scope!), after);
  }
  {
    const rec = launchFailedRecord(root, { invocation: OURS });
    setState({ [rec.scope!]: { loaded: true, invocation: OTHER } });
    resetCalls();
    const r = await reapInChild(root, rec.id);
    check("LF4 a later occurrence under the scope name (another invocation) means the failed launch's occurrence is gone: the marker is removed and that unit is not stopped",
      r.ok && !existsSync(markerOf(root, rec.id)) && stops().length === 0, { r, stops: stops() });
  }
  {
    const rec = launchFailedRecord(root);
    setState({ [rec.scope!]: { loaded: true, invocation: OTHER } });
    resetCalls();
    const r = await reapInChild(root, rec.id);
    check("LF5 with no invocation recorded and a unit loaded under the name, the reap cannot tell: it refuses, names the scope and keeps the marker",
      !r.ok && (r.message ?? "").includes(rec.scope!) && existsSync(markerOf(root, rec.id)) && stops().length === 0, r);
    let adopted = "";
    try {
      loadSeat(root, rec.id);
    } catch (e) {
      adopted = (e as Error).message;
    }
    check("LF6 adoption refuses a seat whose only evidence is a failed launch's marker: there is no seat to adopt", /launch failed/.test(adopted), adopted);
    const listed = (await drainSeats(root)).find((e) => e.id === rec.id);
    check("LF7 an inventory lists a failed launch's marker as refused and names its scope", listed?.state === "refused" && listed.detail.includes(rec.scope!) && /launch failed/.test(listed.detail), listed);
  }
  {
    // The released reap rule, on a record with no marker: no process start identity is never signalled.
    // (Released loadSeat would return such a record; that is why the marker is a file of its own.)
    const rec = launchFailedRecord(root, { marked: false });
    setState({});
    resetCalls();
    const r = await reapInChild(root, rec.id);
    check("LF8 a record with pid 0 and no start identity, without the marker, is refused, signals nothing and is kept",
      !r.ok && /no process start identity/.test(r.message ?? "") && r.alive && existsSync(recordPath(root, rec.id)) && stops().length === 0, r);
  }
  // LF9-LF12: the marker file and a real record side by side.
  const markerPath = (id: string): string => join(root, id, "failed-launch.json");
  const writeMarker = (id: string, invocation?: string): void => {
    mkdirSync(join(root, id), { recursive: true, mode: 0o700 });
    writeFileSync(markerPath(id), JSON.stringify({ v: 1, id, scope: seatScopeName(id), at: new Date(0).toISOString(), ...(invocation ? { invocation } : {}) }), { mode: 0o600 });
  };
  /** A real custody record whose custodian and child are gone (dead pids, start tokens no process has). */
  const writeReal = (id: string): string => {
    const real = JSON.stringify({ version: 1, id, name: "real", socket: join(root, id, "s"), token: "fake-real-token",
      custodianPid: 2 ** 22 - 7, childPid: 2 ** 22 - 9, custodianStart: "1", childStart: "1", bootId: boot,
      space: "space-under-test", managerInstanceId: "manager-under-test", scope: seatScopeName(id) });
    mkdirSync(join(root, id), { recursive: true, mode: 0o700 });
    writeFileSync(recordPath(root, id), real, { mode: 0o600 });
    return real;
  };
  {
    // The marker's writer, as the launcher calls it, over a record a late custodian already wrote.
    const id = seatId();
    const real = writeReal(id);
    const noteFailedLaunch = (launcher as unknown as { noteFailedLaunch?: (root: string, id: string, scope: string, invocation?: string) => void }).noteFailedLaunch;
    let threw = "";
    try {
      noteFailedLaunch?.(root, id, seatScopeName(id), OURS);
    } catch (e) {
      threw = (e as Error).message;
    }
    check("LF9 the failed-launch evidence never replaces a real custody record: record.json stays byte-identical and the evidence is a marker file of its own",
      typeof noteFailedLaunch === "function" && threw === "" && readFileSync(recordPath(root, id), "utf8") === real && existsSync(markerPath(id)), { exported: typeof noteFailedLaunch, threw, marker: existsSync(markerPath(id)) });
  }
  {
    // A marker first, then the custodian's real record lands beside it: the real one decides.
    const id = seatId();
    writeMarker(id, OURS);
    writeReal(id);
    setState({ [seatScopeName(id)]: { loaded: false } });
    resetCalls();
    const r = await reapInChild(root, id);
    check("LF10 a real record beside a marker takes precedence: the reap is the real record's reap (its processes proved gone, record removed), not the marker's",
      r.ok && r.evidence?.outcome === "reaped" && !/failed-launch marker/.test(r.evidence?.detail ?? "") && !existsSync(recordPath(root, id)), r);
  }
  {
    // A marker alone whose scope is gone: clearing it is not evidence that a seat ended.
    const id = seatId();
    writeMarker(id, OURS);
    setState({ [seatScopeName(id)]: { loaded: false } });
    resetCalls();
    const r = await reapInChild(root, id);
    check("LF11 clearing a marker alone is reported as a failed-launch marker removed, never as custodian or child gone, and never as outcome reaped",
      r.ok && r.evidence?.outcome !== "reaped" && /failed-launch marker was removed/.test(r.evidence?.detail ?? "") && !/custodian|child|reaped/.test(r.evidence?.detail ?? "") && !existsSync(markerPath(id)), r);
  }
  {
    const id = seatId();
    writeMarker(id, OURS);
    setState({ [seatScopeName(id)]: { loaded: true, invocation: OURS } });
    const listed = (await drainSeats(root)).find((e) => e.id === id);
    check("LF12 an inventory lists a marker alone, with its scope still loaded, as refused and names the scope", listed?.state === "refused" && listed.detail.includes(seatScopeName(id)), listed);
  }
  {
    // The interleaving: the drain reads the marker's scope (gone), and the fake's answer to that read
    // lands a real record naming a live process of this suite's own, before the cleanup acts.
    const id = seatId();
    writeMarker(id, OURS);
    const live = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    const start = await (async () => { for (let i = 0; i < 100; i++) { const t = processStartToken(live.pid!); if (t) return t; await new Promise((r) => setTimeout(r, 20)); } return undefined; })();
    const real = JSON.stringify({ version: 1, id, name: "late", socket: join(root, id, "s"), token: "fake-late-token",
      custodianPid: live.pid, childPid: live.pid, custodianStart: start, childStart: start, bootId: boot,
      space: "space-under-test", managerInstanceId: "manager-under-test", scope: seatScopeName(id) });
    setState({ [seatScopeName(id)]: { loaded: false, writeAfterShow: { path: recordPath(root, id), content: real } } });
    resetCalls();
    const child = spawn(process.execPath, [...process.execArgv, import.meta.filename, "drain-child", root], { detached: true, stdio: ["ignore", "pipe", "ignore"], env: process.env });
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const drained = (() => { try { return JSON.parse(out.trim().split("\n").at(-1) ?? "") as { ok: boolean; entries?: { id: string; state: string; detail: string }[] }; } catch { return { ok: false }; } })();
    const entry = drained.entries?.find((e) => e.id === id);
    const alive = start !== undefined && processStartToken(live.pid!) === start;
    check("LF13 a real record with a live process landing after a drain selected a stale marker: the drain signals nothing, the process still runs, the record stays and no stop is issued",
      alive && existsSync(recordPath(root, id)) && readFileSync(recordPath(root, id), "utf8") === real && stops().length === 0, { alive, record: existsSync(recordPath(root, id)), stops: stops() });
    check("LF14 that drain reports neither the seat drained nor the marker cleared: the arriving record is left for the next pass's normal classification",
      drained.ok === true && entry !== undefined && entry.state !== "drained" && entry.state !== "marker-cleared", { drained, entry });
    try { process.kill(live.pid!, "SIGKILL"); } catch { /* gone */ }
  }
  {
    const id = seatId();
    writeMarker(id, OURS);
    setState({ [seatScopeName(id)]: { loaded: false } });
    const r = await reapInChild(root, id);
    check("LF15 a cleared marker says it was removed and that no custody record was observed, never that none was ever written",
      r.ok && /no custody record was observed/.test(r.evidence?.detail ?? "") && !/ever written/.test(r.evidence?.detail ?? ""), r);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\nSEAT LAUNCH FAILED RECORD ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
