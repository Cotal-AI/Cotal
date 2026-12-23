/** The Manager retires an ask's relay when that ask's checkpoint-plane answer is accepted. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Manager } from "../src/manager.js";
import { goalKey, TurnRelay, type PendingTurn, type TurnRelayDeps } from "../src/turn-relay.js";

let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ FAIL: ${name}`, detail ?? ""); }
};

const seat = { name: "worker", owner: "local", actor: "worker", uid: "u1" };
const ref = (goalId: string) => ({ endpoint: "manager", caller: { owner: "local", actor: "run", uid: "r1" }, goalId });
const pending = (
  goalId: string,
  acceptedAt: number,
  pause: { run: string; step: string; ask?: { token: string }; checkpoint?: { token: string } },
): PendingTurn => ({
  ref: ref(goalId), goalId, seat,
  payload: JSON.stringify(pause), acceptedAt, deadlineAt: Date.now() + 60_000,
  holdToken: `${goalId}-hold`, holdEpoch: 0,
});

function rig(): {
  relay: TurnRelay;
  rows: Map<string, PendingTurn>;
  settled: string[];
  settles: Map<string, "answered" | "throw">;
  reads: string[];
} {
  const settles = new Map<string, "answered" | "throw">();
  const reads: string[] = [];
  const deps = {
    goalWriter: () => undefined,
    serviceServe: () => undefined,
    readCheckpointSettle: async (checkpoint: { token: string }) => {
      reads.push(checkpoint.token);
      if (settles.get(checkpoint.token) === "throw") throw new Error(`${checkpoint.token} settle read failed`);
      return settles.get(checkpoint.token) === "answered"
        ? { v: 1 as const, token: checkpoint.token, settle: "resumed" as const, generation: 1,
          holder: { id: "manager", lifecycleUid: "manager-instance" }, answerId: `${checkpoint.token}-answer`, ts: Date.now() }
        : undefined;
    },
    space: "smoke",
    managerInstanceId: () => "manager-instance",
    execution: "runtime",
    executionRefusal: "",
    goalReconcileDone: () => true,
    readinessTimeoutMs: () => 1_000,
    adoptsSeats: () => false,
    onceSeatReconciling: () => false,
    assertGoalWriterEpochCurrent: async () => {},
    emitGoalProgress: () => {},
    noticeSeatTurns: () => {},
    turnExecutorEpoch: () => 0,
    endOnceSeat: () => {},
    findManagedByTarget: () => undefined,
    stopOnceSeat: () => {},
    watchOnceExit: () => {},
    retireOnceSeat: async () => ({ discard: async () => {} }),
    forgetOnceWatch: () => {},
  } satisfies TurnRelayDeps;
  const relay = new TurnRelay(deps);
  const internals = relay as unknown as {
    pendingTurns: Map<string, PendingTurn>;
    completeTurn(key: string, row: PendingTurn, status: string): Promise<{ goalId: string; state: string }>;
  };
  const settled: string[] = [];
  internals.completeTurn = async (key, row, status) => {
    settled.push(`${row.goalId}:${status}`);
    internals.pendingTurns.delete(key);
    return { goalId: row.goalId, state: "succeeded" };
  };
  return { relay, rows: internals.pendingTurns, settled, settles, reads };
}

const put = (rows: Map<string, PendingTurn>, row: PendingTurn): void => { rows.set(goalKey(row.ref), row); };
const has = (rows: Map<string, PendingTurn>, goalId: string): boolean => [...rows.values()].some((row) => row.goalId === goalId);
const head = (relay: TurnRelay): string | undefined => relay.turnPendingFor(seat).turns[0]?.goalId;

{
  const { relay, rows, settled } = rig();
  put(rows, pending("ask-1", 1, { run: "run-1", step: "/ask:size#0", ask: { token: "ask-1" } }));
  put(rows, pending("next-turn", 2, { run: "run-1", step: "/turn:next#0" }));
  const matched = await relay.settleAnsweredAsk({ runId: "run-1", stepKey: "/ask:size#0", token: "ask-1" });
  check("a conforming answer retires its ask relay and the following turn is served without the ask deadline",
    matched && settled.join() === "ask-1:done" && head(relay) === "next-turn", { settled, head: head(relay) });
}

{
  const { relay, rows, settled } = rig();
  put(rows, pending("attempt-1", 1, { run: "run-2", step: "/ask:size#0", ask: { token: "attempt-1" } }));
  put(rows, pending("attempt-2", 2, { run: "run-2", step: "/ask:size#0", ask: { token: "attempt-2" } }));
  put(rows, pending("ordinary", 3, { run: "run-2", step: "/turn:ordinary#0" }));
  const matched = await relay.settleAnsweredAsk({ runId: "run-2", stepKey: "/ask:size#0", token: "attempt-1" });
  check("a nonconforming answer retires only attempt N, so attempt N+1 is served before the following ordinary turn",
    matched && settled.join() === "attempt-1:done" && head(relay) === "attempt-2" && has(rows, "ordinary"),
    { settled, head: head(relay), remaining: [...rows.values()].map((row) => row.goalId) });
}

{
  const { relay, rows, settled } = rig();
  put(rows, pending("ask-3", 1, { run: "run-3", step: "/ask:size#0", ask: { token: "ask-3" } }));
  put(rows, pending("checkpoint-3", 2, { run: "run-3", step: "/checkpoint:approve#0", checkpoint: { token: "checkpoint-3" } }));
  await relay.settleAnsweredAsk({ runId: "run-3", stepKey: "/ask:size#0", token: "ask-3" });
  check("an accepted ask answer does not settle a checkpoint relay",
    settled.join() === "ask-3:done" && has(rows, "checkpoint-3") && head(relay) === "checkpoint-3",
    { settled, remaining: [...rows.values()].map((row) => row.goalId) });
}

{
  const { relay, rows, settled } = rig();
  put(rows, pending("ask-4", 1, { run: "run-4", step: "/ask:size#0", ask: { token: "ask-4" } }));
  const results = await Promise.all([
    relay.settleAnsweredAsk({ runId: "another-run", stepKey: "/ask:size#0", token: "ask-4" }),
    relay.settleAnsweredAsk({ runId: "run-4", stepKey: "/ask:other#0", token: "ask-4" }),
    relay.settleAnsweredAsk({ runId: "run-4", stepKey: "/ask:size#0", token: "another-token" }),
  ]);
  check("an answer for another run, step, or token settles nothing",
    results.every((matched) => !matched) && has(rows, "ask-4") && settled.length === 0,
    { results, settled, remaining: [...rows.values()].map((row) => row.goalId) });
}

{
  const { relay, rows, settled } = rig();
  put(rows, pending("ordinary-goal", 1, { run: "run-identity", step: "/ask:size#0", ask: { token: "different-token" } }));
  const matched = await relay.settleAnsweredAsk({ runId: "run-identity", stepKey: "/ask:size#0", token: "different-token" });
  check("the immediate answer path keeps an ask-shaped ordinary turn whose relay goal is not the attempt token",
    !matched && has(rows, "ordinary-goal") && settled.length === 0, { matched, remaining: [...rows.values()].map((row) => row.goalId) });
}

const observed = await promisify(execFile)(process.execPath, [...process.execArgv, new URL("./answered-ask-turn.observation.ts", import.meta.url).pathname], {
  timeout: 60_000,
  maxBuffer: 1024 * 1024,
});
const gap = Number(/^gap ms: (\d+)$/m.exec(observed.stdout)?.[1]);
check("the runtime resolver's accepted answer reaches the real Manager completion path and releases the next turn before the deadline",
  Number.isFinite(gap) && gap < 10_000 && observed.stdout.includes("manager settle point: entered=false matched=not-entered")
    && observed.stdout.includes("observation finished"),
  observed.stdout);

{
  const accepted = { token: "accepted-token", answerId: "accepted-answer" };
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); };
  const fake = {
    turnRelay: Object.assign(rig().relay, { settleAnsweredAsk: async () => { throw new Error("relay save failed"); } }),
  } as unknown as Manager;
  Object.setPrototypeOf(fake, Manager.prototype);
  let got: unknown;
  try {
    got = await (Manager.prototype as unknown as {
      afterRunAnswer(this: Manager, input: { runId: string; stepKey: string }, result: unknown): Promise<unknown>;
    }).afterRunAnswer.call(fake, { runId: "run", stepKey: "/ask:size#0" }, accepted);
  } finally { console.error = originalError; }
  check("a failed immediate relay settle logs the failure but still reports the durably accepted answer",
    got === accepted && logged.some((line) => line.includes("relay save failed")), logged);
}

{
  const { relay, rows, settled, settles, reads } = rig();
  put(rows, pending("ordinary-goal", 1, { run: "run-reconcile", step: "/ask:size#0", ask: { token: "different-token" } }));
  put(rows, pending("real-ask", 2, { run: "run-reconcile", step: "/ask:real#0", ask: { token: "real-ask" } }));
  settles.set("different-token", "answered");
  settles.set("real-ask", "answered");
  await relay.reconcileAnsweredAsks(seat);
  check("the real pull reconciliation skips a mismatched relay identity and retires a matching answered ask",
    reads.join() === "real-ask" && has(rows, "ordinary-goal") && !has(rows, "real-ask") && settled.join() === "real-ask:done",
    { reads, settled, remaining: [...rows.values()].map((row) => row.goalId) });
}

{
  const { relay, rows, settled, settles, reads } = rig();
  put(rows, pending("ask-1", 1, { run: "run-isolation", step: "/ask:first#0", ask: { token: "ask-1" } }));
  put(rows, pending("ask-2", 2, { run: "run-isolation", step: "/ask:second#0", ask: { token: "ask-2" } }));
  put(rows, pending("turn-3", 3, { run: "run-isolation", step: "/turn:third#0" }));
  settles.set("ask-1", "throw");
  settles.set("ask-2", "answered");
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); };
  try { await relay.reconcileAnsweredAsks(seat); }
  finally { console.error = originalError; }
  check("the real reconciliation isolates a failed first candidate and retires a later answered ask",
    reads.join() === "ask-1,ask-2" && settled.join() === "ask-2:done" && head(relay) === "ask-1"
      && has(rows, "ask-1") && has(rows, "turn-3") && logged.some((line) => line.includes("ask-1 settle read failed")),
    { reads, settled, head: head(relay), remaining: [...rows.values()].map((row) => row.goalId), logged });
}

{
  const pendingReply = { turns: [{ goalId: "still-pending" }], notices: true as const };
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); };
  const fake = {
    turnRelay: {
      servePending: async (_caller: typeof seat, pending: () => typeof pendingReply) => {
        try { throw new Error("settle read failed"); }
        catch (error) { console.error(`! answered ask relay reconciliation: ${(error as Error).message}`); }
        return pending();
      },
    },
    turnPendingFor: () => pendingReply,
  } as unknown as Manager;
  Object.setPrototypeOf(fake, Manager.prototype);
  let got: typeof pendingReply;
  try {
    got = await (Manager.prototype as unknown as {
      serveTurnPending(this: Manager, caller: typeof seat): Promise<typeof pendingReply>;
    }).serveTurnPending.call(fake, seat);
  } finally { console.error = originalError; }
  check("a failed answer reconcile logs the failure and still serves the pending snapshot",
    got === pendingReply && logged.some((line) => line.includes("settle read failed")), logged);
}

const expected = 10;
console.log(`\n${fail === 0 && pass === expected ? "ANSWERED ASK TURN SMOKE OK" : "ANSWERED ASK TURN SMOKE FAILED"} (${pass} passed, ${fail} failed)`);
if (pass + fail !== expected) {
  console.log(`SUITE INCOMPLETE — ran ${pass + fail} of ${expected} cells`);
  process.exit(1);
}
process.exit(fail === 0 ? 0 : 1);
