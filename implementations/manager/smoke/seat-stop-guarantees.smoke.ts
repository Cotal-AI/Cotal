/**
 * WHAT STOPPING, EXITING AND RETIRING A SEAT MUST DO. A characterisation of the manager's
 * retirement and seat-stop paths, written against the unmoved code so that a move of those paths
 * into their own component has a behavioural floor to pass unchanged.
 * Run: pnpm smoke:seat-stop-guarantees   (no broker; in-process manager over fake handles)
 *
 * Every cell drives a real door or a real manager member (opStop, the exit handler, the recursive
 * reap, the retirement pool, the admission chokepoint, the membership inventory, the mesh watch,
 * the delegated-retire door) and asserts something observable: the reply, the slot map, a stderr
 * line, or a call the fake recorded. Waits are on promises and recorded calls, never on a clock.
 *
 * The seams are the ones the manager has today: `runtime` and `ep` replaced on the instance, the
 * `agents` map, and stderr. Nothing in src gains a hook for this file. Guarantees that would need
 * one are listed in LEFT OUT at the bottom rather than half-tested.
 */
import { mkdtempSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_OWNER, EpEnvelopeError, type AgentHandle, type AttachSession } from "@cotal-ai/core";
import { Manager } from "../src/manager.js";
import { lockWake } from "../src/wake-claim.js";

let failures = 0;
let checks = 0;
function check(label: string, condition: boolean, extra?: unknown): void {
  checks++;
  console.log(`${condition ? "ok" : "not ok"} - ${label}${condition ? "" : `: ${JSON.stringify(extra ?? "")}`}`);
  if (!condition) failures++;
}

/** A settable promise, so a cell decides when a fake's wait resolves instead of sleeping. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/** Let every queued microtask and the promise chains they start run to completion. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface FakeOpts {
  kind?: string;
  /** "none" omits the member (a runtime that cannot prove exit); a function is a controlled wait. */
  wait?: "none" | (() => Promise<void>);
  stopThrows?: string;
  exitInfo?: "none" | "throws" | (() => { code?: number; signal?: number });
}

interface Fake { handle: AgentHandle; stops: Array<{ graceful?: boolean }> }

function fakeHandle(name: string, opts: FakeOpts = {}): Fake {
  let state: "running" | "exited" = "running";
  const stops: Array<{ graceful?: boolean }> = [];
  const session: AttachSession = {
    cols: 80, rows: 24,
    backlog: () => Buffer.alloc(0),
    onData: () => () => {},
    onExit: () => () => {},
    write: () => {}, resize: () => {},
  };
  const handle: AgentHandle = {
    name,
    kind: opts.kind ?? "fake",
    status: () => state,
    stop: (o?: { graceful?: boolean }) => {
      stops.push({ graceful: o?.graceful });
      if (opts.stopThrows) throw new Error(opts.stopThrows);
    },
    interrupt: () => {},
    attach: () => session,
  };
  if (opts.wait !== "none") {
    const w = opts.wait;
    (handle as { waitForExit?: () => Promise<void> }).waitForExit = async () => { if (w) await w(); state = "exited"; };
  }
  if (opts.exitInfo === "throws") (handle as { exitInfo?: () => never }).exitInfo = () => { throw new Error("runtime asked mid-teardown"); };
  else if (typeof opts.exitInfo === "function") (handle as { exitInfo?: unknown }).exitInfo = opts.exitInfo;
  else if (opts.exitInfo === undefined) (handle as { exitInfo?: unknown }).exitInfo = () => ({ code: 0 });
  return { handle, stops };
}

interface Row {
  id: string; name: string; lifecycleUid: string; handle: AgentHandle;
  suppressCleanup: boolean; terminalizing: boolean; startedAt: number; spawner?: string; userOwner?: string;
  stopCause?: unknown;
  restart?: { armed?: boolean; recovering?: boolean; policy?: { restarts: number; windowMs: number }; sessionStatePath?: string };
  launch: { allowSubscribe: string[]; source: { kind: "persona" } };
}

interface StopReply { ok: boolean; code?: string; outcome?: string; error?: string; data?: unknown }

