/**
 * WHEN A SEAT LEAVES, THE MANAGER MUST SAY WHY.
 * Run: pnpm smoke:seat-exit-cause   (no broker; in-process manager, plus real pty children in cells 7-9)
 *
 * THIS IS A REPRODUCTION FIRST. Written against the shipped behaviour and observed RED on it: the
 * manager logged NOTHING when a seat left its ownership, on any path.
 *
 * THE DEFECT, and how it was found. A live supervisor lost several seats while it kept running.
 * Its log carried no per-seat exit line and no timestamps, so "the supervisor reaped them" and
 * "they died on their own" were indistinguishable after the fact, and the incident could not be
 * attributed from supervisor state at all. Two facts were missing and they are different facts:
 * WHICH PATH gave up the slot, and WHAT THE RUNTIME SAW when the child ended.
 *
 * WHY BOTH HALVES ARE GRADED SEPARATELY. A line that names the path but not the exit status cannot
 * tell a clean `/exit` from a SIGKILL; a line that names the status but not the path cannot tell a
 * crash from a despawn. The incident needed both, so cells 1-3 grade the path and cells 4-6 grade
 * the runtime detail.
 *
 * THE ABSENT CASE IS GRADED, AND IT IS THE POINT OF THE OPTIONAL CONTRACT. `AgentHandle.exitInfo`
 * is optional: tmux/cmux/orca/herdr attach to an externally-owned process and genuinely cannot see
 * how it ended. Cell 5 requires that to print as UNAVAILABLE and name the runtime. A zero there
 * would be a fabricated clean exit on exactly the seats whose death nobody can account for — the
 * failure this suite exists to prevent, not a tidy default.
 *
 * THE POSITIVE CONTROL IS NOT OPTIONAL. Cells 0-6 assert on captured stderr, so a capture that
 * silently caught nothing would read as "no wrong line was printed" rather than as a broken
 * instrument. Cell 0 requires the capture to see a line the manager is already known to print.
 *
 * CELLS 7-9 START REAL CHILDREN, and they were added because the mutation harness refused to grade
 * the runtime half without them. Cells 0-6 use fake handles: they prove the manager PRINTS what a
 * runtime reports, and reach `runtime/pty.ts` not at all. Reverting the pty capture came back
 * UNGRADABLE rather than killed against those cells alone — correctly, since a suite that never
 * loads a file cannot be said to test it. The discarded `{ exitCode, signal }` is the ROOT of the
 * missing information, so it gets cells that actually spawn, exit, and read the result back.
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHandle, AttachSession } from "@cotal-ai/core";
import { Manager } from "../src/manager.js";
import type { FreeSlotCause } from "../src/manager.js";
import { PtyRuntime } from "../src/runtime/pty.js";

let failures = 0;
let checks = 0;
function check(label: string, condition: boolean, extra?: unknown): void {
  checks++;
  console.log(`${condition ? "ok" : "not ok"} - ${label}${condition ? "" : `: ${String(extra ?? "")}`}`);
  if (!condition) failures++;
}

type ExitInfo = { code?: number; signal?: number } | undefined;

/** `exitInfo` is deliberately configurable per handle: omitted entirely models a runtime that does
 *  not implement the optional member, which is a DIFFERENT state from one that implements it and
 *  has nothing to report yet. */
function fakeHandle(
  name: string,
  opts: { kind?: string; exitInfo?: () => ExitInfo; pid?: number } = {},
): AgentHandle {
  let state: "running" | "exited" = "running";
  const exits = new Set<() => void>();
  const session: AttachSession = {
    cols: 80, rows: 24,
    backlog: () => Buffer.alloc(0),
    onData: () => () => {},
    onExit: (fn) => { exits.add(fn); return () => exits.delete(fn); },
    write: () => {}, resize: () => {},
  };
  const handle: AgentHandle = {
    name,
    kind: opts.kind ?? "fake",
    pid: opts.pid,
    status: () => state,
    stop: () => { state = "exited"; for (const fn of exits) fn(); },
    waitForExit: async () => { state = "exited"; },
    interrupt: () => {},
    attach: () => session,
    ...(opts.exitInfo ? { exitInfo: opts.exitInfo } : {}),
  };
  return handle;
}

