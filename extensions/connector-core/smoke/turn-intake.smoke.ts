/**
 * THE SEAT SIDE OF THE TURN RELAY, at the MeshAgent.
 *
 * The seat pulls `turn-pending` under its own self reach when its manager's turn notice arrives
 * (SPEC 14.3), when it arms, and after a reconnect, surfaces the
 * payload into host context, and yields — explicitly through `yieldTurn`, or implicitly when the
 * host turn ends (the working→idle presence transition every adapter funnels through
 * `setStatus`). The load-bearing properties, one block each:
 *
 *   1. A pull that finds fresh turns buffers them, asks for ONE wake, and counts them as
 *      directed-strength in `pendingWake` — and the surface is TWO-PHASE: `peekPendingTurns` is
 *      pure (a lost frame costs nothing) and only `commitSurfacedTurns` arms anything.
 *   2. The pull is the reconciler: a turn gone from `turn-pending` was settled elsewhere
 *      (deadline, another yield path) and is dropped. A yield for it records nothing: it asks the
 *      manager once how the turn ended, and is refused with that.
 *   3. The working→idle boundary yields `done` for every SURFACED turn — ending the host turn IS
 *      the done signal — and sends no pull of its own: the manager's notice brings the next turn.
 *   4. An UNSURFACED turn never auto-yields: a payload the model never saw is not "done".
 *   5. `yieldTurn` targets the oldest surfaced turn, validates a handoff's addressee, and a
 *      manager-refused yield leaves the entry for the reconciler instead of dropping it locally.
 *
 * Blocks 1–9 swap the endpoint for a scripted stub (the `manager-invoke-verdict` pattern);
 * block 10 connects to an owned throwaway nats-server to verify that only a manager-launched seat
 * (`COTAL_MANAGER_INSTANCE`) arms the relay. Run: pnpm smoke:turn-intake
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CotalEndpoint,
  createSpaceAuth,
  delegatedSeatCommand,
  mintCreds,
  newIdentity,
  isReachable,
  mintLifecycleUid,
  parseAgentFileSource,
  provisionAgentDurables,
  serverConfig,
  setupSpaceStreams,
  type DelegatedSeatLaunch,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import { assertEphemeralBroker, scrubAmbientBrokerEnv } from "../../../packages/core/smoke/_ephemeral-only.js";
import * as connectorCoreRoot from "../src/index.js";
import { CONNECT_GRACE_MS, MeshAgent } from "../src/agent.js";
import { TURN_PULL_RETRY_MS } from "../src/turn-poll.js";
import { cotalToolSpecs } from "../src/tool-specs.js";
import { configFromEnv, type AgentConfig } from "../src/config.js";
import { launchEnv } from "../src/launch.js";

scrubAmbientBrokerEnv();

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const tick = () => new Promise((r) => setTimeout(r, 25));

const cfg: AgentConfig = {
  space: "smoke", name: "seat", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  managerInstanceId: "m".repeat(26),
  subscribe: [], allowSubscribe: [], allowPublish: [],
};

interface Invoke { command: string; args: unknown; opts: unknown }
type PendingTurnRow = { goalId: string; payload: string; acceptedAt: number; deadlineAt: number; once?: true };

/** One agent over a scripted endpoint: `pending` is what the next `turn-pending` serves, `yields`
 *  records every `turn-yield`, and `yieldReply` scripts its verdict. */
const rig = () => {
  const a = new MeshAgent(cfg);
  const invokes: Invoke[] = [];
  const state = {
    pending: [] as PendingTurnRow[],
    yieldReply: { ok: true as boolean, error: undefined as string | undefined },
    yields: [] as Record<string, unknown>[],
    /** Holds the answers to yields until it resolves. */
    yieldHeld: undefined as Promise<void> | undefined,
    /** Endings the manager names for turns that are over. A turn in neither list is `not-found`. */
    ended: new Map<string, string>(),
    /** Every adapter swallows a presence-write failure, so the suite has to be able to cause one. */
    failStatusWrite: false,
    /** What the endpoint refuses the next pull with (undefined = it serves). */
    pullRefusal: undefined as string | undefined,
    /** Whether the scripted manager says it sends turn notices; one from before them does not. */
    notices: true,
  };
  (a as unknown as { ep: unknown }).ep = {
    principal: { owner: "local", actor: "seat" },
    setStatus: async () => { if (state.failStatusWrite) throw new Error("presence write failed"); },
    setActivity: async () => {},
    // `setStatus` clears any standing condition on the way into `working`, so the double has to
    // answer it or every block that drives a turn boundary dies on a missing method rather than
    // on the property it is testing.
    setCondition: async () => {},
    invokeService: async (_ep: string, command: string, args: unknown, opts: unknown) => {
      invokes.push({ command, args, opts });
      if (command === "turn-pending") {
        if (state.pullRefusal !== undefined) return { reply: { ok: false, error: { message: state.pullRefusal } } };
        return { reply: { ok: true, data: { turns: [...state.pending], ...(state.notices ? { notices: true } : {}) } } };
      }
      if (command === "turn-yield") {
        state.yields.push(args as Record<string, unknown>);
        await state.yieldHeld;
        if (!state.yieldReply.ok) return { reply: { ok: false, error: { message: state.yieldReply.error ?? "refused" } } };
        const named = String((args as { goalId?: unknown }).goalId);
        if (state.ended.has(named)) return { reply: { ok: true, data: { goalId: named, state: state.ended.get(named) } } };
        if (!state.pending.some((t) => t.goalId === named)) return { reply: { ok: false, error: { code: "not-found", message: `no pending turn "${named}" on this manager` } } };
        // The manager settles it: it stops being pending from the plane's point of view.
        state.pending = state.pending.filter((t) => t.goalId !== (args as { goalId?: unknown }).goalId);
        return { reply: { ok: true, data: { goalId: (args as { goalId?: unknown }).goalId, state: "succeeded" } } };
      }
      if (command === "turn-unconfirmed") return { reply: { ok: true, data: {} } };
      return { reply: { ok: false, error: { message: `unscripted command ${command}` } } };
    },
  };
  (a as unknown as { _connected: boolean })._connected = true;
  let wakes = 0;
  a.on("wake", () => { wakes += 1; });
  const poll = () => (a as unknown as { pollTurns(): Promise<void> }).pollTurns();
  return { a, invokes, state, poll, wakes: () => wakes };
};
const row = (goalId: string, context: string, acceptedAt = Date.now()): PendingTurnRow => ({
  goalId, payload: JSON.stringify({ run: "r1", step: "/turn#0", context, noticeIds: [] }),
  acceptedAt, deadlineAt: acceptedAt + 300_000,
});

// ── 1) the pull buffers, wakes once, and the surface is two-phase ─────────────────────────────
{
  console.log("1 — the pull buffers fresh turns, wakes, and peek/commit is two-phase");
  const { a, state, poll, wakes } = rig();
  state.pending = [row("g1", "review the diff in wt-1")];
  await poll();
  check("a fresh turn asks for exactly one wake", wakes() === 1, wakes());
  check("an unsurfaced turn counts as directed-strength in pendingWake", a.pendingWake() === 1, a.pendingWake());
  const peek = a.peekPendingTurns();
  check("the peek renders the payload's context and names the goal",
    peek !== undefined && peek.text.includes("review the diff in wt-1") && peek.goalIds.length === 1 && peek.goalIds[0] === "g1",
    peek?.text?.slice(0, 120));
  check("peeking commits nothing: a second peek still returns the turn", a.peekPendingTurns() !== undefined);
  a.commitSurfacedTurns(["g1"]);
  check("committing the surface consumes the peek and the wake count", a.peekPendingTurns() === undefined && a.pendingWake() === 0);
  await poll();
  check("a surfaced-but-unyielded turn stays active across polls (it is still pending on the plane)",
    (await a.yieldTurn("done")).ok === true);
}