interface Internals {
  agents: Map<string, Row>;
  maintenanceState: string;
  unverifiedStops: Array<{ name: string; id: string; handle: AgentHandle; authoritative?: boolean; error?: string }>;
  ep: Record<string, unknown>;
  opStop(args: Record<string, unknown>, caller: string, admin: boolean): Promise<StopReply>;
  onAgentExit(a: Row): void;
  withRetirementSlot<T>(run: () => Promise<T>): Promise<T>;
  admitControl(caller: string): { refusal?: string; fence?: string; release?: () => void };
  lifecycleMembershipInventory(a: { id: string; lifecycleUid: string }): Promise<{ complete: boolean; channels: string[]; reason?: string }>;
  logSeatMeshTransitions(): void;
  retireDelegatedAgent(name: string, intentId: string): Promise<{ ok: boolean; error?: string }>;
  sessionRecovery: { recoverManagedSession(a: Row): void };
  seatStopComponent: { stopKeepingChat(a: Row, caller: string): Promise<{ ok: boolean; code?: string }> };
  awaitHandleExit(handle: AgentHandle): Promise<void>;
}

const root = mkdtempSync(join(tmpdir(), "cotal-seatstop-"));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
writeFileSync(join(root, ".cotal", "agents", "worker.md"), "---\nname: worker\n---\nworker persona\n");

function managerWith(fakes: Fake[], ep: Record<string, unknown> = {}): { manager: Manager; m: Internals; rows: Map<string, Row> } {
  const manager = new Manager({ space: "seatstop-smoke", runtime: "pty", workspaceRoot: root });
  const m = manager as unknown as Internals;
  (manager as unknown as { runtime: unknown }).runtime = { kind: "fake", spawn: () => fakes[0]?.handle };
  m.ep = {
    ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
    getRoster: () => [], on: () => {}, off: () => {},
    releaseManagerLease: async () => {}, releaseDaemonRenewalLease: async () => {}, stop: async () => {},
    ...ep,
  };
  (manager as unknown as { attach: unknown }).attach = { stop: async () => {} };
  for (const f of fakes) m.agents.set(f.handle.name, {
    id: `${f.handle.name}nkey`, name: f.handle.name, lifecycleUid: uidOf(f.handle.name), handle: f.handle,
    suppressCleanup: false, terminalizing: false, startedAt: Date.now(), launch: { allowSubscribe: [], source: { kind: "persona" } },
  });
  return { manager, m, rows: m.agents };
}

/** A valid lifecycle token ([a-z0-9]{26,32}) per seat name, so each row's uid reads back by name. */
function uidOf(name: string): string {
  return (name.replace(/[^a-z0-9]/g, "") + "0".repeat(26)).slice(0, 26);
}

/** The wire principal the manager derives for a static row: `local.<nkey>`. */
const wire = (id: string) => `local.${id}`;

async function captureAsync<T>(fn: () => Promise<T> | T): Promise<{ lines: string[]; ret: T }> {
  const real = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  let ret!: T;
  try { ret = await fn(); await settle(); } finally { console.error = real; }
  return { lines, ret };
}
const reapLine = (lines: string[], name: string) => lines.find((l) => l.startsWith(`seat reaped: ${name} (`));

function retirementFailureFixture(wait?: () => Promise<void>) {
  const seat = fakeHandle("worker", { wait });
  const { manager, m, rows } = managerWith([seat], { chatFrontier: async () => undefined });
  const row = rows.get("worker")!;
  row.spawner = `${DEV_OWNER}.alice`;
  // A directory in the state-file slot makes freeSlot's nonrecursive removal fail even as root.
  row.restart = { sessionStatePath: mkdtempSync(join(root, "stop-state-directory-")) };
  return { manager, m, rows, row, seat };
}

async function checkRetirementBlocked(label: string, fixture: ReturnType<typeof retirementFailureFixture>, detail: string | undefined) {
  const { manager, m, rows, row, seat } = fixture;
  const entry = m.unverifiedStops.find(stop => stop.handle === seat.handle);
  check(`${label} keeps an authoritative record after exit`, seat.handle.status() === "exited" && !rows.has(row.name) &&
    seat.stops.length === 1 && m.unverifiedStops.length === 1 && entry?.authoritative === true && entry.error === detail,
    { status: seat.handle.status(), slot: rows.has(row.name), stops: seat.stops.length, entry: entry?.error });
  const plan = await manager.preparePreservation("retirement-failed");
  const named = plan.failures.find(failure => failure.name === row.name && failure.id === row.id);
  check(`${label} blocks maintenance and names the exact seat`, !plan.ok && detail !== undefined && named?.error === detail, plan.failures);
}