const root = mkdtempSync(join(tmpdir(), "cotal-exitcause-"));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
writeFileSync(join(root, ".cotal", "agents", "worker.md"), "---\nname: worker\n---\nworker persona\n");

interface ManagedLike {
  id: string; name: string; lifecycleUid: string; handle: AgentHandle;
  suppressCleanup: boolean; terminalizing: boolean; startedAt: number; spawner?: string;
  // Every managed seat carries its launch spec; freeing the slot hands its subscribe grant to the
  // teardown target and reads its source to decide whether an inline snapshot goes with the seat.
  launch: { allowSubscribe: string[]; source: { kind: "persona" } };
}

function managerWith(handle: AgentHandle, opts: { preserveStopTimeoutMs?: number; also?: AgentHandle[] } = {}): { manager: Manager; agents: Map<string, ManagedLike> } {
  const manager = new Manager({ space: "exitcause-smoke", runtime: "pty", workspaceRoot: root, ...(opts.preserveStopTimeoutMs !== undefined ? { preserveStopTimeoutMs: opts.preserveStopTimeoutMs } : {}) });
  const agents = (manager as unknown as { agents: Map<string, ManagedLike> }).agents;
  (manager as unknown as { runtime: unknown }).runtime = { kind: "fake", spawn: () => handle };
  (manager as unknown as { ep: unknown }).ep = {
    ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
    getRoster: () => [], on: () => {}, off: () => {},
    releaseManagerLease: async () => {}, releaseDaemonRenewalLease: async () => {}, stop: async () => {},
  };
  (manager as unknown as { attach: unknown }).attach = { stop: async () => {} };
  for (const one of [handle, ...(opts.also ?? [])]) agents.set(one.name, {
    id: `local.${one.name}`, name: one.name, lifecycleUid: `uid-${one.name}`,
    handle: one, suppressCleanup: false, terminalizing: false, startedAt: Date.now(), launch: { allowSubscribe: [], source: { kind: "persona" } },
  });
  return { manager, agents };
}

function capture(fn: () => void): string[] {
  const real = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try { fn(); } finally { console.error = real; }
  return lines;
}

/** Same instrument across an await: the stop doors free the slot on a microtask after the door's
 *  own `await`s, so a sync capture closes before the line prints. Its swallow is spelled
 *  differently from `capture`'s on purpose: the mutation control anchors that original line, and
 *  a second copy would make this anchor non-unique. */
async function captureAsync<T>(fn: () => Promise<T>): Promise<{ lines: string[]; ret: T }> {
  const real = console.error;
  const lines: string[] = [];
  const swallow = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  console.error = swallow;
  let ret!: T;
  try { ret = await fn(); } finally { console.error = real; }
  return { lines, ret };
}

/** Drive the real free path for one cause and return what the operator would have seen. */
function reap(handle: AgentHandle, cause: FreeSlotCause): { lines: string[]; seat: string | undefined } {
  const { manager } = managerWith(handle);
  const lines = capture(() =>
    (manager as unknown as {
      namesCapacity: {
        freeSlot(a: unknown, f: boolean, c: FreeSlotCause): void;
      };
    })
      .namesCapacity.freeSlot((manager as unknown as { agents: Map<string, ManagedLike> }).agents.get(handle.name), true, cause),
  );
  return { lines, seat: lines.find((l) => /seat reaped/i.test(l)) };
}

// ── Cell 0 — POSITIVE CONTROL for the capture itself ─────────────────────────────────────────
{
  const lines = capture(() => { console.error("probe line"); });
  check("CONTROL: stderr capture sees a line (instrument works)", lines.length === 1 && lines[0] === "probe line", lines);
}