// ── 2) the poll is the reconciler ─────────────────────────────────────────────────────────────
{
  console.log("2 — a turn settled elsewhere vanishes from the pull and is dropped, and a yield for it records nothing");
  const { a, state, poll } = rig();
  state.pending = [row("g2", "work")];
  await poll();
  a.commitSurfacedTurns(["g2"]);
  state.pending = []; // the deadline (or another yield path) settled it on the plane
  await poll();
  const r = await a.yieldTurn("done");
  check("the dropped turn is not yieldable: the refusal names its settlement", r.ok === false && String(r.error).includes('turn "g2" was already settled by the run (deadline '), r.error);

  // A pull says that a turn is over and not how. The manager says it to the yield.
  const over = async (id: string, state2: string | undefined, shown = true, late: { status: "done" | "handoff"; to?: string } = { status: "done" }) => {
    state.pending = [row(id, "work")];
    await poll();
    if (shown) a.commitSurfacedTurns([id]);
    state.pending = [];
    if (state2 !== undefined) state.ended.set(id, state2);
    await poll();
    return a.yieldTurn(late.status, { turn: id, to: late.to });
  };
  const sent = (id: string) => state.yields.filter((y) => y.goalId === id).length;
  const withdrawn = await over("g2b", "cancelled");
  check("a turn the run withdrew before its deadline is refused with that reason",
    withdrawn.ok === false && /^turn "g2b" was withdrawn by the run \(deadline [^)]+\): the run was cancelled or stopped waiting for it, so this yield was not recorded$/.test(String(withdrawn.error)), withdrawn);
  const again = await a.yieldTurn("done", { turn: "g2b" });
  const bare = await a.yieldTurn("done");
  check("the manager is asked once, and a later yield hears the same reason", again.error === withdrawn.error && bare.error === withdrawn.error && sent("g2b") === 1, { again, bare, sent: sent("g2b") });
  const failed = await over("g2c", "failed");
  check("another ending is named by its state", failed.ok === false && String(failed.error).includes('turn "g2c" was already settled by the run as failed (deadline '), failed);
  // `succeeded` names no result: it may be another yield's, or a question's answer.
  const recorded = await over("g2d", "succeeded", true, { status: "handoff", to: "bob" });
  const recordedAgain = await a.yieldTurn("done", { turn: "g2d" });
  check("a turn that has a result refuses another one", recorded.ok === false && sent("g2d") === 1 && recordedAgain.error === recorded.error
    && /^turn "g2d" already has a result on record \(deadline [^)]+\), so this yield was not recorded$/.test(String(recorded.error)), { recorded, recordedAgain });
  const unseen = await over("g2e", "cancelled", false);
  check("a turn the session was never shown is not yielded to the manager", unseen.ok === false && sent("g2e") === 0 && String(unseen.error).includes('turn "g2e" was already settled by the run (deadline '), unseen);

  // Asked at most once, whatever came back: no answer, or one that is still under way.
  const forgotten = await over("g2g", undefined);
  await a.yieldTurn("done", { turn: "g2g" });
  check("a manager that forgot the turn is not asked again", forgotten.ok === false && sent("g2g") === 1, { forgotten, sent: sent("g2g") });
  let answer = () => {};
  state.yieldHeld = new Promise((resolve) => { answer = resolve; });
  const one = over("g2h", "succeeded");
  while (sent("g2h") === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const two = a.yieldTurn("blocked", { turn: "g2h", note: "no" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  answer();
  state.yieldHeld = undefined;
  const both = await Promise.all([one, two]);
  check("of two yields at once neither is recorded, and the manager is asked once", both.every((x) => x.ok === false) && sent("g2h") === 1, { both, sent: sent("g2h") });

  // A yield under way when a pull drops the turn: its answer is the seat's own result, and a later one leaves it.
  state.pending = [row("g2i", "work")];
  await poll();
  a.commitSurfacedTurns(["g2i"]);
  state.yieldHeld = new Promise((resolve) => { answer = resolve; });
  const own = a.yieldTurn("done", { turn: "g2i" });
  while (sent("g2i") === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const kept = state.pending;
  state.pending = [];
  await poll();
  state.pending = kept;
  const other = a.yieldTurn("handoff", { turn: "g2i", to: "bob" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  state.ended.set("g2i", "succeeded");
  answer();
  state.yieldHeld = undefined;
  const [ownReply, otherReply] = await Promise.all([own, other]);
  check("a yield whose turn a pull dropped meanwhile is the recorded one, and the one after it is told so", ownReply.ok === true
    && sent("g2i") === 2 && otherReply.ok === false && String(otherReply.error).includes('turn "g2i" was already yielded done by this seat'), { ownReply, otherReply });

  state.pending = [row("g2j", "work")];
  await poll();
  a.commitSurfacedTurns(["g2j"]);
  state.pending = [];
  state.ended.set("g2j", "cancelled");
  await poll();
  await over("g2k", "failed");
  const older = await a.yieldTurn("done", { turn: "g2j" });
  const newest = await a.yieldTurn("done");
  check("asking about an older turn leaves the newest one the newest", String(older.error).startsWith('turn "g2j" was withdrawn') && sent("g2j") === 1
    && String(newest.error).startsWith('turn "g2k" '), { older, newest });

  // The same reason reaches a yield that finds the ending before a pull does.
  state.pending = [row("g2f", "work")];
  await poll();
  a.commitSurfacedTurns(["g2f"]);
  state.ended.set("g2f", "cancelled");
  const first = await a.yieldTurn("done");
  check("a yield that arrives before the pull names the same reason", first.ok === false && String(first.error).startsWith('turn "g2f" was withdrawn by the run (deadline '), first);
}

// ── 3) the working→idle boundary IS the done signal ───────────────────────────────────────────
{
  console.log("3 — ending the host turn auto-yields done for every surfaced turn and sends no pull of its own");
  const { a, state, poll, invokes } = rig();
  state.pending = [row("g3", "work")];
  await poll();
  a.commitSurfacedTurns(["g3"]);
  await a.setStatus("working");
  const invokesBefore = invokes.length;
  await a.setStatus("idle");
  await tick();
  check("the boundary yields done for the surfaced turn",
    state.yields.some((y) => y.goalId === "g3" && y.status === "done"), JSON.stringify(state.yields));
  check("the yield rides the seat's own self reach",
    (invokes.find((i) => i.command === "turn-yield")?.opts as { target?: { mode?: string } })?.target?.mode === "self",
    JSON.stringify(invokes.find((i) => i.command === "turn-yield")?.opts));
  check("the boundary sends no pull: the manager's notice for the yield brings the next turn", !invokes.slice(invokesBefore).some((i) => i.command === "turn-pending"));
  // A worker that yields after its session turn ended, as one does after a reminder, is told the
  // turn already settled as done rather than that it never held one.
  const yieldTool = cotalToolSpecs(cfg, "smoke").find((s) => s.name === "cotal_yield")!;
  const late = await yieldTool.run(a, cfg, { status: "done", note: "claim", turn: "g3" });
  const lateBare = await yieldTool.run(a, cfg, { status: "done", note: "claim" });
  check("a yield after the turn end yielded done says the turn already settled, by id and without one",
    late.isError === true && late.text === 'Couldn\'t yield: turn "g3" was already yielded done by this seat (ending a session turn yields done), so this yield was not recorded'
      && lateBare.text === late.text && state.yields.filter((y) => y.goalId === "g3").length === 1,
    { late: late.text, lateBare: lateBare.text, yields: state.yields });
  check("waiting is not a boundary: a blocked seat yields nothing", await (async () => {
    state.pending = [row("g3b", "more")];
    await poll();
    a.commitSurfacedTurns(["g3b"]);
    await a.setStatus("working");
    await a.setStatus("waiting");
    await tick();
    return !state.yields.some((y) => y.goalId === "g3b");
  })(), JSON.stringify(state.yields));

  // A failed turn is an ending, also for a seat that then waits to try its messages again.
  for (const [goalId, status] of [["g3f", "idle"], ["g3w", "waiting"]] as const) {
    state.pending = [row(goalId, "refused by the provider")];
    await poll();
    a.commitSurfacedTurns([goalId]);
    await a.setStatus("working");
    await a.setStatus(status, undefined, "The model provider refused the sign-in (401).");
    await tick();
    check(`a failed turn that ends ${status} yields blocked with the reason`,
      state.yields.some((y) => y.goalId === goalId && y.status === "blocked" && y.note === "The model provider refused the sign-in (401)."), JSON.stringify(state.yields));
  }

  // A SESSION RESTART IS NOT AN ENDING. Claude Code fires `SessionStart` on compact, clear and
  // resume, and an auto-compaction lands in the middle of a long turn: routed through `setStatus`
  // the seat published `done` for work the model was still doing, and the run moved on.
  check("a lifecycle idle mid-turn yields nothing: a compaction is not a turn ending", await (async () => {
    state.pending = [row("g3c", "long work")];
    await poll();
    a.commitSurfacedTurns(["g3c"]);
    await a.setStatus("working");
    await a.resetStatus("idle");
    await tick();
    return !state.yields.some((y) => y.goalId === "g3c");
  })(), JSON.stringify(state.yields));
  check("and it still moved presence, so the row is not stale", a.status === "idle", a.status);
  // The real ending after it still yields, so the lifecycle path did not disarm the boundary.
  await a.setStatus("working");
  await a.setStatus("idle");
  await tick();
  check("the real ending after a compaction still yields done",
    state.yields.some((y) => y.goalId === "g3c" && y.status === "done"), JSON.stringify(state.yields));

  // The presence WRITE can fail; the transition still happened. Every adapter swallows that write,
  // so assigning the status before it left `_status` idle with no boundary run, and the next real
  // ending saw no transition at all.
  check("a failed presence write does not swallow the boundary", await (async () => {
    const r = rig();
    r.state.pending = [row("g3d", "work")];
    await r.poll();
    r.a.commitSurfacedTurns(["g3d"]);
    await r.a.setStatus("working");
    r.state.failStatusWrite = true;
    await r.a.setStatus("idle").catch(() => undefined);
    r.state.failStatusWrite = false;
    await tick();
    return r.state.yields.some((y) => y.goalId === "g3d" && y.status === "done");
  })(), "the yield after a failed presence write");
}

// A public status update is not the host's terminal, including when it writes idle.
{
  const { a, state, poll } = rig();
  state.pending = [row("presence-only", "still working")];
  await poll();
  a.commitSurfacedTurns(["presence-only"]);
  await a.setStatus("working");
  const status = cotalToolSpecs(cfg, "smoke").find((s) => s.name === "cotal_status")!;
  await status.run(a, cfg, { status: "idle", activity: "work continues" });
  await tick();
  check("the public status tool updates presence without yielding the active goal",
    a.status === "idle" && state.yields.length === 0, state.yields);
  await a.setStatus("idle");
  await tick();
  check("the real host completion after a presence-only idle still yields done",
    state.yields.length === 1 && state.yields[0]?.goalId === "presence-only" && state.yields[0]?.status === "done",
    state.yields);
}

// A Codex server request is answered within the native turn. Its waiting presence must not
// replace the host's turn accounting, even when no later tool restores working presence.
{
  const { a, state, poll } = rig();
  state.pending = [row("answered-request", "work")];
  await poll();
  a.commitSurfacedTurns(["answered-request"]);
  await a.setStatus("working");
  await a.resetStatus("waiting", "item/tool/requestUserInput");
  await a.setStatus("idle");
  await tick();
  check("a completed host turn after presence-only waiting yields done without another working item",
    state.yields.length === 1 && state.yields[0]?.goalId === "answered-request" && state.yields[0]?.status === "done",
    state.yields);
}
for (const status of ["blocked", "handoff"] as const) {
  const { a, state, poll } = rig();
  state.pending = [row("explicit-" + status, "work")];
  await poll();
  a.commitSurfacedTurns(["explicit-" + status]);
  await a.setStatus("working");
  await a.resetStatus("waiting", "item/tool/requestUserInput");
  await a.yieldTurn(status, status === "handoff" ? { to: "reviewer" } : { note: "cannot progress" });
  await a.setStatus("idle");
  await tick();
  check(`an explicit ${status} survives the completed host turn after presence-only waiting`,
    state.yields.length === 1 && state.yields[0]?.status === status, state.yields);
}

// ── 3b) a turn shown to one conversation of several ends with that conversation's turn ────────
{
  console.log("3b — a turn shown to one of a seat's conversations ends with that conversation's turn alone");
  const { a, state, poll } = rig();
  const apart = async (goalId: string, more: Record<string, unknown> = {}): Promise<void> => {
    const turn = row(goalId, "work");
    state.pending = [{ ...turn, payload: JSON.stringify({ ...JSON.parse(turn.payload) as object, ...more }) }];
    await poll();
    a.commitSurfacedTurns([goalId], { endsApart: true });
  };
  const yielded = (goalId: string) => state.yields.filter((y) => y.goalId === goalId).map((y) => `${String(y.status)}:${String(y.note ?? "")}`).join();
  await apart("apart-1");
  await a.setStatus("working");
  await a.setStatus("idle");
  await tick();
  check("the seat going idle leaves it running", yielded("apart-1") === "", state.yields);
  a.endRunTurns(["apart-1"]);
  await tick();
  check("the end of its own turn yields done", yielded("apart-1") === "done:", state.yields);
  await apart("apart-2");
  a.endRunTurns(["another"]);
  await tick();
  check("the end of another turn does not end it", yielded("apart-2") === "", state.yields);
  a.endRunTurns(["apart-2"], "The model provider refused the sign-in (401).");
  await tick();
  check("an end that failed yields blocked with the reason", yielded("apart-2") === "blocked:The model provider refused the sign-in (401).", state.yields);
  await apart("apart-3", { ask: { token: "t", schema: {}, attempt: 1, attempts: 2 } });
  a.endRunTurns(["apart-3"]);
  await tick();
  check("an open ask is not ended as done", yielded("apart-3") === "", state.yields);
  state.pending = [row("apart-4", "work")];
  await poll();
  a.endRunTurns(["apart-4"]);
  await tick();
  check("a turn that was never shown is not ended", yielded("apart-4") === "" && a.peekPendingTurns()?.goalIds.join() === "apart-4", state.yields);
}

// ── 3c) a status written late ends the turns it names ─────────────────────────────────────────
{
  console.log("3c — a status written late ends the turns that were shown when it was reached");
  const { a, state, poll } = rig();
  await a.setStatus("working");
  const before = a.shownTurns();
  state.pending = [row("since", "work")];
  await poll();
  a.commitSurfacedTurns(["since"]);
  await a.setStatus("idle", undefined, "The turn failed.", before);
  await tick();
  check("a turn shown since then goes on", state.yields.length === 0 && a.shownTurns().join() === "since", state.yields);
}

// ── 3d) a host turn that ends while the mesh connection is away ───────────────────────────────
{
  console.log("3d — a host turn that ends while the connection is away ends its run turn once it is back");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A seat that works on the run turn it was shown. Its endpoint is the real one: `link` lets it report its connection. */
  const seat = async (goalId: string, begun = true) => {
    const a = new MeshAgent(cfg);
    const state = { pending: [row(goalId, "work")], yields: [] as string[], shows: "", lose: 0, faults: 0, limitedUntil: 0, pulls: 0 };
    const { ep, turns } = a as unknown as { ep: { emit(event: string, data: unknown): void }; turns: { turnNoticeArmed: boolean } };
    Object.assign(ep, {
      setStatus: async (status: string) => { state.shows = status; },
      setCondition: async () => {},
      invokeService: async (_ep: string, command: string, args: { goalId?: string; status?: string; to?: string; note?: string }) => {
        if (command === "turn-pending") state.pulls += 1;
        const refuse = (code: string) => ({ reply: { ok: false, error: { code, message: "not now" } } });
        if (Date.now() < state.limitedUntil) return refuse("resource-exhausted");
        if (command === "turn-yield" && state.faults > 0) { state.faults -= 1; return refuse("internal"); }
        // The manager's input schema takes no empty `to`.
        if (args?.to === "") return { reply: { ok: false, error: { code: "bad-request", message: "args.to is too short" } } };
        // The manager lists no turn past its deadline.
        if (command === "turn-pending") return { reply: { ok: true, data: { turns: state.pending.filter((t) => (t.deadlineAt ?? Infinity) > Date.now()), notices: true } } };
        if (state.lose-- > 0) throw new Error("the connection closed");
        if (!state.pending.some((t) => t.goalId === args.goalId)) return { reply: { ok: true, data: { goalId: args.goalId, state: "cancelled" } } };
        state.yields.push([args.goalId, args.status, args.note].filter(Boolean).join(" "));
        state.pending = state.pending.filter((t) => t.goalId !== args.goalId);
        return { reply: { ok: true, data: { goalId: args.goalId, state: "succeeded" } } };
      },
    });
    turns.turnNoticeArmed = true;
    const link = async (connected: boolean): Promise<void> => { ep.emit("connection", { connected }); await sleep(100); };
    const poll = () => (a as unknown as { pollTurns(): Promise<void> }).pollTurns();
    await link(true);
    await poll();
    a.commitSurfacedTurns([goalId]);
    if (begun) await a.setStatus("working");
    return { a, state, link, poll };
  };
  const refused = (write: Promise<void>): Promise<string> => write.then(() => "written", (e: Error) => e.message);
  const OUTAGE_MS = CONNECT_GRACE_MS + 1_000;
  await Promise.all([
    (async () => {
      const { a, state, link } = await seat("away-1");
      await link(false);
      const told = refused(a.setStatus("idle"));
      await sleep(OUTAGE_MS);
      const during = state.yields.length;
      await link(true);
      check("a finished turn yields done, and the seat reads idle", during === 0 && state.yields.join() === "away-1 done" && state.shows === "idle" && a.status === "idle", { during, state });
      check("the status write itself still says that there was no connection", (await told).startsWith("not connected to the mesh"), await told);
    })(),
    (async () => {
      const { a, state, link } = await seat("away-2");
      await link(false);
      void refused(a.setStatus("waiting", undefined, "The model provider refused the sign-in (401)."));
      await sleep(OUTAGE_MS);
      await link(true);
      check("a failed turn yields blocked with its reason", state.yields.join() === "away-2 blocked The model provider refused the sign-in (401).", state.yields);
    })(),
    (async () => {
      const { a, state, link } = await seat("away-3");
      await link(false);
      void refused(a.setStatus("idle"));
      await sleep(OUTAGE_MS);
      const next = [refused(a.setStatus("working")), refused(a.setStatus("idle", undefined, "The next turn failed."))];
      await link(true);
      await Promise.all(next);
      await tick();
      check("the end of the next turn does not replace that result", state.yields.join() === "away-3 done", state.yields);
    })(),
    (async () => {
      const { a, state, link } = await seat("away-4");
      await link(false);
      const said = await cotalToolSpecs(cfg, "smoke").find((t) => t.name === "cotal_yield")!.run(a, cfg, { status: "blocked", note: "no key" });
      void refused(a.setStatus("idle"));
      await sleep(OUTAGE_MS);
      await link(true);
      check("a yield of the agent's own goes out then, and the end of its turn does not turn it into done",
        said.isError === true && JSON.stringify(said).includes("The yield was not sent yet, and goes out when the connection is back.") && state.yields.join() === "away-4 blocked no key", { said, yields: state.yields });
    })(),
    (async () => {
      const { a, state } = await seat("away-5");
      state.lose = 1;
      await a.setStatus("idle");
      await sleep(TURN_PULL_RETRY_MS + 1_000);
      check("a yield that got lost on the way is sent again", state.yields.join() === "away-5 done", state.yields);
    })(),
    (async () => {
      const { a, state, link } = await seat("away-6", false);
      await link(false);
      void refused(a.setStatus("working"));
      void refused(a.setStatus("idle"));
      await sleep(2 * OUTAGE_MS);
      await link(true);
      check("a turn that also started while the connection was away yields done", state.yields.join() === "away-6 done", state.yields);
    })(),
    (async () => {
      const { a, state, link } = await seat("away-7");
      await link(false);
      void refused(a.setStatus("idle"));
      state.pending = [];
      await sleep(OUTAGE_MS);
      await link(true);
      check("a turn that the run settled meanwhile gets no result and is let go", state.yields.length === 0 && a.activeTurnCount() === 0, state.yields);
    })(),
    (async () => {
      const { a, state, link, poll } = await seat("away-8");
      state.pending.push(row("since", "work"));
      await poll();
      await link(false);
      const idle = refused(a.setStatus("idle"));
      a.commitSurfacedTurns(["since"]);
      await idle;
      await link(true);
      check("a turn shown since then goes on", state.yields.join() === "away-8 done" && a.shownTurns().join() === "since", { yields: state.yields, shown: a.shownTurns() });
    })(),
    (async () => {
      const { a, state, link } = await seat("away-9");
      await link(false);
      void refused(a.setStatus("idle"));
      await sleep(OUTAGE_MS);
      a.unsurfaceTurns(["away-9"]);
      await link(true);
      check("a turn whose dispatch the harness took back yields nothing and is offered again", state.yields.length === 0 && a.peekPendingTurns()?.goalIds.join() === "away-9", state.yields);
    })(),
    (async () => {
      const { a, state, link, poll } = await seat("away-10");
      state.pending.push(row("newer", "work"));
      await poll();
      await link(false);
      await refused(a.setStatus("idle"));
      a.commitSurfacedTurns(["newer"]);
      await a.yieldTurn("blocked", { note: "no key" }).catch(() => {});
      await link(true);
      check("a yield that names no turn is for the one still worked on, not for one that has its result",
        [...state.yields].sort().join() === "away-10 done,newer blocked no key", state.yields);
    })(),
    (async () => {
      const { a, state, link, poll } = await seat("away-11");
      state.pending.push(row("after", "work"));
      await poll();
      await link(false);
      await a.yieldTurn("blocked", { note: "no key" }).catch(() => {});
      await refused(a.setStatus("idle"));
      a.commitSurfacedTurns(["after"]);
      await a.yieldTurn("blocked", { note: "no disk" }).catch(() => {});
      await link(true);
      check("a turn keeps the result its agent gave when a later turn's agent gives one too",
        [...state.yields].sort().join() === "after blocked no disk,away-11 blocked no key", state.yields);
    })(),
    (async () => {
      const { a, state, link } = await seat("away-12");
      await link(false);
      await a.yieldTurn("blocked", { to: "", note: "no key" }).catch(() => {});
      await refused(a.setStatus("idle"));
      await link(true);
      check("a yield with an empty `to` that names nobody goes out too", state.yields.join() === "away-12 blocked no key", state.yields);
    })(),
    (async () => {
      const { a, state, link } = await seat("away-13");
      await link(false);
      void refused(a.setStatus("idle"));
      await sleep(OUTAGE_MS);
      state.limitedUntil = Date.now() + 2_000;
      await link(true);
      await sleep(TURN_PULL_RETRY_MS + 1_000);
      check("a sign-in that has to wait for its turn after the outage delays the result and does not lose it", state.yields.join() === "away-13 done", state);
    })(),
    (async () => {
      const { a, state, link } = await seat("away-14");
      const yieldNow = () => cotalToolSpecs(cfg, "smoke").find((t) => t.name === "cotal_yield")!.run(a, cfg, { status: "blocked", note: "too late" });
      await link(false);
      await refused(a.setStatus("idle"));
      await yieldNow();
      state.faults = 1;
      await link(true);
      const said = await yieldNow();
      check("a yield that names no turn is refused when only a turn is left whose session turn is over",
        said.isError === true && JSON.stringify(said).includes("ended with your session turn") && state.yields.length === 0, { said, yields: state.yields });
      await sleep(TURN_PULL_RETRY_MS + 1_000);
      check("a result that the manager could not record is sent again, unchanged", state.yields.join() === "away-14 done", state.yields);
    })(),
    (async () => {
      const { a, state } = await seat("away-15");
      state.pending = state.pending.map((t) => ({ ...t, deadlineAt: Date.now() + 10_000 }));
      state.faults = 5;
      const before = state.pulls;
      await a.setStatus("idle");
      await sleep(2 * TURN_PULL_RETRY_MS + 1_000);
      check("a result that the manager never records is let go with the turn's deadline, and nothing asks on",
        state.faults === 4 && state.pulls === before + 1 && a.activeTurnCount() === 0, { left: state.faults, pulls: state.pulls - before, held: a.activeTurnCount() });
    })(),
    (async () => {
      const { a, state } = await seat("away-16");
      state.faults = 1;
      const said = await cotalToolSpecs(cfg, "smoke").find((t) => t.name === "cotal_yield")!.run(a, cfg, { status: "blocked", note: "no key" });
      await sleep(TURN_PULL_RETRY_MS + 1_000);
      check("a yield the manager did not confirm says that its result is kept and sent again, and it is",
        said.isError === true && said.text === "Couldn't yield: not now. The result is kept, and this session sends it again by itself while the turn is open." && state.yields.join() === "away-16 blocked no key", { said, yields: state.yields });
    })(),
  ]);
}

// ── 4) an unseen payload is never "done" ──────────────────────────────────────────────────────
{
  console.log("4 — an UNSURFACED turn never auto-yields");
  const { a, state, poll } = rig();
  state.pending = [row("g4", "work")];
  await poll();
  await a.setStatus("working");
  await a.setStatus("idle");
  await tick();
  check("no yield went out for the unsurfaced turn", state.yields.length === 0, JSON.stringify(state.yields));
  check("the turn re-surfaces on the next frame instead", a.peekPendingTurns()?.goalIds[0] === "g4");

  // An agent busy with something else is told that its run turn waits, or it goes on asking in the
  // very turn that keeps the run's one from being shown.
  const yieldTool = cotalToolSpecs(cfg, "smoke").find((s) => s.name === "cotal_yield")!;
  await a.setStatus("working");
  const waiting = 'turn "g4" is waiting for this session, which has not been shown it yet, so it cannot be yielded. It is shown once your current turn ends, if not before. Report its result then';
  const bare = await yieldTool.run(a, cfg, { status: "done" });
  const byId = await yieldTool.run(a, cfg, { status: "done", turn: "g4" });
  check("a yield while the turn waits to be shown names it and says when it is shown, by id and without one",
    bare.isError === true && bare.text === `Couldn't yield: ${waiting}` && byId.text === bare.text && state.yields.length === 0, { bare: bare.text, byId: byId.text });
  a.commitSurfacedTurns(["g4"]);
  check("once it is shown, the same yield is taken", (await yieldTool.run(a, cfg, { status: "done" })).isError !== true && state.yields.length === 1, state.yields);
  state.pending = [row("g4x", "next work")];
  await poll();
  const both = await yieldTool.run(a, cfg, { status: "done" });
  check("with an earlier turn settled and the next one waiting, the refusal names both",
    both.text.includes('turn "g4" was already yielded done by this seat') && both.text.includes('turn "g4x" is waiting for this session'), both.text);
}
{
  const { a, state, poll } = rig();
  state.pending = [{ ...row("g4late", "work"), deadlineAt: Date.now() - 1 }];
  await poll();
  const late = await a.yieldTurn("done");
  check("a turn past its deadline is not promised: nothing is active", late.error === "no turn is active — nothing to yield", late.error);
  const lateById = await a.yieldTurn("done", { turn: "g4late" });
  check("nor is it when the yield names it", lateById.ok === false && String(lateById.error).startsWith('turn "g4late" has not been surfaced') && state.yields.length === 0, lateById.error);
}
{
  const { a, state, poll } = rig();
  state.pending = [{ ...row("g4once", "work"), once: true }];
  await poll();
  const offered = await a.yieldTurn("done", { turn: "g4once" });
  a.claimTurns(["g4once"]);
  const claimed = await a.yieldTurn("done", { turn: "g4once" });
  a.releaseTurns(["g4once"]);
  const sealed = await a.yieldTurn("done", { turn: "g4once" });
  check("a once task is promised only until its handoff begins, for it is never offered again",
    String(offered.error).includes("is waiting for this session") && [claimed, sealed].every((r) => r.ok === false && String(r.error).startsWith('turn "g4once" has not been surfaced')) && state.yields.length === 0,
    { offered: offered.error, claimed: claimed.error, sealed: sealed.error });
}

// ── 4b) a refused dispatch hands its turns back ────────────────────────────────────────────────
// Jcode acknowledges a send before it refuses it as busy. The acknowledgement committed the surface,
// so the seat yielded `done` at its next boundary for a turn the model never saw (#5918).
{
  console.log("4b — unsurfacing a refused dispatch offers its turns again and arms no done");
  const { a, state, poll } = rig();
  state.pending = [row("g4b", "work the refusal dropped")];
  await poll();
  a.commitSurfacedTurns(["g4b"]);
  a.unsurfaceTurns(["g4b"]);
  check("the handed-back turn wakes the seat and is offered on the next frame",
    a.pendingWake() === 1 && a.peekPendingTurns()?.goalIds[0] === "g4b", a.pendingWake());
  await a.setStatus("working");
  await a.setStatus("idle");
  await tick();
  check("the boundary yields nothing for the handed-back turn", state.yields.length === 0, JSON.stringify(state.yields));
  a.commitSurfacedTurns(["g4b"]);
  await a.setStatus("working");
  await a.setStatus("idle");
  await tick();
  check("once a later dispatch surfaces it, its boundary yields done",
    state.yields.length === 1 && state.yields[0]?.goalId === "g4b" && state.yields[0]?.status === "done", JSON.stringify(state.yields));
}

// ── 5) explicit yields: selection, handoff validation, refusal handling ───────────────────────
{
  console.log("5 — yieldTurn selects the oldest surfaced turn, validates handoffs, and survives a refusal");
  const { a, state, poll } = rig();
  const t0 = Date.now();
  state.pending = [row("g6", "second", t0 + 10), row("g5", "first", t0)];
  await poll();
  const peek = a.peekPendingTurns()!;
  check("the surface orders oldest first", peek.goalIds[0] === "g5" && peek.goalIds[1] === "g6", peek.goalIds);
  const early = await a.yieldTurn("done", { turn: "g6" });
  check("an explicit id yields nothing the session has not been shown yet", early.ok === false && String(early.error).includes("has not been shown"), early.error);
  a.commitSurfacedTurns(peek.goalIds);
  const handoffNoTo = await a.yieldTurn("handoff");
  check("a handoff without an addressee refuses locally", handoffNoTo.ok === false && String(handoffNoTo.error).includes("addressee"), handoffNoTo.error);
  state.yieldReply = { ok: false, error: "the manager is still reconciling accepted goals at boot" };
  const refused = await a.yieldTurn("blocked", { note: "stuck on creds" });
  check("a manager-refused yield reports the refusal", refused.ok === false, refused);
  check("...and LEAVES the entry: the reconciler, not a local guess, decides it is settled",
    a.pendingWake() === 0 && (await (async () => { state.yieldReply = { ok: true, error: undefined }; return (await a.yieldTurn("blocked", { note: "stuck on creds" })).ok; })()) === true);
  check("the oldest surfaced turn was the one yielded", state.yields.at(-1)?.goalId === "g5" && state.yields.at(-1)?.note === "stuck on creds", JSON.stringify(state.yields.at(-1)));
  const byId = await a.yieldTurn("handoff", { to: "reviewer", turn: "g6" });
  check("an explicit turn id yields that turn, with the handoff addressee",
    byId.ok === true && state.yields.at(-1)?.goalId === "g6" && state.yields.at(-1)?.status === "handoff" && state.yields.at(-1)?.to === "reviewer",
    JSON.stringify(state.yields.at(-1)));
}

// ── 6) an ask rides the relay: the surface says what record the run needs and how to answer ──
{
  console.log("6 — an ask payload is rendered as the request for a record, with the answer command");
  const { a, state, poll } = rig();
  const deadlineAt = Date.now() + 60_000;
  state.pending = [{
    goalId: "g7", acceptedAt: Date.now(), deadlineAt,
    payload: JSON.stringify({
      run: "r1", step: "/ask:size#0", context: "the run context", noticeIds: [],
      ask: { token: "g7", schema: { estimate: "number", tags: "array" }, attempt: 2, attempts: 3, deadlineAt, refused: '"estimate" wants number' },
    }),
  }];
  await poll();
  const peek = a.peekPendingTurns();
  const text = peek?.text ?? "";
  check("the ask is rendered after the context: the step, every field with its kind, and the attempt count",
    text.includes("the run context") && text.includes("at step /ask:size#0") && text.includes("estimate: number, tags: array") && text.includes("attempt 2 of 3"),
    text.slice(0, 400));
  check("the previous refusal is shown, so the seat knows what to fix", text.includes('refused: "estimate" wants number'), text.slice(0, 400));
  check("the answer command is the hosted form the manager accepts: run, step, value, and no caller-chosen `--by`",
    !text.includes("cotal run answer") && text.includes("cotal_describe") && text.includes("cotal_invoke") && text.includes('command="run-answer", self=true')
      && text.includes('"runId":"r1","stepKey":"/ask:size#0","value":<json record>') && !text.includes("--by"), text.slice(0, 400));
  check("an ask names the baseline native route without a status read or run grant",
    text.includes("needs no run grant or run-status read"), text);
  check("an ask warns that yielding and ending the host turn submit no answer value",
    text.includes("Do not use cotal_yield to answer this request") && text.includes("submits no value")
      && text.includes("For ordinary turns"), text);
}

// ── 6b) an escalated checkpoint rides the same relay: the seat is shown the question it was asked ──
//
// The runtime submits `{ checkpoint: { token, prompt, schema, deadlineAt, escalatedTo } }` for an
// escalation. The renderer read `ask` alone, so an addressee was woken with a context block and
// nothing else: no question, no token, no answer command. It auto-yielded `done` at its turn
// boundary and the second pause ran to its own expiry over a question nobody had been asked.
{
  console.log("6b — an escalated checkpoint is rendered as the question, with the answer command");
  const { a, state, poll } = rig();
  const deadlineAt = Date.now() + 60_000;
  state.pending = [{
    goalId: "g8", acceptedAt: Date.now(), deadlineAt,
    payload: JSON.stringify({
      run: "r1", step: "/checkpoint:approve#0", context: "the run context", noticeIds: [],
      checkpoint: { token: "g8", prompt: "Ship it?", schema: { approved: "boolean" }, deadlineAt, escalatedTo: "seat" },
    }),
  }];
  await poll();
  const text = a.peekPendingTurns()?.text ?? "";
  check("the escalation is rendered after the context: the question, the step, and that it was escalated to this seat",
    text.includes("the run context") && text.includes("Ship it?") && text.includes("/checkpoint:approve#0") && text.includes("escalated to you"),
    text.slice(0, 400));
  check("the schema, when the checkpoint carries one, is shown as the record wanted", text.includes("approved: boolean"), text.slice(0, 400));
  check("the escalation is answered through the seat's own tools, not the command line",
    !text.includes("cotal run answer") && text.includes('command="run-answer", self=true') && text.includes('{"runId":"r1","stepKey":"/checkpoint:approve#0","value":<json record>}'), text);
}

// ── 6c) a plain turn is never told to answer an ask ─────────────────────────────────────────
//
// The footer named the ask route under every block. A user's seat given `turn(seat, { name: "ask" })`
// read it as its own turn, reported the question, schema and route missing, and answered nothing.
{
  console.log("6c — the footer mentions the ask route only when a block above carries one");
  const plain = rig();
  plain.state.pending = [{
    goalId: "g9", acceptedAt: Date.now(), deadlineAt: Date.now() + 60_000,
    payload: JSON.stringify({ run: "r1", step: "/turn:ask#0", context: "the run context", noticeIds: [] }),
  }];
  await plain.poll();
  const text = plain.a.peekPendingTurns()?.text ?? "";
  check("a plain turn named `ask` gets the ordinary-turn footer and no ask sentence",
    text.includes("the run context") && text.includes("For ordinary turns") && !text.includes("An ask must be answered"), text);
  const mixed = rig();
  const deadlineAt = Date.now() + 60_000;
  mixed.state.pending = [
    { goalId: "g10", acceptedAt: Date.now(), deadlineAt, payload: JSON.stringify({ run: "r1", step: "/turn:build#0", context: "the run context", noticeIds: [] }) },
    {
      goalId: "g11", acceptedAt: Date.now() + 1, deadlineAt,
      payload: JSON.stringify({ run: "r1", step: "/ask:size#0", context: "the run context", noticeIds: [], ask: { token: "g11", schema: { estimate: "number" }, attempt: 1, attempts: 1, deadlineAt } }),
    },
  ];
  await mixed.poll();
  const both = mixed.a.peekPendingTurns()?.text ?? "";
  check("a surface holding an ask beside a plain turn keeps the ask sentence",
    both.includes("This turn is an ask") && both.includes("An ask must be answered through its native route above"), both);
}

// ── a pull that stops answering is SAID, once ────────────────────────────────────────────────
//
// Only a manager-launched seat polls (`hasTurnRelay`), so an unanswered pull means its own
// launching manager did not answer. The poll runs every few seconds for the life of the session,
// so a line per failure would be a torrent; instead each distinct reason is reported once and
// only the startup reconciliation window (`still reconciling`) stays silent.
{
  console.log("9 — a pull that stops answering is reported once, and the boot reconciliation window stays silent");
  const { a, state, poll } = rig();
  const lines: string[] = [];
  (a as unknown as { log(m: string): void }).log = (m: string) => { lines.push(m); };

  state.pullRefusal = "the manager is still reconciling accepted goals at boot; retry";
  await poll();
  await poll();
  check("the boot reconciliation window stays silent: it resolves itself",
    lines.length === 0, lines);

  state.pullRefusal = "no responder answered - a manager may be down";
  await poll();
  check("no responder answered on a manager-launched seat is reported once: its launching manager is down",
    lines.length === 1 && lines[0]?.includes("no responder answered"), lines);
  await poll();
  check("and saying it again waits for the reason to change: the poll does not become a torrent",
    lines.length === 1, lines);

  state.pullRefusal = "permission-denied: this credential holds no turn-pending capability";
  await poll();
  check("a refusal that is neither is said, with the reason", lines.length === 2 && lines[1]?.includes("permission-denied"), lines);
  await poll();
  await poll();

  state.pullRefusal = "unavailable: the goal-writer connection is not standing";
  await poll();
  check("a DIFFERENT reason is worth another line", lines.length === 3 && lines[2]?.includes("goal-writer"), lines);

  state.pullRefusal = undefined;
  state.pending = [row("g9", "back in business")];
  await poll();
  check("a pull that succeeds clears the reason, so the next outage is reported again",
    lines.length === 3 && a.pendingWake() === 1, { lines, wake: a.pendingWake() });
  state.pullRefusal = "unavailable: the goal-writer connection is not standing";
  await poll();
  check("the same reason after a good pull is a new outage and is said", lines.length === 4, lines);
}

// ── a manager from before turn notices still reaches its seat ──────────────────────────────────
{
  console.log("9b — a launching manager that sends no turn notices is pulled on a timer, said once");
  const { a, state, poll } = rig();
  const lines: string[] = [];
  (a as unknown as { log(m: string): void }).log = (m: string) => { lines.push(m); };
  const timer = () => (a as unknown as { legacyTurnPoll?: unknown }).legacyTurnPoll;
  await poll();
  check("a manager that says it sends notices arms no timed pull", timer() === undefined && lines.length === 0, lines);
  state.notices = false;
  await poll();
  await poll();
  check("an answer without notices arms one timed pull and says so once",
    timer() !== undefined && lines.length === 1 && lines[0]!.includes("sends no turn notices") && lines[0]!.includes(`every ${TURN_PULL_RETRY_MS}ms`), lines);
  state.notices = true;
  await poll();
  check("an answer with notices again stops the timed pull", timer() === undefined, lines);
}

// ── 10) throwaway broker: only a manager-launched seat (COTAL_MANAGER_INSTANCE) pulls from a manager ──
{
  console.log("10 — throwaway broker: an unpinned session never polls a manager; a manager-launched or delegated seat polls on cadence");
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  assertEphemeralBroker(servers);
  const space = `turn_poll_${port}`;
  const auth = await createSpaceAuth(space);
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const configPath = join(dir, "server.conf");
  writeFileSync(configPath, serverConfig(auth, [auth], { port, storeDir: join(dir, "js"), transport: { kind: "plaintext" } }));
  const broker: ChildProcess = spawn("nats-server", ["-c", configPath], { stdio: "ignore" });
  const releaseBroker = teardownOnSignal(broker, dir);
  const awaitBrokerExit = (proc: ChildProcess, timeoutMs = 4_000): Promise<void> =>
    new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      const timer = setTimeout(resolve, timeoutMs);
      proc.once("exit", () => { clearTimeout(timer); resolve(); });
    });

  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const pollTimers = new Map<object, { cb: () => void; active: boolean }>();
  globalThis.setInterval = ((cb: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (ms === TURN_PULL_RETRY_MS) {
      const handle = { unref() { return handle; } };
      pollTimers.set(handle, { cb: () => cb(), active: true });
      return handle as unknown as ReturnType<typeof setInterval>;
    }
    return realSetInterval(cb, ms, ...rest);
  }) as typeof setInterval;
  globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
    if (id && typeof id === "object" && pollTimers.has(id)) {
      pollTimers.get(id)!.active = false;
      return;
    }
    realClearInterval(id);
  }) as typeof clearInterval;

  let provEp: CotalEndpoint | undefined;
  let unpinnedAgent: MeshAgent | undefined;
  let pinnedAgent: MeshAgent | undefined;
  let delegatedAgent: MeshAgent | undefined;
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      if (await isReachable(servers)) { up = true; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!up) throw new Error(`nats-server did not become reachable on ${servers}`);

    const provCreds = await mintCreds(auth, newIdentity(), "provisioner");
    await setupSpaceStreams({ servers, space, creds: provCreds });
    provEp = new CotalEndpoint({
      space,
      servers,
      creds: provCreds,
      card: { name: "prov", kind: "agent" },
      registerPresence: false,
      watchPresence: false,
      watchChannels: false,
      consume: false,
    });
    await provEp.start();

    const owner = `u_${"a".repeat(26)}`;
    const pinnedInstanceId = mintLifecycleUid();

    const makeBearerCmd = (actor: string, logPath: string): string[] => {
      const scriptPath = join(dir, `bearer-${actor}.mjs`);
      const connectJwt = `e30.${Buffer.from(JSON.stringify({ sub: owner, act: { actor }, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.sig`;
      writeFileSync(
        scriptPath,
        [
          `import { appendFileSync } from "node:fs";`,
          `const args = process.argv.slice(2);`,
          `if (!args.includes("--manager-call")) {`,
          `  process.stdout.write(${JSON.stringify(connectJwt)} + "\\n");`,
          `  process.exit(0);`,
          `}`,
          `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");`,
          `process.stderr.write("no responder answered\\n");`,
          `process.exit(1);`,
        ].join("\n") + "\n",
      );
      return [process.execPath, scriptPath];
    };

    const readBearerInvocations = (logPath: string): string[][] => {
      try {
        return readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
      } catch {
        return [];
      }
    };

    const advancePollIntervals = async (agent: MeshAgent, intervals: number) => {
      for (let i = 0; i < intervals; i++) {
        for (const t of pollTimers.values()) if (t.active) t.cb();
        await tick();
        while ((agent as unknown as { turnPollBusy: boolean }).turnPollBusy) await tick();
      }
    };

    // T1: session WITHOUT COTAL_MANAGER_INSTANCE (userAuth passed before new MeshAgent)
    const unpinnedActor = "direct_seat";
    const unpinnedId = newIdentity();
    const unpinnedUid = mintLifecycleUid();
    await provisionAgentDurables(provEp, { owner, actor: unpinnedActor, lifecycleUid: unpinnedUid });
    const unpinnedCreds = await mintCreds(auth, unpinnedId, "agent", { principal: { owner, actor: unpinnedActor }, lifecycleUid: unpinnedUid });
    const unpinnedLog = join(dir, "unpinned-bearer.log");
    const unpinnedCfg: AgentConfig = {
      space,
      name: unpinnedActor,
      servers,
      kind: "agent",
      tls: false,
      lifecycleUid: unpinnedUid,
      userAuth: {
        owner,
        actor: unpinnedActor,
        sentinelCreds: unpinnedCreds,
        bearerCmd: makeBearerCmd(unpinnedActor, unpinnedLog),
      },
      subscribe: [],
      allowSubscribe: [],
      allowPublish: [],
    };
    unpinnedAgent = new MeshAgent(unpinnedCfg);
    (unpinnedAgent as unknown as { ep: { identity: { connId: string } } }).ep.identity.connId = unpinnedId.id;
    await unpinnedAgent.start(100);
    await unpinnedAgent.whenConnected();
    await advancePollIntervals(unpinnedAgent, 3);
    await unpinnedAgent.setStatus("working");
    await unpinnedAgent.setStatus("idle");
    await tick();
    while ((unpinnedAgent as unknown as { turnPollBusy: boolean }).turnPollBusy) await tick();
    const unpinnedCalls = readBearerInvocations(unpinnedLog);
    await unpinnedAgent.stop();
    unpinnedAgent = undefined;
    check(
      "T1: a session without COTAL_MANAGER_INSTANCE makes 0 manager invokes across 3 poll intervals and a turn boundary",
      unpinnedCalls.length === 0,
      { count: unpinnedCalls.length, calls: unpinnedCalls },
    );

    // T2: session WITH COTAL_MANAGER_INSTANCE (userAuth passed before new MeshAgent)
    pollTimers.clear();
    const pinnedActor = "managed_seat";
    const pinnedId = newIdentity();
    const pinnedUid = mintLifecycleUid();
    await provisionAgentDurables(provEp, { owner, actor: pinnedActor, lifecycleUid: pinnedUid });
    const pinnedCreds = await mintCreds(auth, pinnedId, "agent", { principal: { owner, actor: pinnedActor }, lifecycleUid: pinnedUid });
    const pinnedLog = join(dir, "pinned-bearer.log");
    const pinnedCfg: AgentConfig = {
      space,
      name: pinnedActor,
      servers,
      kind: "agent",
      tls: false,
      lifecycleUid: pinnedUid,
      managerInstanceId: pinnedInstanceId,
      userAuth: {
        owner,
        actor: pinnedActor,
        sentinelCreds: pinnedCreds,
        bearerCmd: makeBearerCmd(pinnedActor, pinnedLog),
      },
      subscribe: [],
      allowSubscribe: [],
      allowPublish: [],
    };
    pinnedAgent = new MeshAgent(pinnedCfg);
    (pinnedAgent as unknown as { ep: { identity: { connId: string } } }).ep.identity.connId = pinnedId.id;
    const pinnedTroubleLines: string[] = [];
    (pinnedAgent as unknown as { log(m: string): void }).log = (m: string) => { if (m.includes("the run-turn pull is not answering")) pinnedTroubleLines.push(m); };
    await pinnedAgent.start(100);
    await pinnedAgent.whenConnected();
    await advancePollIntervals(pinnedAgent, 3);
    await pinnedAgent.setStatus("working");
    await pinnedAgent.setStatus("idle");
    await tick();
    while ((pinnedAgent as unknown as { turnPollBusy: boolean }).turnPollBusy) await tick();
    const pinnedCalls = readBearerInvocations(pinnedLog);
    await pinnedAgent.stop();
    pinnedAgent = undefined;
    check(
      "T2: a session with COTAL_MANAGER_INSTANCE pulls once when it arms, and not across 3 intervals or a turn boundary, with --manager-instance <id>",
      pinnedCalls.length === 1 &&
        pinnedCalls.every((argv) => (
          argv.length === 3 &&
          argv[0] === "--manager-call" &&
          argv[1] === "--manager-instance" &&
          argv[2] === pinnedInstanceId
        )),
      { count: pinnedCalls.length, calls: pinnedCalls },
    );
    check(
      "T2: a manager-launched seat whose manager does not answer reports no responder answered once across its polls",
      pinnedTroubleLines.length === 1 &&
        pinnedTroubleLines[0]!.includes("no responder answered") &&
        pinnedTroubleLines[0]!.includes("the seat pulls again on its next turn notice or reconnect"),
      { lines: pinnedTroubleLines },
    );

    const relayConfig: AgentConfig = { ...pinnedCfg, id: pinnedId.id, creds: async () => "not-used", staticManagerInstancePinned: true };
    delete relayConfig.userAuth;
    const relayAgent = new MeshAgent(relayConfig);
    const dispatched: Array<{ command: string; instanceId?: string }> = [];
    (relayAgent as unknown as { invokeEndpointRaw(endpoint: string, command: string, args: unknown, opts: { instanceId?: string }): Promise<unknown> }).invokeEndpointRaw = async (_endpoint, command, _args, opts) => {
      dispatched.push({ command, instanceId: opts.instanceId });
      return { reply: { v: 1, id: "turn-relay-smoke", ok: true, data: { turns: [], notices: true } }, responder: { endpoint: "manager", instanceId: pinnedInstanceId, epoch: 1 } };
    };
    type RelayInvoke = (command: string, args: Record<string, unknown> | undefined, opts: { target?: { mode: "self" }; instanceId?: string }) => Promise<{ ok: boolean; error?: string }>;
    const relay = relayAgent as unknown as { _connected: boolean; managerInvoke: RelayInvoke; pollTurns(): Promise<void> };
    relay._connected = true;
    const originalInvoke = relay.managerInvoke.bind(relay);
    const selections = [undefined, pinnedInstanceId, "b".repeat(26)];
    const inputs: Array<string | undefined> = [];
    relay.managerInvoke = (command, args, opts) => {
      const instanceId = selections[inputs.length];
      inputs.push(instanceId);
      return originalInvoke(command, args, { ...opts, ...(instanceId !== undefined ? { instanceId } : {}) });
    };
    await relay.pollTurns();
    await relay.pollTurns();
    await relay.pollTurns();
    check("T2b: agent-turns sends omitted, matching and conflicting instance inputs through the pinned turn-relay path",
      inputs.length === 3 && inputs[0] === undefined && inputs[1] === pinnedInstanceId && inputs[2] === "b".repeat(26) &&
        dispatched.length === 2 && dispatched.every((call) => call.command === "turn-pending" && call.instanceId === pinnedInstanceId),
      { inputs, dispatched });

    // N3: TURN_PULL_RETRY_MS is exported from turn-poll.ts and is not exposed on @cotal-ai/connector-core root
    check(
      "N3: TURN_PULL_RETRY_MS is exported from turn-poll.ts (15000) and is not exported from @cotal-ai/connector-core package root",
      TURN_PULL_RETRY_MS === 15_000 &&
        !("TURN_PULL_RETRY_MS" in connectorCoreRoot) &&
        (connectorCoreRoot as Record<string, unknown>).TURN_PULL_RETRY_MS === undefined,
      { TURN_PULL_RETRY_MS, rootHasProp: "TURN_PULL_RETRY_MS" in connectorCoreRoot },
    );

    // N1b + R3a + R3b + R3c + N1a + T3 + N2: full delegated and local launch chains
    pollTimers.clear();
    const delegatedActor = "delegated_seat";
    const delegatedId = newIdentity();
    const delegatedUid = mintLifecycleUid();
    const delegatedInstanceId = mintLifecycleUid();
    const localMgrInstanceId = mintLifecycleUid();
    await provisionAgentDurables(provEp, { owner, actor: delegatedActor, lifecycleUid: delegatedUid });
    const delegatedCreds = await mintCreds(auth, delegatedId, "agent", { principal: { owner, actor: delegatedActor }, lifecycleUid: delegatedUid });
    const delegatedCredsPath = join(dir, "delegated-sentinel.creds");
    writeFileSync(delegatedCredsPath, delegatedCreds, { mode: 0o600 });
    const delegatedLog = join(dir, "delegated-bearer.log");

    const repoRoot = resolve(import.meta.dirname, "../../..");
    const tsxBin = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
    const tsxEsmLoader = join(repoRoot, "node_modules", "tsx", "dist", "esm", "index.mjs");
    const cliDir = join(repoRoot, "implementations", "cli");
    const managerDir = join(repoRoot, "implementations", "manager");
    const cliSpawnSrc = join(cliDir, "src", "commands", "spawn.ts");
    const cliManagedHandoffSrc = join(cliDir, "src", "managed-handoff.ts");
    const managerSrc = join(managerDir, "src", "manager.ts");
    const connectorCoreSrc = join(repoRoot, "extensions", "connector-core", "src", "index.ts");
    const coreSrc = join(repoRoot, "packages", "core", "src", "index.ts");

    // N1b + R3a + R3b + R3c: drive shipped Manager.start() + startAgent (delegated and local), recoverManagedSession, and resumePreservedAgent
    const mgrRes = spawnSync(
      process.execPath,
      [
        tsxBin,
        "--input-type=module",
        "-e",
        `
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, DEV_OWNER, mintLifecycleUid, newIdentity, principalKey, registry } from "@cotal-ai/core";
import { createManagerInstanceIdentity, recordMesh } from "@cotal-ai/workspace";
import { Manager } from ${JSON.stringify(managerSrc)};

const space = process.env.PROBE_SPACE!;
const owner = process.env.PROBE_OWNER!;
const delegatedActor = process.env.PROBE_ACTOR!;
const mgrInstanceId = process.env.PROBE_MGR_INSTANCE!;
const localMgrInstanceId = process.env.PROBE_LOCAL_MGR_INSTANCE!;
const seatLifecycleUid = process.env.PROBE_SEAT_UID!;
const servers = process.env.PROBE_SERVERS!;
const sentinelCreds = process.env.PROBE_SENTINEL_CREDS!;

const pDir = mkdtempSync(join(tmpdir(), "mgr-del-"));
process.env.COTAL_HOME = join(pDir, "home");
mkdirSync(process.env.COTAL_HOME, { recursive: true, mode: 0o700 });
const ws = join(pDir, "ws");
mkdirSync(join(ws, ".cotal", "agents"), { recursive: true });
writeFileSync(join(ws, ".cotal", "agents", delegatedActor + ".md"), ["---", "name: " + delegatedActor, "role: worker", "---", ""].join(String.fromCharCode(10)));
const bearerEntry = join(pDir, "bearer-ok.mjs");
writeFileSync(bearerEntry, "process.stdout.write('bearer-ok');");
process.execArgv = [];
process.argv[1] = bearerEntry;

const mgrLifecycleUid = mintLifecycleUid();
const exchangeUrl = "https://mesh.example/exchange";

recordMesh({
  space,
  root: ws,
  server: servers,
  mode: "user",
  ts: new Date().toISOString(),
  userAuth: {
    provider: "probe-auth",
    idp: { url: "https://idp.example", issuer: "https://idp.example", audience: "cotal-services" },
    endpoints: { url: exchangeUrl },
  },
});

registry.register({
  kind: "auth-provider",
  name: "probe-auth",
  agentBearerCommand: "agent-bearer",
  grantAgent: async () => { throw new Error("unused"); },
  revokeAgent: async () => {},
  actorScope: async () => [],
} as never);

registry.register({
  kind: "connector",
  name: "smoke-delegated",
  requires: ["node"],
  buildLaunch: () => { throw new Error("delegated startAgent must not call local buildLaunch"); },
});

registry.register({
  kind: "connector",
  name: "smoke-local",
  requires: ["node"],
  buildLaunch: () => ({ command: "true", args: [], env: {} }),
});

// Stub endpoint network methods during start() so Manager.prototype.start() executes
// its own userMode + managerInstanceId initialization (manager.ts:1793, 1822, 1827).
CotalEndpoint.prototype.start = async function () {};
CotalEndpoint.prototype.setActivity = async function () {};
CotalEndpoint.prototype.acquireManagerLease = async function () { return 1; };
CotalEndpoint.prototype.serveLiveness = function () { return { stop: () => {} }; };
CotalEndpoint.prototype.stop = async function () {};

const stubPostLeaseBoot = (m: unknown) => {
  const internal = m as Record<string, unknown>;
  internal.registerManagerService = async () => {
    (internal.staticLifecycle as { staticReconcileStopping: boolean }).staticReconcileStopping = true;
  };
};

const mgr = new Manager({
  space,
  servers: undefined,
  runtime: "pty",
  workspaceRoot: ws,
  remoteAuthority: {
    owner,
    actors: { supervisor: "sup", executor: "exec", serve: "srv", goalWriter: "gw", sessionLedger: "sl" },
    instanceId: mgrInstanceId,
    lifecycleUid: mgrLifecycleUid,
    identities: {
      supervisor: newIdentity(),
      executor: newIdentity(),
      serve: newIdentity(),
      goalWriter: newIdentity(),
      sessionLedger: newIdentity(),
    },
    supervisorCreds: "c",
    executorCreds: "c",
    serveGrant: {} as never,
    serveCreds: "c",
    goalWriterCreds: "c",
    sessionLedgerCreds: "c",
    agentBearerExchangeUrl: exchangeUrl,
    renewExecutor: async () => "c",
    authorizeAdmin: async () => true,
    enrollManagedAgent: async ({ target }) => ({
      v: 1,
      kind: "manager-managed-agent-enrollment",
      space,
      owner,
      actor: target.actor,
      instanceId: mgrInstanceId,
      managerLifecycleUid: mgrLifecycleUid,
      requestId: "req1",
      registrationProof: "sha256:" + "a".repeat(64),
      serveEpoch: 1,
      lifecycleUid: seatLifecycleUid,
      sentinelCreds,
      agentBearerExchangeUrl: exchangeUrl,
      subscribe: [],
      allowSubscribe: [],
      allowPublish: [],
    }),
    scanGoalIndex: async () => [],
    mintSessionServing: async () => { throw new Error("unused"); },
    mintRetirementRequester: async () => { throw new Error("unused"); },
    prepareAgentRetirement: async () => { throw new Error("unused"); },
    validateRetainedAgent: async () => { throw new Error("unused"); },
  },
});

stubPostLeaseBoot(mgr);
await mgr.start();
(mgr as unknown as { staticLifecycle: { staticReconcileStopping: boolean } }).staticLifecycle.staticReconcileStopping = false;
if ((mgr as unknown as { credRenewTimer?: ReturnType<typeof setInterval> }).credRenewTimer) {
  clearInterval((mgr as unknown as { credRenewTimer?: ReturnType<typeof setInterval> }).credRenewTimer);
}
if ((mgr as unknown as { lease: { leaseTimer?: ReturnType<typeof setInterval> } }).lease.leaseTimer) {
  clearInterval((mgr as unknown as { lease: { leaseTimer?: ReturnType<typeof setInterval> } }).lease.leaseTimer);
}

let capturedLaunch: unknown;
let capturedHandoff: unknown;
const fakeSession = {
  cols: 80, rows: 24, backlog: () => Buffer.alloc(0),
  onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {},
};
(mgr as unknown as { runtime: unknown }).runtime = {
  kind: "recording-delegated",
  spawn: () => { throw new Error("unexpected local spawn"); },
  spawnDelegated: (launch: unknown, handoff: unknown) => {
    capturedLaunch = launch;
    capturedHandoff = handoff;
    return { name: delegatedActor, kind: "recording-delegated", status: () => "running", stop: () => {}, interrupt: () => {}, attach: () => fakeSession };
  },
};
(mgr as unknown as { ep: unknown }).ep = {
  ref: () => ({ id: "smoke-mgr" }),
  on: () => {},
  off: () => {},
  waitForPresenceSnapshot: async () => {},
  getRoster: () => [...(mgr as unknown as { agents: Map<string, { name: string; lifecycleUid: string }> }).agents.values()].map((a) => ({
    card: { id: principalKey(owner, a.name).key, name: a.name },
    status: "idle",
    lifecycleUid: a.lifecycleUid,
  })),
};

const res = await mgr.startAgent({ name: delegatedActor, agent: "smoke-delegated", events: false, callerCapabilities: ["artifacts"] });

// Part B: local Manager launch paths (startAgent local spawn at manager.ts:6305, recoverManagedSession at manager.ts:5077, resumePreservedAgent at manager.ts:6974)
const localSpace = space + "-local";
const localWs = join(pDir, "local-ws");
const localAgentsDir = join(localWs, ".cotal", "agents");
const localRunDir = join(localWs, ".cotal", "run");
const localRunAgentsDir = join(localRunDir, "r1", "agents");
mkdirSync(localAgentsDir, { recursive: true });
mkdirSync(localRunAgentsDir, { recursive: true });
const localPersonaPath = join(localAgentsDir, "local_seat.md");
const resumePersonaPath = join(localRunAgentsDir, "resume_seat.md");
writeFileSync(localPersonaPath, ["---", "name: local_seat", "role: worker", "agent: smoke-local", "---", ""].join(String.fromCharCode(10)));
writeFileSync(resumePersonaPath, ["---", "name: resume_seat", "role: worker", "agent: smoke-local", "---", ""].join(String.fromCharCode(10)));
const manifestPath = join(localRunDir, "r1.json");
writeFileSync(manifestPath, JSON.stringify({
  apiVersion: "cotal-launch/v1",
  space: localSpace,
  runId: "r1",
  agents: [{
    name: "resume_seat",
    agent: "smoke-local",
    subscribe: ["general"],
    allowSubscribe: ["general"],
    allowPublish: [],
    hash: "abc123",
  }],
}));
const digest = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

createManagerInstanceIdentity(localWs, localSpace, () => ({
  instanceId: localMgrInstanceId,
  serveIdentity: newIdentity(),
}));

const localMgr = new Manager({
  space: localSpace,
  servers: undefined,
  runtime: "pty",
  workspaceRoot: localWs,
});
stubPostLeaseBoot(localMgr);
await localMgr.start();
(localMgr as unknown as { staticLifecycle: { staticReconcileStopping: boolean } }).staticLifecycle.staticReconcileStopping = false;
if ((localMgr as unknown as { lease: { leaseTimer?: ReturnType<typeof setInterval> } }).lease.leaseTimer) {
  clearInterval((localMgr as unknown as { lease: { leaseTimer?: ReturnType<typeof setInterval> } }).lease.leaseTimer);
}

const localSpecs: Array<{ name: string; env?: Record<string, string | undefined> }> = [];
const localHandles: Array<{ crash(): void }> = [];
const makeCrashHandle = (name: string) => {
  let running = true;
  const exits = new Set<() => void>();
  const session = {
    cols: 80, rows: 24, backlog: () => Buffer.alloc(0),
    onData: () => () => {},
    onExit: (fn: () => void) => {
      if (!running) { queueMicrotask(fn); return () => {}; }
      exits.add(fn);
      return () => exits.delete(fn);
    },
    write: () => {},
    resize: () => {},
  };
  const h = {
    name,
    kind: "pty",
    status: () => (running ? "running" : "exited") as "running" | "exited",
    stop: () => {
      if (!running) return;
      running = false;
      for (const fn of [...exits]) fn();
    },
    waitForExit: async () => {},
    waitForWorkExit: async () => {},
    interrupt: () => {},
    attach: () => session,
    crash: () => {
      if (!running) return;
      running = false;
      for (const fn of [...exits]) fn();
    },
  };
  localHandles.push(h);
  return h;
};

let rosterTick = 1;
const localAgents = (localMgr as unknown as { agents: Map<string, { id: string; name: string; lifecycleUid: string; restart?: { recovering: boolean } }> }).agents;
(localMgr as unknown as { runtime: unknown }).runtime = {
  kind: "pty",
  supportsWorkClosure: true, // Inert unit runtime; it launches no process or tool.
  spawn: (name: string, spec: { env?: Record<string, string | undefined> }) => {
    localSpecs.push({ name, env: spec.env ? { ...spec.env } : undefined });
    return makeCrashHandle(name);
  },
};
(localMgr as unknown as { ep: unknown }).ep = {
  ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
  on: () => {},
  off: () => {},
  waitForPresenceSnapshot: async () => {},
  getRoster: () => [...localAgents.values()].map((a) => ({
    card: { id: principalKey(DEV_OWNER, a.id).key, name: a.name },
    status: "idle",
    lifecycleUid: a.lifecycleUid,
    ts: ++rosterTick,
  })),
};

// R3a: local spawn (manager.ts:6305)
const localStartRes = await localMgr.startAgent({
  name: "local_seat",
  agent: "smoke-local",
  events: false,
  supervise: { restarts: 2, windowMs: 60_000 },
});
const localSpawnEnv = localSpecs[0]?.env;

// R3b: recoverManagedSession (manager.ts:5077)
localHandles[0]?.crash();
const waitDeadline = Date.now() + 5_000;
while (localSpecs.length < 2 || localAgents.get("local_seat")?.restart?.recovering) {
  if (Date.now() > waitDeadline) throw new Error("timed out waiting for recoverManagedSession");
  await new Promise((r) => setTimeout(r, 10));
}
const recoveredEnv = localSpecs[1]?.env;

// R3c: resumePreservedAgent (manager.ts:6974)
const resumeUid = mintLifecycleUid();
const resumeRes = await localMgr.resumePreserved({
  version: "cotal-manager-resume/v2",
  space: localSpace,
  createdAt: new Date().toISOString(),
  agents: [{
    space: localSpace,
    name: "resume_seat",
    role: "worker",
    identity: { mode: "open", id: "open_resume_principal", lifecycleUid: resumeUid },
    launch: {
      connector: "smoke-local",
      runtime: "pty",
      cwd: localWs,
      source: {
        kind: "manifest",
        runId: "r1",
        requested: "resume_seat",
        hash: "abc123",
        configPath: resumePersonaPath,
        configSha256: digest(resumePersonaPath),
        manifestSha256: digest(manifestPath),
      },
      events: false,
      subscribe: ["general"],
      allowSubscribe: ["general"],
      allowPublish: [],
    },
    dependencies: [manifestPath, resumePersonaPath],
    spawner: "local.manager",
    startedAt: new Date().toISOString(),
  }],
});
const resumedEnv = localSpecs[2]?.env;

rmSync(pDir, { recursive: true, force: true });
console.log("MGR_DELEGATED_JSON:" + JSON.stringify({
  ok: res.ok,
  error: !res.ok ? res.error : undefined,
  launch: capturedLaunch,
  handoff: capturedHandoff,
  localStartOk: localStartRes.ok,
  localSpawnEnv,
  recoveredEnv,
  resumeOk: resumeRes.ok,
  resumedEnv,
}));
process.exit(0);
`,
      ],
      {
        cwd: managerDir,
        env: {
          ...launchEnv(),
          PATH: process.env.PATH ?? "",
          TMPDIR: dir,
          COTAL_SKIP_CONNECTOR_SEED: "1",
          PROBE_SPACE: space,
          PROBE_OWNER: owner,
          PROBE_ACTOR: delegatedActor,
          PROBE_MGR_INSTANCE: delegatedInstanceId,
          PROBE_LOCAL_MGR_INSTANCE: localMgrInstanceId,
          PROBE_SEAT_UID: delegatedUid,
          PROBE_SERVERS: servers,
          PROBE_SENTINEL_CREDS: delegatedCreds,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    const mgrLine = (mgrRes.stdout ?? "").split("\n").find((l) => l.startsWith("MGR_DELEGATED_JSON:"));
    const mgrDelegated = mgrLine
      ? (JSON.parse(mgrLine.slice("MGR_DELEGATED_JSON:".length)) as {
          ok?: boolean;
          launch?: DelegatedSeatLaunch;
          handoff?: Record<string, unknown>;
          localStartOk?: boolean;
          localSpawnEnv?: Record<string, string | undefined>;
          recoveredEnv?: Record<string, string | undefined>;
          resumeOk?: boolean;
          resumedEnv?: Record<string, string | undefined>;
        })
      : undefined;
    check(
      "N1b: Manager.start() sets managerInstanceId from remoteAuthority and Manager.startAgent passes it in the DelegatedSeatLaunch handed to Runtime.spawnDelegated",
      mgrRes.status === 0 &&
        mgrDelegated?.ok === true &&
        mgrDelegated.launch?.managerInstanceId === delegatedInstanceId,
      mgrDelegated ?? { status: mgrRes.status, stderr: mgrRes.stderr },
    );
    check("N1c: the persona text of a delegated seat names the file permission the seat was granted by default",
      JSON.stringify(parseAgentFileSource(mgrDelegated?.launch?.persona ?? "---\nname: missing\n---\n", "delegated.md").capabilities) === '["artifacts"]', mgrDelegated?.launch?.persona);
    check(
      "R3a: Manager.startAgent local spawn sets COTAL_MANAGER_INSTANCE on spec.env when the connector buildLaunch does not",
      mgrRes.status === 0 &&
        mgrDelegated?.localStartOk === true &&
        mgrDelegated.localSpawnEnv?.COTAL_MANAGER_INSTANCE === localMgrInstanceId,
      {
        missingVar: mgrDelegated?.localSpawnEnv?.COTAL_MANAGER_INSTANCE === undefined ? "COTAL_MANAGER_INSTANCE" : undefined,
        got: mgrDelegated?.localSpawnEnv?.COTAL_MANAGER_INSTANCE,
        expected: localMgrInstanceId,
      },
    );
    check(
      "R3b: Manager.recoverManagedSession sets COTAL_MANAGER_INSTANCE on the replacement spec.env when the connector buildLaunch does not",
      mgrRes.status === 0 &&
        mgrDelegated?.recoveredEnv?.COTAL_MANAGER_INSTANCE === localMgrInstanceId,
      {
        missingVar: mgrDelegated?.recoveredEnv?.COTAL_MANAGER_INSTANCE === undefined ? "COTAL_MANAGER_INSTANCE" : undefined,
        got: mgrDelegated?.recoveredEnv?.COTAL_MANAGER_INSTANCE,
        expected: localMgrInstanceId,
      },
    );
    check(
      "R3c: Manager.resumePreservedAgent sets COTAL_MANAGER_INSTANCE on the resumed spec.env when the connector buildLaunch does not",
      mgrRes.status === 0 &&
        mgrDelegated?.resumeOk === true &&
        mgrDelegated.resumedEnv?.COTAL_MANAGER_INSTANCE === localMgrInstanceId,
      {
        missingVar: mgrDelegated?.resumedEnv?.COTAL_MANAGER_INSTANCE === undefined ? "COTAL_MANAGER_INSTANCE" : undefined,
        got: mgrDelegated?.resumedEnv?.COTAL_MANAGER_INSTANCE,
        expected: localMgrInstanceId,
      },
    );

    const handoffFilePath = join(dir, "delegated-handoff.json");
    const handoffPersonaPath = join(dir, "delegated-seat.md");
    writeFileSync(
      handoffPersonaPath,
      ["---", "name: " + delegatedActor, "role: worker", "agent: smoke-delegated", "---", ""].join("\n"),
    );
    if (mgrDelegated?.handoff) {
      writeFileSync(handoffFilePath, JSON.stringify(mgrDelegated.handoff), { mode: 0o600 });
    } else {
      writeFileSync(handoffFilePath, "{}", { mode: 0o600 });
    }

    let delegated: ReturnType<typeof delegatedSeatCommand> | undefined;
    try {
      if (mgrDelegated?.launch) {
        delegated = delegatedSeatCommand(
          mgrDelegated.launch,
          { space, owner, actor: delegatedActor, lifecycleUid: delegatedUid },
          { handoff: handoffFilePath, persona: handoffPersonaPath },
        );
      }
    } catch {
      delegated = undefined;
    }

    const baseSeatEnv: Record<string, string | undefined> = {
      ...launchEnv(),
      COTAL_SPACE: space,
      COTAL_NAME: delegatedActor,
      COTAL_SERVERS: servers,
      COTAL_LIFECYCLE_UID: delegatedUid,
      COTAL_OWNER: owner,
      COTAL_ACTOR: delegatedActor,
      COTAL_SENTINEL_CREDS: delegatedCredsPath,
      COTAL_BEARER_CMD: JSON.stringify(makeBearerCmd(delegatedActor, delegatedLog)),
    };

    // N1a + R5: drive both the cotal spawn handoff branch and a direct (non-handoff) cotal spawn
    // all the way through connector.buildLaunch (spawn.ts:1250), applyHandoffManagerInstance (spawn.ts:1280),
    // and spawnProcess (spawn.ts:1303-1307)
    const handoffChildEnvPath = join(dir, "handoff-child-env.json");
    const directChildEnvPath = join(dir, "direct-child-env.json");
    const spawnHopEnv: Record<string, string | undefined> = {
      ...launchEnv(),
      PATH: process.env.PATH ?? "",
      TMPDIR: dir,
      COTAL_SKIP_CONNECTOR_SEED: "1",
      COTAL_MANAGED_HANDOFF_FILE: delegated?.env.COTAL_MANAGED_HANDOFF_FILE ?? handoffFilePath,
      PROBE_SPACE: space,
      PROBE_SERVERS: servers,
      PROBE_SPACE_AUTH: JSON.stringify(auth),
      PROBE_AMBIENT_MANAGER_INSTANCE: delegatedInstanceId,
      PROBE_CHILD_ENV_OUT: handoffChildEnvPath,
      PROBE_DIRECT_CHILD_ENV_OUT: directChildEnvPath,
      PROBE_DIRECT_PERSONA: handoffPersonaPath,
      PROBE_DELEGATED_ARGS: JSON.stringify(delegated?.args.slice(1) ?? [
        "--config", handoffPersonaPath,
        "--space", space,
        "--name", delegatedActor,
        "--agent", "smoke-delegated",
        "--expect-owner", owner,
        "--expect-lifecycle-uid", delegatedUid,
      ]),
    };
    if (delegated?.env.COTAL_MANAGER_INSTANCE !== undefined) {
      spawnHopEnv.COTAL_MANAGER_INSTANCE = delegated.env.COTAL_MANAGER_INSTANCE;
    } else {
      delete spawnHopEnv.COTAL_MANAGER_INSTANCE;
    }

    const spawnHopRes = spawnSync(
      process.execPath,
      [
        tsxBin,
        "--input-type=module",
        "-e",
        `
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommandArgs, registry } from "@cotal-ai/core";
import { aclEnv, launchEnv } from ${JSON.stringify(connectorCoreSrc)};
import { recordMesh, saveSpaceAuth } from "@cotal-ai/workspace";
import { takeManagedHandoffCustody } from ${JSON.stringify(cliManagedHandoffSrc)};
import * as spawnMod from ${JSON.stringify(cliSpawnSrc)};

takeManagedHandoffCustody(process.env, true);

const space = process.env.PROBE_SPACE!;
const servers = process.env.PROBE_SERVERS!;
const childEnvOut = process.env.PROBE_CHILD_ENV_OUT!;
const directChildEnvOut = process.env.PROBE_DIRECT_CHILD_ENV_OUT!;
const spawnArgs = JSON.parse(process.env.PROBE_DELEGATED_ARGS!) as string[];

const cDir = mkdtempSync(join(tmpdir(), "cli-handoff-"));
process.env.COTAL_HOME = join(cDir, "home");
mkdirSync(process.env.COTAL_HOME, { recursive: true, mode: 0o700 });
const cWs = join(cDir, "ws");
mkdirSync(join(cWs, ".cotal", "agents"), { recursive: true });
const bearerOk = join(cDir, "bearer-ok.mjs");
writeFileSync(bearerOk, "process.stdout.write('bearer-ok');");
process.execArgv = [];
process.argv[1] = bearerOk;

recordMesh({
  space,
  root: cWs,
  server: servers,
  mode: "user",
  origin: "manual",
  policyCheckedAt: new Date().toISOString(),
  ts: new Date().toISOString(),
  userAuth: {
    provider: "probe-auth",
    idp: { url: "https://idp.example", issuer: "https://idp.example", audience: "cotal-services" },
    endpoints: { url: "https://mesh.example/exchange" },
    remote: true,
  },
});

registry.register({
  kind: "auth-provider",
  name: "probe-auth",
  agentBearerCommand: "agent-bearer",
  grantAgent: async () => { throw new Error("unused"); },
  revokeAgent: async () => {},
  actorScope: async () => [],
} as never);

registry.register({
  kind: "connector",
  name: "smoke-delegated",
  requires: [],
  eventChannel: ({ owner, actor }: { owner: string; actor: string }) => "events." + owner + "." + actor,
  buildLaunch: (opts: {
    space: string;
    name: string;
    servers?: string | string[];
    lifecycleUid?: string;
    userAuth?: { owner: string; actor: string; sentinelCredsPath: string; bearerCmd: string[] };
    subscribe?: string[];
    allowSubscribe?: string[];
    allowPublish?: string[];
    capabilities?: string[];
  }) => {
    const outPath = opts.name === "direct_spawn_seat" ? directChildEnvOut : childEnvOut;
    return {
      command: process.execPath,
      args: ["-e", "import('node:fs').then(fs => fs.writeFileSync(" + JSON.stringify(outPath) + ", JSON.stringify(process.env)))"],
      env: {
        ...launchEnv(),
        ...aclEnv(opts),
        COTAL_SPACE: opts.space,
        COTAL_NAME: opts.name,
        COTAL_SERVERS: String(opts.servers),
        ...(opts.lifecycleUid ? { COTAL_LIFECYCLE_UID: opts.lifecycleUid } : {}),
        ...(opts.userAuth
          ? {
              COTAL_OWNER: opts.userAuth.owner,
              COTAL_ACTOR: opts.userAuth.actor,
              COTAL_SENTINEL_CREDS: opts.userAuth.sentinelCredsPath,
              COTAL_BEARER_CMD: JSON.stringify(opts.userAuth.bearerCmd),
            }
          : {}),
      },
    };
  },
});

const fn = (spawnMod as { applyHandoffManagerInstance?: (s: unknown, id: string | undefined) => void }).applyHandoffManagerInstance;
const hasFn = typeof fn === "function";

const cmd = { kind: "command" as const, name: "spawn", summary: "spawn", flags: spawnMod.spawnFlags, run: spawnMod.spawn };
await spawnMod.spawn(parseCommandArgs(cmd, spawnArgs));
const handoffEnv = JSON.parse(readFileSync(childEnvOut, "utf8")) as Record<string, string | undefined>;

// R5: direct (non-handoff) cotal spawn while the parent environment carries an ambient COTAL_MANAGER_INSTANCE
process.env.COTAL_MANAGER_INSTANCE = process.env.PROBE_AMBIENT_MANAGER_INSTANCE!;
const parentManagerInstance = process.env.COTAL_MANAGER_INSTANCE;
const directWs = join(cDir, "direct-ws");
mkdirSync(join(directWs, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(join(directWs, ".cotal", "auth"), JSON.parse(process.env.PROBE_SPACE_AUTH!));
recordMesh({
  space,
  root: directWs,
  server: servers,
  mode: "auth",
  origin: "manual",
  policyCheckedAt: new Date().toISOString(),
  ts: new Date().toISOString(),
});
await spawnMod.spawn(
  parseCommandArgs(cmd, [
    "--file", process.env.PROBE_DIRECT_PERSONA!,
    "--foreground",
    "--space", space,
    "--name", "direct_spawn_seat",
    "--agent", "smoke-delegated",
    "--live-only",
  ]),
);
const directEnv = JSON.parse(readFileSync(directChildEnvOut, "utf8")) as Record<string, string | undefined>;

rmSync(cDir, { recursive: true, force: true });
console.log("SPAWN_HOP_JSON:" + JSON.stringify({ hasFn, parentManagerInstance, handoffEnv, directEnv }));
process.exit(0);
`,
      ],
      {
        cwd: cliDir,
        env: spawnHopEnv,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    const spawnHopLine = (spawnHopRes.stdout ?? "").split("\n").find((l) => l.startsWith("SPAWN_HOP_JSON:"));
    const spawnHop = spawnHopLine
      ? (JSON.parse(spawnHopLine.slice("SPAWN_HOP_JSON:".length)) as {
          hasFn?: boolean;
          parentManagerInstance?: string;
          handoffEnv?: Record<string, string | undefined>;
          directEnv?: Record<string, string | undefined>;
        })
      : undefined;
    check(
      "N1a: cotal spawn handoff branch builds LaunchSpec via connector.buildLaunch and forwards COTAL_MANAGER_INSTANCE onto the launched child env (leaving a direct launch unpinned)",
      spawnHopRes.status === 0 &&
        spawnHop?.hasFn === true &&
        spawnHop.handoffEnv?.COTAL_MANAGER_INSTANCE === delegatedInstanceId &&
        spawnHop.directEnv?.COTAL_MANAGER_INSTANCE === undefined,
      {
        missingVar: spawnHop?.handoffEnv?.COTAL_MANAGER_INSTANCE === undefined ? "COTAL_MANAGER_INSTANCE" : undefined,
        got: spawnHop?.handoffEnv?.COTAL_MANAGER_INSTANCE,
        expected: delegatedInstanceId,
        directGot: spawnHop?.directEnv?.COTAL_MANAGER_INSTANCE,
        status: spawnHopRes.status,
        stderr: spawnHopRes.stderr,
      },
    );
    const directSpawnCfg = spawnHop?.directEnv
      ? configFromEnv({
          ...spawnHop.directEnv,
          COTAL_SPACE: space,
          COTAL_NAME: "direct_spawn_seat",
          COTAL_SERVERS: servers,
        })
      : undefined;
    check(
      "R5: direct cotal spawn with ambient COTAL_MANAGER_INSTANCE in parent env delivers no COTAL_MANAGER_INSTANCE to spawnProcess child env and leaves the child unpinned",
      spawnHopRes.status === 0 &&
        spawnHop?.parentManagerInstance === delegatedInstanceId &&
        spawnHop?.directEnv !== undefined &&
        !("COTAL_MANAGER_INSTANCE" in spawnHop.directEnv) &&
        spawnHop.directEnv.COTAL_MANAGER_INSTANCE === undefined &&
        directSpawnCfg !== undefined &&
        directSpawnCfg.managerInstanceId === undefined,
      {
        parentManagerInstance: spawnHop?.parentManagerInstance,
        directChildManagerInstance: spawnHop?.directEnv?.COTAL_MANAGER_INSTANCE,
        hasManagerInstanceKey: spawnHop?.directEnv ? "COTAL_MANAGER_INSTANCE" in spawnHop.directEnv : undefined,
        parsedManagerInstanceId: directSpawnCfg?.managerInstanceId,
        status: spawnHopRes.status,
        stderr: spawnHopRes.stderr,
      },
    );

    const delegatedEnvForAgent: Record<string, string | undefined> = spawnHop?.handoffEnv
      ? {
          ...spawnHop.handoffEnv,
          COTAL_SENTINEL_CREDS: delegatedCredsPath,
          COTAL_BEARER_CMD: JSON.stringify(makeBearerCmd(delegatedActor, delegatedLog)),
        }
      : baseSeatEnv;
    const delegatedCfg = configFromEnv(delegatedEnvForAgent);
    delegatedAgent = new MeshAgent(delegatedCfg);
    (delegatedAgent as unknown as { ep: { identity: { connId: string } } }).ep.identity.connId = delegatedId.id;
    await delegatedAgent.start(100);
    await delegatedAgent.whenConnected();
    await advancePollIntervals(delegatedAgent, 3);
    await delegatedAgent.setStatus("working");
    await delegatedAgent.setStatus("idle");
    await tick();
    while ((delegatedAgent as unknown as { turnPollBusy: boolean }).turnPollBusy) await tick();
    const delegatedCalls = readBearerInvocations(delegatedLog);
    await delegatedAgent.stop();
    delegatedAgent = undefined;
    check(
      "T3: delegatedSeatCommand sets COTAL_MANAGER_INSTANCE in env and the resulting seat pulls once when it arms (1 invoke across 3 intervals and a turn boundary) with --manager-instance <id>",
      delegated?.env.COTAL_MANAGER_INSTANCE === delegatedInstanceId &&
        delegatedCfg.managerInstanceId === delegatedInstanceId &&
        delegatedCalls.length === 1 &&
        delegatedCalls.every((argv) => (
          argv.length === 3 &&
          argv[0] === "--manager-call" &&
          argv[1] === "--manager-instance" &&
          argv[2] === delegatedInstanceId
        )),
      { env: delegated?.env, managerInstanceId: delegatedCfg.managerInstanceId, count: delegatedCalls.length, calls: delegatedCalls },
    );

    // N2: cotal spawn handoff branch without COTAL_MANAGER_INSTANCE unlinks the handoff file, writes nothing, and exits 1 with the exact one-line refusal before any plane is touched
    const n2Dir = join(dir, "n2-isolation");
    const n2Home = join(n2Dir, "home");
    const n2Xdg = join(n2Dir, "xdg");
    const n2Work = join(n2Dir, "work");
    const n2Cwd = join(n2Dir, "cwd");
    const n2Tmp = join(n2Dir, "tmp");
    mkdirSync(n2Home, { recursive: true });
    mkdirSync(n2Xdg, { recursive: true });
    mkdirSync(n2Work, { recursive: true });
    mkdirSync(n2Cwd, { recursive: true });
    mkdirSync(n2Tmp, { recursive: true });
    const handoffNoInstPath = join(n2Work, "handoff-no-instance.json");
    const personaNoInstPath = join(n2Work, "seat-no-instance.md");
    writeFileSync(handoffNoInstPath, "not-even-json\n", { mode: 0o600 });
    writeFileSync(personaNoInstPath, "---\nname: " + delegatedActor + "\n---\n");
    const n2Env: Record<string, string | undefined> = {
      ...launchEnv(),
      PATH: process.env.PATH ?? "",
      TMPDIR: n2Tmp,
      TSX_DISABLE_CACHE: "1",
      COTAL_HOME: n2Home,
      XDG_CONFIG_HOME: n2Xdg,
      NO_COLOR: "1",
      COTAL_SKIP_CONNECTOR_SEED: "1",
      COTAL_MANAGED_HANDOFF_FILE: handoffNoInstPath,
      PROBE_PERSONA: personaNoInstPath,
      PROBE_SPACE: space,
      PROBE_ACTOR: delegatedActor,
      PROBE_OWNER: owner,
      PROBE_SEAT_UID: delegatedUid,
    };
    delete n2Env.COTAL_MANAGER_INSTANCE;
    const n2Res = spawnSync(
      process.execPath,
      [
        "--import",
        tsxEsmLoader,
        "--input-type=module",
        "-e",
        `
import { parseCommandArgs } from ${JSON.stringify(coreSrc)};
import { takeManagedHandoffCustody } from ${JSON.stringify(cliManagedHandoffSrc)};
import { spawn, spawnFlags } from ${JSON.stringify(cliSpawnSrc)};

takeManagedHandoffCustody(process.env, true);
const cmd = { kind: "command", name: "spawn", summary: "spawn", flags: spawnFlags, run: spawn };
await spawn(
  parseCommandArgs(cmd, [
    "--config", process.env.PROBE_PERSONA,
    "--space", process.env.PROBE_SPACE,
    "--name", process.env.PROBE_ACTOR,
    "--agent", "claude",
    "--expect-owner", process.env.PROBE_OWNER,
    "--expect-lifecycle-uid", process.env.PROBE_SEAT_UID,
  ]),
);
`,
      ],
      {
        cwd: n2Cwd,
        env: n2Env,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    check(
      "N2: cotal spawn with COTAL_MANAGED_HANDOFF_FILE and no COTAL_MANAGER_INSTANCE unlinks the handoff file, writes nothing, and exits 1 with the exact one-line refusal before any plane is touched",
      n2Res.status === 1 &&
        (n2Res.stdout ?? "") === "" &&
        !existsSync(handoffNoInstPath) &&
        readdirSync(n2Home).length === 0 &&
        readdirSync(n2Xdg).length === 0 &&
        readdirSync(n2Cwd).length === 0 &&
        readdirSync(n2Tmp).length === 0 &&
        readdirSync(n2Work).length === 1 &&
        readdirSync(n2Work)[0] === "seat-no-instance.md" &&
        (n2Res.stderr ?? "").replace(/\x1b\[[0-9;]*m/g, "") ===
          "✗ COTAL_MANAGED_HANDOFF_FILE requires COTAL_MANAGER_INSTANCE\n",
      {
        status: n2Res.status,
        stdout: n2Res.stdout,
        stderr: n2Res.stderr,
        fileStillExists: existsSync(handoffNoInstPath),
        homeEntries: readdirSync(n2Home),
        xdgEntries: readdirSync(n2Xdg),
        cwdEntries: readdirSync(n2Cwd),
        tmpEntries: readdirSync(n2Tmp),
        workEntries: readdirSync(n2Work),
      },
    );
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    if (unpinnedAgent) await unpinnedAgent.stop().catch(() => undefined);
    if (pinnedAgent) await pinnedAgent.stop().catch(() => undefined);
    if (delegatedAgent) await delegatedAgent.stop().catch(() => undefined);
    if (provEp) await provEp.stop().catch(() => undefined);
    broker.kill("SIGKILL");
    await awaitBrokerExit(broker);
    releaseBroker();
    rmSync(dir, { recursive: true, force: true });
  }
}

const EXPECTED_CELLS = 110;
const ran = pass + fail;
console.log(`\nturn-intake.smoke: ${pass} passed, ${fail} failed`);
if (ran !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE — ran ${ran} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  process.exitCode = 1;
} else process.exitCode = fail === 0 ? 0 : 1;