await captureAsync(async () => {
  const fixture = retirementFailureFixture();
  const { manager, row } = fixture;
  // An unconfirmed sleep is a platform-independent way to enter ordinary despawn's exit-proof path.
  const sleepProof = manager["sleepComponent"]["unconfirmedSleepStops"];
  sleepProof.set(row as Parameters<typeof sleepProof.set>[0], row.handle);
  const handler = manager["commandDispatch"].managerServiceDefs().find(def => def.command === "despawn")!.handler;
  const ctx = { subject: { caller: { owner: DEV_OWNER, actor: "alice", uid: uidOf("alice") }, target: { mode: "owner" } },
    request: { target: { owner: DEV_OWNER, actor: row.id, lifecycleUid: row.lifecycleUid } } } as unknown as Parameters<typeof handler>[0];
  const error = await Promise.resolve().then(() => handler(ctx)).catch((failure: unknown) => failure);
  check("exit-proved despawn reports retirement failure with the base unavailable/unknown answer", error instanceof EpEnvelopeError &&
    error.code === "unavailable" && error.outcome === "unknown" && /^worker's stop did not prove exit; custody was kept: .*directory/i.test(error.message), String(error));
  await checkRetirementBlocked("exit-proved despawn's retirement failure", fixture, error instanceof EpEnvelopeError ? error.message : undefined);
});

const explicitRetirementFailure = "worker's process stopped, but the Manager could not finish retiring the seat";
function stopDoor(fixture: ReturnType<typeof retirementFailureFixture>, command: string, lifecycleUid = fixture.row.lifecycleUid, actor = "alice") {
  const { manager, row } = fixture;
  const handler = manager["commandDispatch"].managerServiceDefs().find(def => def.command === command)!.handler;
  const ctx = { subject: { caller: { owner: DEV_OWNER, actor, uid: uidOf(actor) }, target: { mode: "owner" } },
    request: { target: { owner: DEV_OWNER, actor: row.id, lifecycleUid } } } as unknown as Parameters<typeof handler>[0];
  return Promise.resolve().then(() => handler(ctx)).catch((failure: unknown) => failure);
}

function isProvedStopFailure(error: unknown): boolean {
  return error instanceof EpEnvelopeError && error.code === "unavailable" && error.outcome === "executed" &&
    error.message === explicitRetirementFailure && !Object.hasOwn(error, "savedChat");
}

async function checkExplicitRetirementRetry(fixture: ReturnType<typeof retirementFailureFixture>, label: string) {
  const { manager, m, rows, row, seat } = fixture;
  const mapped = manager["resolveServeTarget"]({ owner: DEV_OWNER, actor: row.id });
  const repeated = await stopDoor(fixture, "stop-keep-chat");
  check(`${label} repeats a proved outcome without signalling again`, mapped?.lifecycleUid === row.lifecycleUid &&
    isProvedStopFailure(repeated) && seat.stops.length === 1, String(repeated));
  check(`${label} reserves the name without listing the exited row`, manager["namesCapacity"].nameInUse(row.name) && !rows.has(row.name));
  for (const command of ["attach", "input", "sleep"]) {
    const refused = await stopDoor(fixture, command);
    check(`${label} does not expose the exited row to ${command}`, refused instanceof EpEnvelopeError &&
      refused.code === "expired" && refused.outcome === "not-executed", String(refused));
  }
  const stale = await stopDoor(fixture, "despawn", uidOf("other"));
  check(`${label} refuses cleanup for the wrong lifecycle`, stale instanceof EpEnvelopeError && stale.code === "expired", String(stale));
  const denied = await stopDoor(fixture, "despawn", row.lifecycleUid, "bob");
  check(`${label} requires cleanup authorization`, denied instanceof EpEnvelopeError && denied.code === "permission-denied" &&
    denied.outcome === "not-executed" && seat.stops.length === 1, String(denied));
  const blocked = await stopDoor(fixture, "despawn");
  check(`${label} keeps the hold when cleanup still fails`, isProvedStopFailure(blocked) && !rows.has(row.name) &&
    seat.stops.length === 1, String(blocked));
  await checkRetirementBlocked(label, fixture, explicitRetirementFailure);
  manager.abortPreservation("retirement-failed");
  rmdirSync(row.restart!.sessionStatePath!);
  const cleanup = await stopDoor(fixture, "despawn");
  check(`${label} completes cleanup without signalling again`, (cleanup as { stopped?: boolean })?.stopped === true &&
    m.unverifiedStops.length === 0 && !rows.has(row.name) && seat.stops.length === 1 &&
    !manager["namesCapacity"].nameInUse(row.name), String(cleanup));
  const successor = fakeHandle(row.name);
  rows.set(row.name, { ...row, lifecycleUid: uidOf("successor"), handle: successor.handle, terminalizing: false });
  const old = await stopDoor(fixture, "stop-keep-chat");
  check(`${label} cannot stop a later occupant with the old lifecycle`, old instanceof EpEnvelopeError &&
    old.code === "expired" && successor.stops.length === 0, String(old));
}

await captureAsync(async () => {
  const fixture = retirementFailureFixture();
  const error = await stopDoor(fixture, "stop-keep-chat");
  check("explicit Stop reports unavailable/executed when the exited seat could not be retired", isProvedStopFailure(error), String(error));
  const denied = await stopDoor(fixture, "stop-keep-chat", fixture.row.lifecycleUid, "bob");
  check("explicit Stop refuses an unauthorized caller without disclosing the proved exit", denied instanceof EpEnvelopeError &&
    denied.code === "permission-denied" && denied.outcome === "not-executed" &&
    !denied.message.includes("process stopped") && fixture.seat.stops.length === 1, String(denied));
  await checkExplicitRetirementRetry(fixture, "explicit Stop's retirement failure");
});

await captureAsync(async () => {
  const fixture = retirementFailureFixture();
  fixture.manager["sleepComponent"]["claimWake"] = lockWake;
  const error = await stopDoor(fixture, "stop-keep-chat");
  check("restart verification preserves the executed outcome when retirement alone failed",
    isProvedStopFailure(error) && fixture.seat.handle.status() === "exited", String(error));
  await checkExplicitRetirementRetry(fixture, "Stop with restart verification");
});

await captureAsync(async () => {
  const exit = deferred();
  const fixture = retirementFailureFixture(() => exit.promise);
  const { m, row, seat } = fixture;
  m.awaitHandleExit = async () => { throw new Error("fixture withheld exit proof"); };
  const error = await Promise.resolve().then(() => m.seatStopComponent.stopKeepingChat(row, `${DEV_OWNER}.alice`)).catch((failure: unknown) => failure);
  check("explicit Stop is unknown before the late exit proof arrives", error instanceof EpEnvelopeError &&
    error.code === "unavailable" && error.outcome === "unknown" && seat.handle.status() === "running", String(error));
  exit.resolve();
  await settle();
  await checkExplicitRetirementRetry(fixture, "late Stop proof's retirement failure");
});

// ── STOP ───────────────────────────────────────────────────────────────────────────────────────
{
  const none = new Manager({ space: "seatstop-smoke", workspaceRoot: root, execution: "none" });
  const handler = none["commandDispatch"].managerServiceDefs().find(def => def.command === "stop-keep-chat")!.handler;
  const ctx = { subject: { caller: { owner: "local", actor: "operator", uid: uidOf("operator") } }, request: {} } as unknown as Parameters<typeof handler>[0];
  const refused = await Promise.resolve().then(() => handler(ctx)).catch(error => ({ code: error.code, outcome: error.outcome }));
  check("execution-none explicit Stop is definitively not executed", (refused as { code?: string; outcome?: string }).code === "unimplemented" &&
    (refused as { outcome?: string }).outcome === "not-executed", refused);
}
{
  const gate = deferred();
  const w = fakeHandle("worker", { wait: () => gate.promise });
  const { m, rows } = managerWith([w]);
  const row = rows.get("worker")!;
  let exited = false;
  w.handle.status = () => exited ? "exited" : "running";
  m.awaitHandleExit = async () => { throw new Error("fixture withheld exit proof"); };
  const known = (error: unknown) => ({ code: (error as { code?: string })?.code, outcome: (error as { outcome?: string })?.outcome });
  await captureAsync(async () => {
    const first = await m.seatStopComponent.stopKeepingChat(row, "local.operator").catch(known);
    const repeat = await m.seatStopComponent.stopKeepingChat(row, "local.operator").catch(known);
    check("explicit Stop keeps unknown on a repeat without signalling again", "outcome" in first && first.outcome === "unknown" &&
      "outcome" in repeat && repeat.outcome === "unknown" && w.stops.length === 1, { first, repeat, stops: w.stops.length });
    exited = true;
    gate.resolve();
    m.onAgentExit(row);
    await settle();
    check("late proof of an explicit Stop frees the slot and drops the unverified entry", !rows.has("worker") &&
      m.unverifiedStops.length === 0, { held: rows.has("worker"), pending: m.unverifiedStops });
  });
}
{
  const w = fakeHandle("worker", { wait: () => new Promise(() => {}) });
  const { m, rows } = managerWith([w]);
  const row = rows.get("worker")!;
  row.spawner = "local.alice";
  // The latch is read inside the runtime's own stop call: whatever else the door does, the row must
  // already refuse later renewals by the time the runtime is asked to stop the child.
  let latchedAtStop: boolean | undefined;
  const stop = w.handle.stop;
  w.handle.stop = (o) => { latchedAtStop = rows.get("worker")?.terminalizing; return stop(o); };
  await captureAsync(() => m.opStop({ name: "worker" }, "local.alice", false));
  check("G1 a stop latches terminalizing on the row before it asks the runtime to stop the child", latchedAtStop === true && w.stops.length === 1, { latchedAtStop, stops: w.stops.length });
}
{
  const w = fakeHandle("worker", { wait: () => new Promise(() => {}) });
  const { m, rows } = managerWith([w]);
  const row = rows.get("worker")!;
  row.stopCause = { kind: "stopped-self" };
  row.spawner = "local.alice";
  const { lines } = await captureAsync(() => m.opStop({ name: "worker" }, "local.alice", false));
  check("G2 a later stop does not overwrite the cause an earlier stop recorded on the row",
    (row.stopCause as { kind?: string })?.kind === "stopped-self" && /stopped it at local\.alice's request/.test(reapLine(lines, "worker") ?? ""), { cause: row.stopCause });
}
{
  const w = fakeHandle("worker", { stopThrows: "tmux window already gone" });
  const { m, rows } = managerWith([w]);
  rows.get("worker")!.spawner = "local.alice";
  let threw = false;
  const { lines, ret } = await captureAsync(() => m.opStop({ name: "worker" }, "local.alice", false).catch((e: unknown): StopReply => { threw = true; return { ok: false, error: String(e) }; }));
  check("G3 a runtime stop that throws is logged with its reason, and opStop answers that its outcome is unknown",
    !threw && ret.ok === false && ret.code === "OPERATION_UNKNOWN" && ret.outcome === "unknown" && ret.error === "tmux window already gone" && lines.some((l) => l.startsWith("stop worker (") && l.includes("tmux window already gone")), { threw, ret, lines });
}
{
  const w = fakeHandle("worker");
  const { m, rows } = managerWith([w]);
  rows.get("worker")!.spawner = "local.alice";
  const { ret } = await captureAsync(() => m.opStop({ name: "worker" }, "local.mallory", false));
  check("G4 a named stop by a caller that is not the spawner (static mesh, not admin) is refused",
    ret.ok === false && /not authorized: worker was not spawned by local\.mallory/.test(ret.error ?? ""), ret);
  check("G4 …and the seat keeps running and keeps its slot", w.stops.length === 0 && rows.has("worker") && rows.get("worker")!.terminalizing === false,
    { stops: w.stops.length, has: rows.has("worker") });
}
{
  const gate = deferred();
  const w = fakeHandle("worker", { wait: () => gate.promise });
  const { m, rows } = managerWith([w]);
  rows.get("worker")!.spawner = "local.alice";
  const { ret, lines } = await captureAsync(() => m.opStop({ name: "worker", graceful: true }, "local.alice", false));
  check("G5 an accepted named stop replies ok with the name, stopped and graceful",
    ret.ok === true && JSON.stringify(ret.data) === JSON.stringify({ name: "worker", stopped: true, graceful: true }), ret);
  check("G5 …frees the slot before the child is proven gone", !rows.has("worker") && reapLine(lines, "worker") !== undefined, { has: rows.has("worker") });
  check("G5 …and asks the runtime for a graceful stop", w.stops.length === 1 && w.stops[0].graceful === true, w.stops);
  gate.resolve();
  await settle();
}
{
  const w = fakeHandle("worker", { wait: "none" });
  const { m, rows } = managerWith([w]);
  rows.get("worker")!.spawner = "local.alice";
  const { ret } = await captureAsync(() => m.opStop({ name: "worker" }, "local.alice", false));
  const u = m.unverifiedStops.find((s) => s.name === "worker");
  check("G6 a runtime that cannot prove exit records a non-authoritative unverified stop and still frees the slot",
    ret.ok === true && !rows.has("worker") && u !== undefined && u.authoritative === false, { u, has: rows.has("worker") });
}
{
  const gate = deferred();
  const w = fakeHandle("worker", { wait: () => gate.promise });
  const { m, rows } = managerWith([w]);
  rows.get("worker")!.spawner = "local.alice";
  await captureAsync(() => m.opStop({ name: "worker" }, "local.alice", false));
  check("G7 control: no unverified stop is recorded while the exit wait is still open", m.unverifiedStops.length === 0, m.unverifiedStops);
  gate.reject(new Error("runtime lost the child"));
  await settle();
  const u = m.unverifiedStops.find((s) => s.name === "worker");
  check("G7 an exit wait that fails records an authoritative unverified stop naming the failure",
    u !== undefined && u.authoritative === true && /accepted stop could not prove exit: .*runtime lost the child/.test(u.error ?? ""), u);
}

// ── EXIT CAUSE ─────────────────────────────────────────────────────────────────────────────────
{
  const w = fakeHandle("worker", { exitInfo: () => ({ code: 3 }) });
  const { m, rows } = managerWith([w]);
  const { lines } = await captureAsync(() => m.onAgentExit(rows.get("worker")!));
  const line = reapLine(lines, "worker");
  check("G8 an exit nobody asked for frees the slot as process-exit and says the manager did not stop it",
    !rows.has("worker") && line !== undefined && /did not stop it/.test(line) && /exit code 3/.test(line), line);
}
{
  const gate = deferred();
  const w = fakeHandle("worker", { wait: () => gate.promise });
  const { m, rows } = managerWith([w]);
  rows.get("worker")!.spawner = "local.alice";
  const { lines } = await captureAsync(() => m.opStop({ name: "worker" }, "local.alice", false));
  const line = reapLine(lines, "worker");
  check("G9 the reap line of a requested stop names the requesting principal, not process-exit",
    line !== undefined && /stopped it at local\.alice's request/.test(line) && !/did not stop it/.test(line), line);
  gate.resolve();
  await settle();
}
{
  const a = fakeHandle("absent", { exitInfo: "none", kind: "tmux" });
  const t = fakeHandle("throwing", { exitInfo: "throws", kind: "cmux" });
  const { m, rows } = managerWith([a, t]);
  const { lines } = await captureAsync(() => { m.onAgentExit(rows.get("absent")!); m.onAgentExit(rows.get("throwing")!); });
  check("G10 a runtime that cannot report the exit prints it as unavailable, naming the runtime",
    /exit detail unavailable from runtime "tmux"/.test(reapLine(lines, "absent") ?? ""), reapLine(lines, "absent"));
  check("G10 …and one that throws while asked prints it as unreadable and still frees the slot",
    /exit detail unreadable from runtime "cmux": runtime asked mid-teardown/.test(reapLine(lines, "throwing") ?? "") && !rows.has("throwing"), reapLine(lines, "throwing"));
}
{
  const w = fakeHandle("worker");
  const { m, rows } = managerWith([w]);
  m.maintenanceState = "preserving";
  const { lines } = await captureAsync(() => m.onAgentExit(rows.get("worker")!));
  check("G11 while a preservation cut is forming, an exit frees nothing and logs no reap",
    rows.has("worker") && reapLine(lines, "worker") === undefined, { has: rows.has("worker"), lines });
}

// ── RECURSIVE REAP ─────────────────────────────────────────────────────────────────────────────
{
  const gates = { child: deferred(), grand: deferred() };
  const parent = fakeHandle("parent");
  const child = fakeHandle("child", { wait: () => gates.child.promise });
  const grand = fakeHandle("grand", { wait: () => gates.grand.promise });
  const other = fakeHandle("other");
  const { m, rows } = managerWith([parent, child, grand, other]);
  rows.get("child")!.spawner = wire("parentnkey");
  rows.get("grand")!.spawner = wire("childnkey");
  rows.get("other")!.spawner = "local.someone-else";
  const order: string[] = [];
  for (const f of [child, grand]) { const s = f.handle.stop; f.handle.stop = (o) => { order.push(f.handle.name); return s(o); }; }
  await captureAsync(() => m.onAgentExit(rows.get("parent")!));
  check("G12 a parent's exit stops every descendant, deepest first, hard",
    JSON.stringify(order) === JSON.stringify(["grand", "child"]) && child.stops[0]?.graceful === false && grand.stops[0]?.graceful === false, { order, c: child.stops, g: grand.stops });
  check("G13 a reaped child keeps its slot until the runtime proves it exited", rows.has("child") && rows.has("grand"), { child: rows.has("child"), grand: rows.has("grand") });
  check("G14 a seat spawned by someone else is untouched", other.stops.length === 0 && rows.has("other"), other.stops);
  const freed = await captureAsync(async () => { gates.grand.resolve(); gates.child.resolve(); await settle(); });
  check("G13 …and is freed once it has, its reap line naming the parent that left",
    !rows.has("child") && !rows.has("grand") && /because its parent local\.parentnkey left \(recursive reap\)/.test(reapLine(freed.lines, "child") ?? ""),
    { line: reapLine(freed.lines, "child") });
}

// ── RESTART ────────────────────────────────────────────────────────────────────────────────────
{
  const w = fakeHandle("worker");
  const { m, rows } = managerWith([w]);
  const row = rows.get("worker")!;
  row.restart = { armed: true, policy: { restarts: 3, windowMs: 60_000 } };
  const recovered: string[] = [];
  m.sessionRecovery.recoverManagedSession = (a) => { recovered.push(a.name); };
  const { lines } = await captureAsync(() => m.onAgentExit(row));
  check("G15 an armed supervised seat that exits is recovered in place, not freed",
    JSON.stringify(recovered) === JSON.stringify(["worker"]) && rows.has("worker") && reapLine(lines, "worker") === undefined, { recovered, has: rows.has("worker") });
}
{
  const w = fakeHandle("worker");
  const { m, rows } = managerWith([w]);
  const row = rows.get("worker")!;
  row.restart = { armed: true, recovering: true, policy: { restarts: 3, windowMs: 60_000 } };
  const recovered: string[] = [];
  m.sessionRecovery.recoverManagedSession = (a) => { recovered.push(a.name); };
  const { lines } = await captureAsync(() => m.onAgentExit(row));
  check("G16 a replacement that exits while it is proving readiness neither frees the slot nor starts another recovery",
    rows.has("worker") && recovered.length === 0 && reapLine(lines, "worker") === undefined, { has: rows.has("worker"), recovered });
}
{
  const w = fakeHandle("worker");
  const { m, rows } = managerWith([w]);
  const row = rows.get("worker")!;
  row.restart = { armed: true, policy: { restarts: 3, windowMs: 60_000 } };
  row.terminalizing = true;
  row.stopCause = { kind: "stopped-requested", requester: "local.alice" };
  const recovered: string[] = [];
  m.sessionRecovery.recoverManagedSession = (a) => { recovered.push(a.name); };
  const { lines } = await captureAsync(() => m.onAgentExit(row));
  check("G17 a seat that is being stopped is freed on exit, not restarted, under its stop cause",
    !rows.has("worker") && recovered.length === 0 && /stopped it at local\.alice's request/.test(reapLine(lines, "worker") ?? ""), { recovered, line: reapLine(lines, "worker") });
}

// ── RETIREMENT POOL ────────────────────────────────────────────────────────────────────────────
{
  // Mirrors the manager's RETIREMENT_CONCURRENCY, which is not exported.
  const bound = 8;
  const { m } = managerWith([]);
  const gates = Array.from({ length: bound + 2 }, () => deferred());
  const started: number[] = [];
  let running = 0, peak = 0;
  const runs = gates.map((g, i) => m.withRetirementSlot(async () => {
    started.push(i); running++; peak = Math.max(peak, running);
    try { await g.promise; } finally { running--; }
  }).catch(() => {}));
  await settle();
  check("G18 at most RETIREMENT_CONCURRENCY retirements run at once", started.length === bound && peak === bound, { started: started.length, peak, bound });
  gates[0].reject(new Error("retirement failed"));
  await settle();
  check("G18 …a failing retirement still hands its slot on, and the oldest waiter takes it", started.length === bound + 1 && started[bound] === bound, started);
  gates[1].resolve();
  await settle();
  check("G18 …and waiters start in arrival order", JSON.stringify(started) === JSON.stringify(gates.map((_, i) => i)), started);
  for (const g of gates) g.resolve();
  await Promise.all(runs);
  let fresh = false;
  await m.withRetirementSlot(async () => { fresh = running === 0; });
  check("G18 …and once every run settles a new retirement runs with nothing else holding a slot", fresh, running);
}

// ── MEMBERSHIP GATE ────────────────────────────────────────────────────────────────────────────
{
  const live = fakeHandle("live");
  const ending = fakeHandle("ending");
  const { m, rows } = managerWith([live, ending]);
  rows.get("ending")!.terminalizing = true;
  const pass = m.admitControl(wire("livenkey"));
  pass.release?.();
  const refuse = m.admitControl(wire("endingnkey"));
  check("G19 a live managed caller passes admission", pass.refusal === undefined && typeof pass.release === "function", pass);
  check("G19 …and a terminalizing one is refused at the membership fence, naming why",
    refuse.fence === "membership" && new RegExp(`lifecycle ${uidOf("ending")} is terminalizing; control is refused`).test(refuse.refusal ?? ""), refuse);
}

// ── CHANNEL-FAMILY RETIRE ──────────────────────────────────────────────────────────────────────
{
  const asked: Array<{ verb: string; body: unknown }> = [];
  let reply: unknown = { ok: true, data: { complete: true, channels: ["review.>", "ops"] } };
  const { m } = managerWith([], {
    requestDeliveryAdmin: async (verb: string, body: unknown) => { asked.push({ verb, body }); if (reply instanceof Error) throw reply; return reply; },
  });
  const target = { id: "workernkey", lifecycleUid: uidOf("worker") };
  const full = await m.lifecycleMembershipInventory(target);
  check("G20 a membership inventory naming a channel family is complete and carries the family",
    full.complete === true && JSON.stringify(full.channels) === JSON.stringify(["review.>", "ops"]) && asked[0]?.verb === "lifecycleMemberships"
      && (asked[0].body as { lifecycleUid?: string }).lifecycleUid === uidOf("worker"), { full, asked });
  reply = { ok: true, data: { complete: true, channels: ["review.>", 7] } };
  const malformed = await m.lifecycleMembershipInventory(target);
  reply = { ok: false, error: "delivery is draining" };
  const refused = await m.lifecycleMembershipInventory(target);
  reply = new Error("no responders");
  const thrown = await m.lifecycleMembershipInventory(target);
  check("G20 …a malformed reply is incomplete with a reason, never complete with an empty list",
    malformed.complete === false && malformed.reason === "malformed inventory reply" && malformed.channels.length === 0, malformed);
  check("G20 …a refused or failed request is incomplete and carries the refusal",
    refused.complete === false && refused.reason === "delivery is draining" && thrown.complete === false && /no responders/.test(thrown.reason ?? ""), { refused, thrown });
}

// ── DELEGATED RETIRE (refusal arm) ─────────────────────────────────────────────────────────────
{
  const w = fakeHandle("worker");
  const { m, rows } = managerWith([w]);
  const ret = await m.retireDelegatedAgent("worker", "intent-1");
  check("G22 without host execution a delegated retirement refuses and leaves the seat as it was",
    ret.ok === false && /has no host execution for a delegated user intent; "worker" was not retired/.test(ret.error ?? "") && rows.has("worker") && w.stops.length === 0,
    { ret, stops: w.stops.length });
}

// ── MESH OFFLINE / BACK ────────────────────────────────────────────────────────────────────────
{
  const w = fakeHandle("worker");
  let roster: unknown[] = [];
  let view = "current";
  const { m, rows } = managerWith([w], { getRoster: () => roster, presenceView: () => ({ state: view }) });
  const row = rows.get("worker")!;
  const card = (status: string, uid = row.lifecycleUid) => ({ card: { id: wire(row.id) }, lifecycleUid: uid, status, ts: Date.parse("2026-11-19T08:00:00Z") });
  roster = [card("offline")];
  const off = await captureAsync(() => m.logSeatMeshTransitions());
  const again = await captureAsync(() => m.logSeatMeshTransitions());
  roster = [card("online")];
  const back = await captureAsync(() => m.logSeatMeshTransitions());
  check("G23 a held seat that drops off the mesh gets one line naming its last heartbeat and process state",
    off.lines.length === 1 && off.lines[0].startsWith("seat offline on the mesh: worker (") && off.lines[0].includes("last heartbeat 2026-11-19T08:00:00.000Z; process running"), off.lines);
  check("G23 …the same offline record does not repeat the line", again.lines.length === 0, again.lines);
  check("G23 …and its return gets one line", back.lines.length === 1 && back.lines[0].startsWith("seat back on the mesh: worker ("), back.lines);
  roster = [card("offline", uidOf("older"))];
  const foreign = await captureAsync(() => m.logSeatMeshTransitions());
  view = "stale";
  roster = [card("offline")];
  const stale = await captureAsync(() => m.logSeatMeshTransitions());
  check("G23 …an older incarnation's record speaks for nothing, and a stale view logs nothing",
    foreign.lines.length === 0 && stale.lines.length === 0, { foreign: foreign.lines, stale: stale.lines });
}

/* LEFT OUT, each needing a seam the manager does not take today:
 * - The Windows PTY stop (stopWindowsSeat) is chosen by `process.platform`, which nothing injects.
 * - fenceRetiringAcl needs a broker: `fenceLifecycleAcl` is a module import with no hook.
 * - retireDelegatedAgent past its refusal needs a remote authority's `executeDelegatedUserIntent`.
 * - opPurge needs a broker (`clearSpaceHistory`).
 * - A despawn mid-goal driving the goal's cancel terminal (cancelAgentGoal) needs a goal-writer
 *   context over a real KV: `transitionGoal` and `commitGoalResult` are not reachable through a
 *   plain fake object.
 */

if (failures) {
  console.error(`SEAT-STOP GUARANTEES FAILED ❌  (${checks - failures} passed, ${failures} failed)`);
  process.exit(1);
}
console.log(`SEAT-STOP GUARANTEES OK ✅  (${checks} passed, 0 failed)`);
process.exit(0);