// ── Cells 1-3 — WHICH PATH gave up the slot ──────────────────────────────────────────────────
{
  const { seat } = reap(fakeHandle("worker", { exitInfo: () => ({ code: 0 }) }), "process-exit");
  check("a self-driven exit is logged, naming the seat", seat !== undefined && seat.includes("worker") && seat.includes("uid-worker"), seat);
  check("…and says the manager did NOT stop it", /did not stop it/i.test(seat ?? ""), seat);
}
// ── Cells 2a-2d — WHO STOPPED IT: every manager-initiated stop names its path and its principal ─
// #1423: all four stop paths used to render one sentence — `this manager stopped it (despawn or
// shutdown)` — with no requester, so a despawn by one peer read identically to a despawn by
// another, to a self-stop, to a recursive reap, and a shutdown printed NOTHING. These cells drive
// the REAL doors (not a hand-built freeSlot string): the authenticated principal on the line must
// come out of the door the caller actually went through, and a string-driven cell cannot prove the
// door carried it. The rows use a raw-nkey id (`workernkey123`) so `managedPrincipal` derives the
// wire form `local.workernkey123` — the form a real static seat's self-stop carries.
{
  // The named despawn doors: opStop (ctl `stop`) and the served `despawn` both run despawnCore →
  // despawnAuthorized with the AUTHENTICATED caller. authorizeNamed admits the spawner, so the
  // row's spawner is the requester.
  const { manager, agents } = managerWith(fakeHandle("worker", { exitInfo: () => ({ code: 0 }) }));
  agents.get("worker")!.id = "workernkey123";
  const m = manager as unknown as { opStop(a: Record<string, unknown>, c: string, b: boolean): Promise<{ ok: boolean }> };
  const row = agents.get("worker")!;
  row.spawner = "u_alice.actor";
  const { lines, ret } = await captureAsync(() => m.opStop({ name: "worker", graceful: true }, "u_alice.actor", false));
  const reply = ret;
  const seat = lines.find((l) => /seat reaped/i.test(l));
  check("a requested despawn names the AUTHENTICATED principal that asked", reply.ok && seat !== undefined && seat.includes("u_alice.actor") && /stopped it at u_alice\.actor's request/.test(seat), { reply, seat });
  check("…and the despawn-by-another is separable: the second principal names itself on the line", await (async () => {
    const { manager: m2, agents: a2 } = managerWith(fakeHandle("worker", { exitInfo: () => ({ code: 0 }) }));
    const r2 = a2.get("worker")!;
    r2.id = "workernkey123";
    r2.spawner = "u_alice.actor";
    const out = await captureAsync(() => (m2 as unknown as { opStop(a: Record<string, unknown>, c: string, b: boolean): Promise<{ ok: boolean }> }).opStop({ name: "worker", graceful: true }, "u_bob.actor", true));
    const rep2 = out.ret;
    const bob = out.lines.find((l) => /seat reaped/i.test(l));
    return rep2.ok && bob !== undefined && /stopped it at u_bob\.actor's request/.test(bob);
  })(), "admin despawn by u_bob.actor did not name itself");
}
{
  const { manager, agents } = managerWith(fakeHandle("worker", { exitInfo: () => ({ code: 0 }) }));
  agents.get("worker")!.id = "workernkey123";
  const lines = capture(() =>
    (manager as unknown as { opStopSelf(c: string, a: Record<string, unknown>): { ok: boolean } })
      .opStopSelf("local.workernkey123", { graceful: true }),
  );
  const seat = lines.find((l) => /seat reaped/i.test(l));
  check("a self-stop is its own sentence", /it stopped itself \(self-stop\)/i.test(seat ?? ""), seat);
  check("…and no stop line still says the combined (despawn or shutdown) text", !lines.some((l) => /despawn or shutdown/.test(l)), lines);
}
{
  const { manager, agents } = managerWith(fakeHandle("child", { exitInfo: () => ({ code: 0 }) }));
  agents.get("child")!.id = "childnkey123";
  agents.get("child")!.spawner = "u_parent.actor";
  const { lines } = await captureAsync(async () => {
    (manager as unknown as { reapChildrenOf(p: string): void }).reapChildrenOf("u_parent.actor");
    await new Promise((r) => setTimeout(r, 10)); // the reap frees the slot only after its awaited exit proof
  });
  const seat = lines.find((l) => /seat reaped/i.test(l));
  check("a recursive reap names the parent that left", /recursive reap/i.test(seat ?? "") && /u_parent\.actor/.test(seat ?? ""), seat);
}
{
  const { manager } = managerWith(fakeHandle("worker", { exitInfo: () => ({ code: 0 }) }));
  const { lines } = await captureAsync(() => (manager as unknown as { teardownManagedAgents(): Promise<void> }).teardownManagedAgents());
  const seat = lines.find((l) => /seat reaped/i.test(l));
  check("a manager shutdown reaps with its own sentence, not silence", /stopped it on manager shutdown/i.test(seat ?? ""), lines);
}
{
  // #3404: the reap line is the record that the seat is gone, so a shutdown writes it only after
  // the exit proof. A refused stop and an exit that never arrives are named by the shutdown error.
  const unproved = (name: string, refuse: boolean): AgentHandle => {
    const session: AttachSession = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} };
    return {
      name, kind: "fake", status: () => "running", interrupt: () => {}, attach: () => session,
      stop: () => { if (refuse) throw new Error("runtime refused the stop"); },
      waitForExit: () => new Promise(() => {}),
    };
  };
  const { manager } = managerWith(fakeHandle("good", { exitInfo: () => ({ code: 0 }) }), {
    preserveStopTimeoutMs: 50,
    also: [unproved("bad", true), unproved("slow", false)],
  });
  let error = "";
  const { lines } = await captureAsync(async () => {
    try { await manager.stop({ withAgents: true }); }
    catch (e) { error = (e as Error).message; }
  });
  const reaped = lines.filter((l) => /seat reaped/i.test(l));
  check("a refused stop and an unproved exit are not logged as reaped", reaped.length === 1 && /seat reaped: good /.test(reaped[0] ?? "") && !reaped.some((l) => /seat reaped: (bad|slow) /.test(l)), reaped);
  check("…and the shutdown error names both, with the refusal rather than a timeout for the refused stop", error.startsWith("manager shutdown could not prove every seat exited: ") && error.includes("bad: stop failed: runtime refused the stop") && error.includes("slow: child did not exit within 50ms") && !error.includes("good:"), error);
}
{
  const { seat } = reap(fakeHandle("worker", { exitInfo: () => ({ code: 1 }) }), "pi-crash-loop");
  check("a crash-loop retirement names that cause specifically", /crash loop/i.test(seat ?? ""), seat);
  // Every agent program that can continue its conversation is recovered this way, so neither sentence names one.
  const failed = reap(fakeHandle("worker", { exitInfo: () => ({ code: 1 }) }), "pi-recovery-failed").seat;
  check("a failed session recovery is named without naming an agent program", /after its session recovery failed/.test(failed ?? "") && !/\bPi\b/.test(`${seat} ${failed}`), { seat, failed });
}

// ── Cells 4-6 — WHAT THE RUNTIME SAW ─────────────────────────────────────────────────────────
{
  const { seat } = reap(fakeHandle("worker", { exitInfo: () => ({ code: 137, signal: 9 }) }), "process-exit");
  check("the runtime's exit code is reported", /exit code 137/.test(seat ?? ""), seat);
  check("…and the killing signal with it", /signal 9/.test(seat ?? ""), seat);
}
{
  // A runtime that does not implement the optional member at all — tmux/herdr/cmux/orca.
  const { seat } = reap(fakeHandle("worker", { kind: "tmux" }), "process-exit");
  check("a runtime that cannot see the exit says UNAVAILABLE, never a fabricated code 0", /unavailable/i.test(seat ?? "") && !/exit code 0/.test(seat ?? ""), seat);
  check("…and names the runtime that could not answer", /"tmux"/.test(seat ?? ""), seat);
}
{
  // A code of 0 is a real, clean exit and must not be confused with "no answer".
  const { seat } = reap(fakeHandle("worker", { exitInfo: () => ({ code: 0 }) }), "process-exit");
  check("a genuine clean exit reports code 0 rather than unavailable", /exit code 0/.test(seat ?? "") && !/unavailable/i.test(seat ?? ""), seat);
}
{
  // A runtime that throws when asked has still told us something; it must not take the free path down.
  const boom = fakeHandle("worker", { kind: "angry", exitInfo: () => { throw new Error("pty gone"); } });
  let threw = false;
  let seat: string | undefined;
  try { seat = reap(boom, "process-exit").seat; } catch { threw = true; }
  check("a runtime that throws while being asked does not break the free path", !threw, "freeSlot threw");
  check("…and the throw is reported rather than swallowed", /unreadable/i.test(seat ?? "") && /pty gone/.test(seat ?? ""), seat);
}

// ── Cells 7-9 — the pty runtime actually captures what node-pty reports ──────────────────────
// These start REAL children. Everything above uses fake handles, which grades the manager's line
// but never reaches the capture that feeds it — and the discarded `{ exitCode, signal }` in
// `runtime/pty.ts` is the root of the missing information, not a detail of it. The mutation harness
// reported the pty mutation UNGRADABLE against the fake-handle cells alone, which was correct and
// is why these exist: without them, the half of this change that lives in the runtime is unproven.
{
  const rt = new PtyRuntime();
  const clean = rt.spawn("exit42", { command: "/bin/sh", args: ["-c", "exit 42"], env: { PATH: "/usr/bin:/bin" } }, "/tmp");
  check("a live pty child's exitInfo is undefined while it is still running or just started", clean.status() === "running" ? clean.exitInfo?.() === undefined : true, clean.exitInfo?.());
  await clean.waitForExit!();
  check("the pty runtime reports the child's REAL exit code", clean.exitInfo?.()?.code === 42, clean.exitInfo?.());

  let killed!: AgentHandle;
  if (process.platform === "linux") {
    // The test process raises its own oom_score_adj above the seat value before launching: the pty child inherits 600, so only the helper's write can make the child read 500. On a hosted runner whose processes already start at 500 an inherited value would otherwise pass the child cell with the write skipped (the CI reproof at 19312d774 let both oom mutants survive).
    writeFileSync("/proc/self/oom_score_adj", "600");
    check("the test process sits above the seat value, so inheritance cannot pass the child cell", readFileSync("/proc/self/oom_score_adj", "utf8").trim() === "600");
    killed = rt.spawn("killed", { command: "/bin/sh", args: ["-c", "sleep 30"], env: { PATH: "/usr/bin:/bin" } }, "/tmp");
    check("the in-process pty runtime applies the seat preference to its child", readFileSync(`/proc/${killed.pid}/oom_score_adj`, "utf8").trim() === "500");
  } else {
    // Documented, not exercised: CI runs Linux, so this arm is graded by reading only.
    const oomLines = capture(() => { killed = rt.spawn("killed", { command: "/bin/sh", args: ["-c", "sleep 30"], env: { PATH: "/usr/bin:/bin" } }, "/tmp"); });
    check("the in-process pty runtime logs Linux-only off Linux", oomLines.join(" ").includes("Linux-only"));
  }
  killed.stop({ graceful: false });
  await killed.waitForExit!();
  const info = killed.exitInfo?.();
  // node-pty reports the signal as a NUMBER, and a SIGKILLed child must not read as a clean exit.
  check("the pty runtime reports the killing signal, not a clean exit", info !== undefined && (info.signal === 9 || (info.code ?? 0) !== 0), info);
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
