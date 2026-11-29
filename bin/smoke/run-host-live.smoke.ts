/**
 * Manager-hosted workflow runs (SPEC 14.3) against the REAL manager and the REAL runtime host:
 * `run-start` / `run-resume` / `run-answer` / `run-status` / `run-ps` served on the ep rails, the
 * drive hosted in the manager's process under its own per-run credential, and a manager restart
 * taking a parked run back from its journal.
 *
 * Phase A is a JWT-auth broker: the caller is an `agent` credential carrying `capabilities: [run]`
 * and nothing else, so every reach the family needs is proven from the rows that capability mints.
 * The credential is an ISSUANCE (SPEC 13.15): its rails carry a generation, and a hosted run is
 * admitted under the ceiling that generation was issued for (SPEC 14.8).
 * Phase B is an open broker driven through the shipped `cotal run` client, the path a demo mesh
 * takes. Lives under bin/smoke because it composes the manager AND the runtime (implementations
 * never import each other; the composition root does).
 *
 * Needs nats-server on PATH. Run: pnpm smoke:run-host-live
 */
import { execFile as execFileProc, spawn as spawnProc, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as waitForNodeTimer } from "node:timers/promises";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { workspaceSecretStore } from "@cotal-ai/workspace";

const home = mkdtempSync(join(tmpdir(), "cotal-runhost-home-"));
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
process.env.COTAL_HOME = home;

const { connect, headers, TimeoutError } = await import("@nats-io/transport-node");
const {
  createSpaceAuth, mintCreds, newIdentity, mintLifecycleUid, standaloneConnectOpts, setupSpaceStreams,
  probeConnect, resolveService, invokeCommand, DEV_OWNER, LANG_PROBLEM_DETAIL_KIND, principalKey,
  openRecordsBucket, readCheckpointAnswer, recordCheckpointAnswer, newTakeoverId, runDriverCaller, RUN_ACTIVATION_WAIT_MS, RUN_LAUNCH_DEADLINE_MS,
  mintGeneration, mintAcceptedToken, withIssuerSession, readRunAdmission, EP_UNBOUND_CALLER_AUTHORITY,
  issuedPermitsSubject, issuedPermitsPattern, chatSubject, registry, eventChannel, LEASE_TTL_MS,
  instanceOnlyManagerCapabilities, runCallerCapabilities, createRunAdmission, admissionBucket,
  activateRun, createRunSpec, recordRunProgram, readRunRecord, startTimerWriter, writeRunStatus,
  epfStreamName, goalResultSubject, actionContext, readGoalResult, EpEnvelopeError,
} = await import("../../packages/core/dist/index.js");
const { jetstream, jetstreamManager } = await import("@nats-io/jetstream");
type EpCallerT = import("@cotal-ai/core").EpCaller;
type EpServeContextT = import("@cotal-ai/core").EpServeContext;
type ReplyT = import("@cotal-ai/core").EndpointReply;
type RunStatusViewT = import("@cotal-ai/core").RunStatusView;
type RunListRowT = import("@cotal-ai/core").RunListRow;
type RunJournalRowT = import("@cotal-ai/core").RunJournalRow;
type ConnectorT = import("@cotal-ai/core").Connector;
type LaunchOptsT = import("@cotal-ai/core").LaunchOpts;
type LaunchSpecT = import("@cotal-ai/core").LaunchSpec;
const { authDir, saveSpaceAuth, recordMesh, removeMesh, userAuthStateDir } = await import("@cotal-ai/workspace");
const { agentLifecycleSecretFilePaths } = await import("@cotal-ai/workspace");
const { Manager, RunHosting } = await import("../../implementations/manager/dist/index.js");
// Importing the runtime is what registers the `cotal-lang` run host the manager resolves.
const { MeshHandler, runWorkflow } = await import("../../implementations/runtime/dist/index.js");
const { RunJournalStore } = await import("../../implementations/runtime/dist/journal-store.js");
const { RunScopeAuthority } = await import("../../implementations/runtime/dist/run-scope-authority.js");
const { TURN_RECONNECT_GRACE_MS, watchTurnTransport } = await import("../../implementations/runtime/dist/turn-transport.js");
const { MeshAgent } = await import("@cotal-ai/connector-core");
const { bootBroker } = await import("../../implementations/manager/smoke/_boot-broker.js");
// The delivery daemon: the liveness oracle a manager restart on an auth mesh verify-evicts through
// (SPEC 13.1), and the timer writer a checkpoint's deadline schedule is armed by.
const { bootDeliveryDaemon } = await import("../../implementations/manager/smoke/_boot-delivery.js");
const { recordOwnedSeat, awaitSeatsExited, killVerifiedSeats } = await import("./_owned-seats.js");
type OwnedSeatT = import("./_owned-seats.js").OwnedSeat;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const execFile = promisify(execFileProc);

let pass = 0, fail = 0;
const c = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};
const denied = (e: unknown): boolean => /permissions? violation/i.test(String((e as Error)?.message));
const until = async <T>(read: () => Promise<T | undefined>, ms: number): Promise<T | undefined> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined || Date.now() > deadline) return v;
    await wait(200);
  }
};

const PURE = 'const xs = [1, 2, 3];\nlog("doubled", xs.map((x) => x * 2));\n';
const CHECKPOINT = 'const d = await checkpoint("approve", "Ship it?");\nlog("resolved", d.status);\n';
const ASK_TWO = 'const asked = await spawn("asked");\nconst other = await spawn("other");\nconst v = await ask(asked, { name: "size", schema: { estimate: "number" }, deadline: "2m" });\nlog("resolved", v.estimate, other.agent);\n';
const BROKEN = 'log("unclosed"\n';
const COMPUTED_PLACEMENT = 'const id = "abcdefghijklmnopqrstuvwxyz"; await spawn("a", { placement: { endpoint: "manager", instanceId: id } });\n';
const TRAILING_SPREAD_PLACEMENT = 'const extra = { placement: { endpoint: "other", instanceId: "zzzzzzzzzzzzzzzzzzzzzzzzzz" } }; await spawn("a", { placement: { endpoint: "manager", instanceId: "abcdefghijklmnopqrstuvwxyz" }, ...extra });\n';
const CONDITIONAL_OPTIONS_PLACEMENT = 'const which = true; await spawn("a", which ? { placement: { endpoint: "other", instanceId: "zzzzzzzzzzzzzzzzzzzzzzzzzz" } } : { placement: { endpoint: "manager", instanceId: "abcdefghijklmnopqrstuvwxyz" } });\n';
const VARIABLE_OPTIONS_PLACEMENT = 'let opts = { placement: { endpoint: "manager", instanceId: "abcdefghijklmnopqrstuvwxyz" } }; opts = { placement: { endpoint: "other", instanceId: "zzzzzzzzzzzzzzzzzzzzzzzzzz" } }; await spawn("a", opts);\n';
const FUNCTION_OPTIONS_PLACEMENT = 'function options() { return { placement: { endpoint: "other", instanceId: "zzzzzzzzzzzzzzzzzzzzzzzzzz" } }; } await spawn("a", options());\n';

const kids: ChildProcess[] = [];
const scratch: string[] = [home];
let rc = 1;

// Seat processes this suite's managers spawned, each recorded with its start identity from the
// managers' own handles. `_owned-seats.ts` judges them by the shipped identity rule.
const ownedSeats: OwnedSeatT[] = [];

type HostConnection = Awaited<ReturnType<typeof connect>>;
type HostDrive = import("@cotal-ai/core").RunHostDrive;
type TurnSeat = { id: string; lifecycleUid: string; issued?: { generation: string }; handle: { pid?: number } };
type HostedTurnSlot = { nc: HostConnection; mediatorNc: HostConnection; drive: HostDrive };
type HostedTurnHarness = { agents: Map<string, TurnSeat>; runHosting: { runs: Map<string, HostedTurnSlot> } };
type TurnClient = { connected: boolean; dial(server: unknown): Promise<void>; publish(subject: string, data: Uint8Array, options?: unknown): void };
const turnClient = (nc: HostConnection) => (nc as unknown as { protocol: TurnClient }).protocol;
const dialBroker = (servers: string, creds: string, maxReconnectAttempts: number) => connect({
  servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts,
});

async function turnOutageCells(manager: InstanceType<typeof Manager>, broker: typeof brokerA,
  space: string, root: string, readTurnState: (runId: string, goalId: string) => Promise<string | undefined>,
  start: (source: string) => Promise<string>, show: (runId: string) => Promise<RunStatusViewT | undefined>,
): Promise<void> {
  const host = manager as unknown as HostedTurnHarness;
  const terminal = (v: RunStatusViewT | undefined) => v?.journal.find((row): row is Extract<RunJournalRowT, { kind: "step" }> =>
    row.kind === "step" && row.effect === "turn" && row.state === "settled");
  const startTurn = (name: string, deadline: string) => start(`const seat = await spawn("${name}", { events: false }); await turn(seat, { name: "ready", deadline: "${deadline}" });`);
  const accepted = async (name: string, runId: string) => {
    const parked = await until(async () => (await show(runId))?.journal.find(row =>
      row.kind === "step" && row.effect === "turn" && row.state === "pending" && row.deadlineAt !== undefined), 20_000);
    if (parked?.kind !== "step" || parked.deadlineAt === undefined)
      throw new Error(`turn on ${name} did not park: ${JSON.stringify((await show(runId))?.status)}`);
    const seat = host.agents.get(name);
    if (seat?.handle.pid === undefined) throw new Error(`turn on ${name} has no live seat process`);
    ownedSeats.push(recordOwnedSeat(name, seat.handle.pid));
    const creds = readFileSync(agentLifecycleSecretFilePaths(root, space, name, seat.lifecycleUid).creds, "utf8");
    const caller = { owner: DEV_OWNER, actor: seat.id, uid: seat.lifecycleUid, ...(seat.issued ? { generation: seat.issued.generation } : {}) } as EpCallerT;
    const self = async (command: string, args?: Record<string, unknown>) => {
      const conn = await dialBroker(broker.servers, creds, 0);
      try {
        const service = await resolveService(conn, space, "manager", caller, { deadlineMs: 8_000 });
        return (await invokeCommand(conn, space, service, command, args, {
          target: { mode: "self" }, deadlineMs: 8_000, currentEpoch: async () => service.responder.epoch,
        })).reply;
      } finally { await conn.close(); }
    };
    const pull = async () => ((await self("turn-pending")).data as { turns?: { goalId: string }[] } | undefined)?.turns?.[0]?.goalId;
    const goalId = await pull();
    const slot = host.runHosting.runs.get(runId);
    if (goalId === undefined || slot === undefined) throw new Error(`turn on ${name} has no pending relay`);
    return { runId, seat, goalId, slot, mediator: slot.mediatorNc, drive: slot.drive, pull, self, deadlineAt: parked.deadlineAt };
  };
  const prepare = async (name: string, deadline: string) => accepted(name, await startTurn(name, deadline));
  const unanswered = await prepare("turn-unanswered", "5m");
  const result = goalResultSubject(space, { endpoint: "manager", caller: runDriverCaller(unanswered.runId), goalId: unanswered.goalId });
  const client = turnClient(unanswered.mediator);
  const publish = client.publish;
  let dropped = 0;
  let stayedConnected = true;
  client.publish = function (subject, data, options) {
    if (subject === `$JS.API.STREAM.MSG.GET.${epfStreamName(space)}`
      && JSON.parse(new TextDecoder().decode(data)).last_by_subj === result) {
      stayedConnected &&= client.connected;
      dropped++;
      return;
    }
    publish.call(this, subject, data, options);
  };
  try {
    const failed = await until(async () => terminal(await show(unanswered.runId)), 60_000);
    c("six unanswered reads on a connected hosted turn still fail with L4026",
      stayedConnected && dropped === 6 && failed?.errorCode === "L4026", { dropped, stayedConnected, failed });
  } finally { client.publish = publish; }

  const yieldAndRead = async (turn: Awaited<ReturnType<typeof prepare>>) => {
    const same = await until(() => turn.pull().catch(() => undefined), 15_000);
    const yielded = same === turn.goalId ? await turn.self("turn-yield", { goalId: same, status: "done" }) : undefined;
    return { same, succeeded: (yielded?.data as { state?: string } | undefined)?.state === "succeeded", yielded };
  };
  const completed = async (runId: string) => until(async () => {
    const view = await show(runId);
    return view?.status?.state === "completed" ? view : undefined;
  }, 30_000);
  const sameAttempt = (view: RunStatusViewT | undefined) => view?.status?.epoch === 1 && terminal(view)?.outcome === "ok";
  for (const mode of ["restore", "cancel", "timeout"] as const) {
    const turn = await prepare(`turn-journal-${mode}`, "5m");
    c(mode === "timeout" ? "the manager automatically resumes after the journal bound and records the durable yield"
      : `a disconnected journal alone handles ${mode} after a durable seat yield`,
      await checkTurnJournalOnly(turn.slot, turn.runId, async () => (await yieldAndRead(turn)).succeeded, show, mode));
  }
  await checkTurnScopeRecovery("race", start, show, accepted, yieldAndRead, readTurnState);
  await checkTurnScopeRecovery("race", start, show, accepted, yieldAndRead, readTurnState, true);
  await checkTurnScopeRecovery("parallel", start, show, accepted, yieldAndRead, readTurnState);
  const closed = await prepare("turn-closed", "5m");
  await closed.mediator.close();
  const fault = await until(async () => terminal(await show(closed.runId)), 10_000);
  const closeOutcome = await outcomeWithin(closed.drive, 5_000);
  c("a permanently closed mediator produces an immediate L4000 naming the cause",
    fault?.errorCode === "L4000" && closeOutcome?.status === "failed"
      && closeOutcome.error.message.includes("broker client closed permanently"), { fault, closeOutcome });

  const control = await prepare("turn-control", "5m");
  const long = await prepare("turn-reconnect", "4h");
  const cancelled = await prepare("turn-cancelled", "4h");
  const late = holdTurnEntry();
  let unblock = () => {};
  let stopObserving = () => {};
  try {
    const lateRunId = await startTurn("turn-late", "2m");
    const lateSlot = host.runHosting.runs.get(lateRunId);
    if (!lateSlot || !await until(async () => late.reached() ? true : undefined, 15_000))
      throw new Error("the late-entry turn did not reach the handler");
    const bounded = await prepare("turn-bounded", "90s");
    let refusedWhileAway = false;
    let refusedAt = 0;
    const boundedAppend = observeTurnAppend(bounded.runId, () => {
      refusedWhileAway = !turnClient(bounded.mediator).connected;
      refusedAt = Date.now();
    });
    stopObserving = boundedAppend.stop;
    const ordered = await prepare("turn-ordered", "40s");
    const short = await prepare("turn-expires", "10s");
    unblock = holdTurnDial(ordered.mediator);
    const unblockBound = holdTurnDial(bounded.mediator);
    const unblockOrdered = unblock;
    unblock = () => { unblockOrdered(); unblockBound(); };
    let enteredDisconnected = false;
    let stoppedAcrossDeadline = false;
    let boundedDisconnectedAt: number | undefined;
    await broker.interrupt(async () => {
      const stoppedAt = performance.now();
      const stoppedAtWall = Date.now();
      enteredDisconnected = await until(async () => turnClient(lateSlot.mediatorNc).connected ? undefined : true, 5_000) === true;
      boundedDisconnectedAt = await until(async () => turnClient(bounded.mediator).connected ? undefined : Date.now(), 5_000);
      late.open();
      await wait(Math.max(0, 12_000 - (performance.now() - stoppedAt)));
      stoppedAcrossDeadline = stoppedAtWall < short.deadlineAt && Date.now() >= short.deadlineAt;
    });
    const yielded = await yieldAndRead(ordered);
    const beforeDeadline = Date.now() < ordered.deadlineAt && !turnClient(ordered.mediator).connected;
    const controlYield = await yieldAndRead(control);
    c("a 12-second broker stop keeps the original hosted turn and attempt",
      controlYield.succeeded && sameAttempt(await completed(control.runId)), controlYield);
    await wait(Math.max(0, ordered.deadlineAt - Date.now() + 1_000));
    const stillAway = !turnClient(ordered.mediator).connected;
    unblockOrdered();
    c("a yield committed before the deadline wins after the mediator reconnects past it",
      beforeDeadline && stillAway && yielded.succeeded && sameAttempt(await completed(ordered.runId)), { beforeDeadline, stillAway, yielded });
    const lateYield = await yieldAndRead(await accepted("turn-late", lateRunId));
    c("a turn that enters on an already disconnected mediator submits and completes after reconnect",
      enteredDisconnected && lateYield.succeeded && sameAttempt(await completed(lateRunId)), { enteredDisconnected, lateYield });
    const expired = await until(async () => terminal(await show(short.runId)), 45_000);
    c("a deadline elapsed during the broker stop settles from durable evidence after reconnect",
      stoppedAcrossDeadline && expired?.errorCode === "L4003" && (expired.endedAt ?? 0) >= short.deadlineAt, expired);
    const refusal = await until(async () => boundedAppend.refusal(), Math.max(0, bounded.deadlineAt + TURN_RECONNECT_GRACE_MS + 10_000 - Date.now()));
    c("an unavailable mediator past the deadline and recovery grace declines the turn verdict",
      boundedDisconnectedAt !== undefined && boundedDisconnectedAt < bounded.deadlineAt && refusedWhileAway
        && refusedAt >= bounded.deadlineAt + TURN_RECONNECT_GRACE_MS - 250
        && refusal?.name === "TurnSettlementReleased" && refusal.message.includes("L5026 the broker did not reconnect within the turn's recovery window"),
      { refusal: refusal?.message, boundedDisconnectedAt, deadlineAt: bounded.deadlineAt, refusedAt, refusedWhileAway });
    unblockBound();
    const bound = await outcomeWithin(bounded.drive, 20_000);
    const recovered = await until(async () => {
      const view = await show(bounded.runId);
      return view?.status?.state === "failed" ? view : undefined;
    }, 40_000);
    const successor = recovered?.journal.find(row => row.kind === "activation" && row.epoch === 2);
    const verdict = terminal(recovered);
    c("the manager automatically resumes after the mediator bound and records the durable expiry",
      bound?.status === "released" && bound.brokerInterrupted === true && recovered?.status?.epoch === 2
        && successor !== undefined && verdict?.errorCode === "L4003" && verdict.n > successor.n,
      { bound, status: recovered?.status, successor, verdict });
  } finally { stopObserving(); unblock(); late.open(); }
  const cancelAppend = observeTurnAppend(cancelled.runId);
  try { await broker.interrupt(async () => {
    const started = performance.now();
    await until(async () => turnClient(cancelled.mediator).connected ? undefined : true, 5_000);
    cancelled.drive.cancel("cancelled while the broker was stopped");
    const refusal = await until(async () => cancelAppend.refusal(), 5_000);
    c("host cancellation during the stop promptly declines the pending turn's verdict",
      refusal?.message.includes("L5026 cancelled while the broker was stopped") === true, refusal?.message);
    await wait(Math.max(0, 180_000 - (performance.now() - started)));
    process.kill(long.seat.handle.pid!, 0);
  }); } finally { cancelAppend.stop(); }
  const longYield = await yieldAndRead(long);
  c("a hosted turn completes on the original goal and run attempt after a 180-second broker stop",
    longYield.succeeded && sameAttempt(await completed(long.runId)), longYield);
  const cancelledOutcome = await outcomeWithin(cancelled.drive, 20_000);
  const cancelledView = await show(cancelled.runId);
  c("the journal still has the pending turn after cancellation during disconnection",
    cancelledOutcome?.status === "released" && !cancelledOutcome.brokerInterrupted && cancelledView?.status?.state === "released"
      && turnStillPending(cancelledView), { cancelledOutcome, status: cancelledView?.status });
}

async function checkTurnScopeRecovery<T extends { runId: string; goalId: string; mediator: HostConnection; drive: HostDrive }>(
  scope: "race" | "parallel", start: (source: string) => Promise<string>,
  show: (id: string) => Promise<RunStatusViewT | undefined>,
  accepted: (name: string, id: string) => Promise<T>, yieldSeat: (turn: T) => Promise<{ succeeded: boolean }>,
  readTurnState: (runId: string, goalId: string) => Promise<string | undefined>, pastBound = false,
): Promise<void> {
  const name = pastBound ? "turn-race-bound" : `turn-${scope}`;
  const sleep = MeshHandler.prototype.sleep;
  const performTurn = MeshHandler.prototype.turn;
  let turnDispatches = 0;
  MeshHandler.prototype.turn = function (req, ctx) {
    if (ctx.key.name === `${name}-ready`) turnDispatches++;
    return performTurn.call(this, req, ctx);
  };
  let unblockSleep!: () => void;
  const gate = new Promise<void>(resolve => { unblockSleep = resolve; });
  let unblockAfter!: () => void;
  const afterGate = new Promise<void>(resolve => { unblockAfter = resolve; });
  let sleeping = false;
  let after = 0;
  let mediatorAway = false;
  MeshHandler.prototype.sleep = async function (req, ctx) {
    if (ctx.key.name === `${name}-gate`) { sleeping = true; await gate; return null; }
    if (ctx.key.name === `${name}-after`) { after++; await afterGate; return null; }
    if (ctx.key.name === `${name}-before`) return null;
    return sleep.call(this, req, ctx);
  };
  let open = () => {};
  let stop = () => {};
  let restoreCancel = () => {};
  try {
    const id = await start(`const seat = await spawn("${name}", { events: false });
      await ${scope}({
        worker: async () => {
          await sleep("1s", { name: "${name}-gate" });
          ${scope === "parallel" ? `await sleep("1s", { name: "${name}-after" });` : ""}
          return "finished";
        },
        seat: async () => {
          ${pastBound ? `for (const n of [1, 2, 3]) { await sleep("1s", { name: "${name}-before" }); }` : ""}
          await turn(seat, { name: "${name}-ready", deadline: "${scope === "parallel" ? "45s" : "2m"}" });
        }
      }, { name: "scope" });
      ${scope === "race" ? `await sleep("1s", { name: "${name}-after" });` : ""}`);
    const turn = await accepted(name, id);
    if (!await until(async () => sleeping ? true : undefined, 10_000)) throw new Error(`${name}: sibling never reached its gate`);
    const append = observeTurnAppend(id);
    stop = append.stop;
    open = holdTurnDial(turn.mediator);
    void turn.mediator.reconnect().catch(() => undefined);
    mediatorAway = await until(async () => !turnClient(turn.mediator).connected ? true : undefined, 5_000) === true;
    let passed: boolean;
    if (scope === "race") {
      unblockSleep();
      const attempted = await until(async () => append.entered(), 8_000);
      const stillAway = !turnClient(turn.mediator).connected;
      const pendingWhileAway = (await readTurnState(id, turn.goalId)) === undefined;
      const drop = pastBound ? dropTurnCancels(turn.mediator, turn.goalId) : undefined;
      if (drop !== undefined) restoreCancel = drop.restore;
      open();
      const refusal = pastBound ? await until(async () => append.refusal(), TURN_RECONNECT_GRACE_MS + 5_000) : undefined;
      const reachedAfter = await until(async () => after > 0 ? true : undefined, 20_000);
      const beforeCompletion = await show(id);
      const managerVerdict = reachedAfter ? await readTurnState(id, turn.goalId) : undefined;
      unblockAfter();
      const done = await outcomeWithin(turn.drive, 25_000);
      const view = await until(async () => {
        const observed = await show(id);
        return observed?.status?.state === "completed" ? observed : undefined;
      }, 25_000);
      const successor = view?.journal.find(row => row.kind === "activation" && row.epoch === 2);
      const cancelled = view?.journal.find(row => row.kind === "step" && row.effect === "turn" && row.status === "cancelled");
      const replayed = pastBound && refusal?.message.startsWith("L5026 the Manager did not acknowledge withdrawal") === true
        && (drop?.count() ?? 0) > 0 && done?.status === "released" && done.brokerInterrupted === true && turnDispatches === 1
        && successor !== undefined && cancelled !== undefined && cancelled.n > successor.n;
      passed = mediatorAway && stillAway && attempted !== undefined && append.status() === "cancelled" && pendingWhileAway
        && managerVerdict === "cancelled" && reachedAfter === true && beforeCompletion?.status?.state === "running"
        && (pastBound ? replayed : append.refusal() === undefined && done?.status === "completed") && view?.status?.epoch === (pastBound ? 2 : 1)
        && cancelled !== undefined;
      c(pastBound ? "a race released when the Manager does not answer withdraws its losing relay during replay without redispatch"
        : "a race loser cancelled during mediator reconnect is withdrawn before its original run completes", passed,
        { mediatorAway, stillAway, attempted, pendingWhileAway, dropped: drop?.count(), refusal: refusal?.message, managerVerdict, reachedAfter, turnDispatches, done, status: view?.status });
    } else {
      const yielded = await yieldSeat(turn);
      const refusal = await until(async () => append.refusal(), 85_000);
      const stillAway = !turnClient(turn.mediator).connected;
      unblockSleep();
      const released = await outcomeWithin(turn.drive, 15_000);
      const stoppedBeforeNext = after === 0;
      unblockAfter();
      open();
      const view = await until(async () => {
        const observed = await show(id);
        return observed?.status?.state === "completed" ? observed : undefined;
      }, 40_000);
      const activation = view?.journal.find(row => row.kind === "activation" && row.epoch === 2);
      const next = view?.journal.filter((row): row is Extract<RunJournalRowT, { kind: "step" }> =>
        row.kind === "step" && row.name === `${name}-after`);
      passed = mediatorAway && yielded.succeeded && stillAway && refusal?.message.startsWith("L5026 ") === true
        && released?.status === "released" && released.reason.name === "TurnSettlementReleased" && released.brokerInterrupted === true
        && view?.status?.epoch === 2 && stoppedBeforeNext && after === 1
        && activation !== undefined && next?.some(row => row.state === "settled" && row.outcome === "ok") === true
        && next.every(row => row.n > activation.n);
      c("L5026 stops a parallel sibling at its next effect and the recovered attempt completes", passed,
        { mediatorAway, yielded, stillAway, refusal: refusal?.message, released, stoppedBeforeNext, after, status: view?.status });
    }
  } finally { open(); unblockSleep(); unblockAfter(); stop(); restoreCancel(); MeshHandler.prototype.sleep = sleep; MeshHandler.prototype.turn = performTurn; }
}

function dropTurnCancels(nc: HostConnection, goalId: string) {
  const client = turnClient(nc);
  const publish = client.publish;
  let dropped = 0;
  client.publish = function (subject, data, options) {
    if (subject.includes(".cancel.") && JSON.parse(new TextDecoder().decode(data)).args?.goalId === goalId) {
      dropped++;
      return;
    }
    publish.call(this, subject, data, options);
  };
  return { count: () => dropped, restore: () => { client.publish = publish; } };
}

function turnStillPending(view: RunStatusViewT | undefined): boolean {
  const turns = view?.journal.filter((row): row is Extract<RunJournalRowT, { kind: "step" }> =>
    row.kind === "step" && row.effect === "turn");
  return turns?.some(row => row.state === "pending") === true && !turns.some(row => row.state === "settled");
}

function observeTurnAppend(runId: string, onRefusal?: () => void) {
  const append = RunJournalStore.prototype.append;
  let enteredAt: number | undefined;
  let refusal: Error | undefined;
  let status: string | undefined;
  RunJournalStore.prototype.append = function (entry) {
    const result = append.call(this, entry);
    if (entry.run === runId && entry.kind === "turn" && entry.state === "settled") {
      enteredAt = performance.now();
      status = entry.status;
      void result.catch((error: Error) => { refusal = error; onRefusal?.(); });
    }
    return result;
  };
  return { entered: () => enteredAt, status: () => status, refusal: () => refusal, stop: () => { RunJournalStore.prototype.append = append; } };
}

async function checkTurnJournalOnly(
  slot: HostedTurnSlot, runId: string, yieldSeat: () => Promise<boolean>,
  show: (runId: string) => Promise<RunStatusViewT | undefined>, mode: "restore" | "cancel" | "timeout",
): Promise<boolean> {
  const open = holdTurnDial(slot.nc);
  const append = observeTurnAppend(runId);
  try {
    void slot.nc.reconnect().catch(() => undefined);
    const disconnected = await until(async () => !turnClient(slot.nc).connected ? true : undefined, 5_000);
    if (!disconnected || !turnClient(slot.mediatorNc).connected || !(await yieldSeat())) {
      console.log("  journal-only setup", { mode, disconnected, mediatorConnected: turnClient(slot.mediatorNc).connected });
      return false;
    }
    const started = await until(async () => append.entered(), 10_000);
    if (started === undefined || turnClient(slot.nc).connected || !turnClient(slot.mediatorNc).connected) {
      console.log("  journal-only append not isolated", { mode, started, journalConnected: turnClient(slot.nc).connected, mediatorConnected: turnClient(slot.mediatorNc).connected });
      return false;
    }
    const view = await show(runId);
    if (!turnStillPending(view)) {
      console.log("  journal-only pending state missing", { mode, journal: view?.journal });
      return false;
    }
    if (mode === "restore") {
      open();
      const settled = await until(async () => {
        const v = await show(runId);
        return v?.status?.state === "completed" ? v : undefined;
      }, 20_000);
      console.log("  journal-only restore observation", { mode, epoch: settled?.status?.epoch, state: settled?.status?.state });
      return settled?.status?.epoch === 1 && settled.journal.some(r => r.kind === "step" && r.effect === "turn" && r.outcome === "ok");
    }
    if (mode === "cancel") slot.drive.cancel("journal-only cancellation");
    const refusal = await until(async () => append.refusal(), mode === "cancel" ? 5_000 : TURN_RECONNECT_GRACE_MS + 10_000);
    const expected = mode === "cancel" ? "journal-only cancellation" : "did not reconnect in time to record the turn";
    const bounded = mode === "cancel" || performance.now() - started >= TURN_RECONNECT_GRACE_MS - 250;
    const journalConnected = turnClient(slot.nc).connected;
    const keptPending = turnStillPending(await show(runId));
    open();
    const outcome = await outcomeWithin(slot.drive, 20_000);
    const state = mode === "timeout" ? "completed" : "released";
    const recovered = await until(async () => {
      const v = await show(runId);
      return v?.status?.state === state ? v : undefined;
    }, 40_000);
    console.log("  journal-only release observation", { mode, elapsedMs: Math.round(performance.now() - started), journalConnected, keptPending, refusal: refusal?.message, outcome, status: recovered?.status });
    return refusal?.message.includes(expected) === true && bounded && !journalConnected && keptPending
      && outcome?.status === "released" && (mode === "timeout"
        ? outcome.brokerInterrupted === true && recovered?.status?.epoch === 2
          && recovered.journal.some(r => r.kind === "step" && r.effect === "turn" && r.outcome === "ok")
        : !outcome.brokerInterrupted && recovered?.status?.epoch === 1 && turnStillPending(recovered));
  } finally { append.stop(); open(); }
}

function holdTurnEntry() {
  const turn = MeshHandler.prototype.turn;
  let reached = false;
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  MeshHandler.prototype.turn = async function (req, ctx) {
    if (req.agent.agent.startsWith("turn-late#")) { reached = true; await gate; }
    return turn.call(this, req, ctx);
  };
  return { reached: () => reached, open: () => { MeshHandler.prototype.turn = turn; open(); } };
}

function holdTurnDial(nc: HostConnection): () => void {
  const client = turnClient(nc);
  const dial = client.dial;
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  client.dial = async function (server) { await gate; return dial.call(this, server); };
  return () => { client.dial = dial; unblock(); };
}

function timeoutFirstAskArm() {
  const pause = RunScopeAuthority.prototype.pause;
  let attempts = 0;
  RunScopeAuthority.prototype.pause = async function (token, operation) {
    const entry = await pause.call(this, token, operation);
    if (operation === "mint" && entry.kind === "ask" && entry.name === "size" && ++attempts === 1)
      throw new TimeoutError();
    return entry;
  };
  return { attempts: () => attempts, restore: () => { RunScopeAuthority.prototype.pause = pause; } };
}

async function checkDisconnectedWatcher(servers: string, creds: string) {
  const nc = await dialBroker(servers, creds, -1);
  const open = holdTurnDial(nc);
  try {
    void nc.reconnect().catch(() => undefined);
    const disconnected = await until(async () => !turnClient(nc).connected ? true : undefined, 5_000);
    const transport = watchTurnTransport(nc);
    const initiallyAway = transport.reconnecting();
    await wait(300);
    const stayedAway = transport.reconnecting() && !turnClient(nc).connected;
    open();
    const restored = await until(async () => !transport.reconnecting() && turnClient(nc).connected ? true : undefined, 10_000);
    c("a turn watcher created while a real client is disconnected waits for its reconnect", disconnected === true && initiallyAway && stayedAway && restored === true,
      { disconnected, initiallyAway, stayedAway, restored });
  } finally { open(); await nc.close(); }
}

async function outcomeWithin(drive: HostDrive, ms: number): Promise<Awaited<HostDrive["done"]> | undefined> {
  const timer = new AbortController();
  try { return await Promise.race([drive.done, waitForNodeTimer(ms, undefined, { signal: timer.signal })]); }
  finally { timer.abort(); }
}

// ── Phase A: JWT-auth broker, the `run` capability alone ─────────────────────────────────────
const spaceA = `runhost-${Math.random().toString(36).slice(2, 8)}`;
const auth = await createSpaceAuth(spaceA);
const brokerA = await bootBroker(auth);
async function seedCompletedHistory(): Promise<void> {
  const instanceId = mintLifecycleUid();
  const now = Date.now();
  const pins = { seed: "history", startedAt: now, yieldEvery: 1, stepBudget: 1, effectCeiling: 1, languageVersion: "1" };
  // Two keys per run put the inherited checkpoint records on a later batch page.
  for (let i = 0; i < 520; i++) {
    const runId = `run-history-${i}`;
    const takeoverId = newTakeoverId();
    const creds = await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId, takeoverId, instanceId, epoch: 1 } });
    const writer = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    try {
      const kv = await openRecordsBucket(writer, spaceA);
      const observedSpecRevision = await createRunSpec(kv, "manager", runId, { pins, createdAt: now });
      await writeRunStatus(kv, "manager", runId, { observedSpecRevision, state: "completed", holder: `fixture.${takeoverId}`, epoch: 1, fencingToken: 1, journalHigh: 1, at: now });
    } finally { await writer.close(); }
  }
}
const wsA = mkdtempSync(join(tmpdir(), "cotal-runhost-wsA-"));
scratch.push(wsA);
mkdirSync(join(wsA, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(wsA), auth);
for (const name of ["asked", "other"])
  writeFileSync(join(wsA, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\nagent: run-answer-stub\ncapabilities: []\n---\n`);
const stub = resolve("implementations/manager/smoke/e2e-stub.mjs");
const envFor = (o: LaunchOptsT): Record<string, string> => ({
  COTAL_SPACE: o.space,
  COTAL_SERVERS: String(o.servers ?? brokerA.servers),
  COTAL_CREDS: String(o.creds),
  COTAL_ID: String(o.id),
  COTAL_NAME: o.name,
  PATH: process.env.PATH ?? "",
  ...(o.lifecycleUid ? { COTAL_LIFECYCLE_UID: o.lifecycleUid } : {}),
});
const runAnswerStub: ConnectorT = {
  kind: "connector", name: "run-answer-stub", requires: ["node"], eventChannel,
  buildLaunch: (o): LaunchSpecT => ({ command: "node", args: [stub], env: envFor(o) }),
};
registry.register(runAnswerStub);

let mgr: InstanceType<typeof Manager> | undefined;
let mgrB: InstanceType<typeof Manager> | undefined;
let nc: Awaited<ReturnType<typeof connect>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
try {
  await setupSpaceStreams({ servers: brokerA.servers, space: spaceA, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  recordMesh({ space: spaceA, server: brokerA.servers, root: wsA, mode: "auth", ts: new Date().toISOString() });
  const startFile = join(wsA, "start.cotal.js");
  writeFileSync(startFile, PURE);
  const noManager = await execFile(process.execPath, [resolve("bin/dist/cotal.js"), "r", "start", startFile, "--json"], {
    cwd: wsA, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" }, timeout: 30_000,
  }).catch((error: { code?: number; stdout?: string }) => error);
  const noManagerError = JSON.parse(noManager.stdout || "{}").error;
  c("A0. Hosted start still points to the manager on a static-auth mesh without one",
    "code" in noManager && noManager.code === 2 && noManagerError?.code === "TARGET_UNAVAILABLE"
      && noManagerError?.remedy.endsWith("a stack started with --no-manager has none"), noManager);
  delivery = await bootDeliveryDaemon({
    space: spaceA, servers: brokerA.servers, auth,
    reloadStoreIdentity: workspaceSecretStore(wsA).identity,
  });
  const deliveryBootAt = Date.now();
  mgr = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
  await mgr.start();

  const id = newIdentity();
  const uid = mintLifecycleUid();
  // An issued caller: the mint stages and releases its evidence over an issuer session before the
  // material exists, and the caller carries the generation so its requests ride `ep.v1`. The
  // evidence names no lifecycle source (this credential has no ledger family), so its liveness
  // is the credential's own expiry. Like a seat spawned with its event plane, it posts its own
  // event channel, and it holds the worker role as a capability and one endpoint command, so a run
  // it starts may hand all three on (SPEC 14.8, 13.15).
  const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
  const caller: EpCallerT = { owner: DEV_OWNER, actor: id.id, uid, generation: issued.generation } as EpCallerT;
  const creds = await withIssuerSession({ servers: brokerA.servers, space: spaceA, auth, tls: false }, (s) =>
    mintCreds(auth, id, "agent", { lifecycleUid: uid, capabilities: ["run", "role:worker"], endpointCapabilities: [{ endpoint: "com.example.orders", command: "list" }], allowPublish: [eventChannel({ owner: DEV_OWNER, actor: id.id })], expiresInSeconds: 3600, issued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
  nc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  const service = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
  const call = async (command: string, args?: Record<string, unknown>): Promise<ReplyT> =>
    (await invokeCommand(nc!, spaceA, service, command, args, {
      deadlineMs: 30_000, currentEpoch: async () => 0,
      ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
    })).reply;
  const status = async (runId: string): Promise<RunStatusViewT | undefined> => {
    const r = await call("run-status", { runId });
    return r.ok ? r.data as RunStatusViewT : undefined;
  };
  const stateOf = (v: RunStatusViewT | undefined) => v?.status?.state;
  type StepRow = Extract<RunJournalRowT, { kind: "step" }>;
  const pending = (v: RunStatusViewT | undefined, asks: string): StepRow | undefined =>
    v?.journal.find((r): r is StepRow => r.kind === "step" && r.state === "pending" && r.asks === asks);
  const pendingStep = (v: RunStatusViewT | undefined, step: string): StepRow | undefined =>
    v?.journal.find((r): r is StepRow => r.kind === "step" && r.state === "pending" && r.step === step);

  console.log("A1. a program that does not validate is refused with the language's own records");
  {
    const r = await call("run-start", { source: BROKEN, file: "broken.cotal.js" });
    const details = ((r.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; code?: string }>;
    c("run-start refuses an invalid program as bad-request", r.ok === false && r.error?.code === "bad-request", r.error);
    c("and the refusal carries each problem as an ai.cotal.lang.problem detail with its code",
      details.length > 0 && details.every((d) => d.kind === LANG_PROBLEM_DETAIL_KIND && /^L\d{4}$/.test(String(d.code))), details);
    const wheres = details.map((d) => (d as { where?: { file?: unknown; line?: unknown; frame?: unknown } }).where);
    c("each problem names its file and line and carries no rendered source frame (the caller holds the source)",
      wheres.every((w) => typeof w?.file === "string" && typeof w.line === "number" && !("frame" in (w as object))), wheres);
    const syntaxFile = "syntax.cotal.js";
    writeFileSync(join(wsA, syntaxFile), "const answer = 42\nconst broken =\n  )\n");
    const startSyntax = (mode: "--json" | "--plain") => execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", "start", "--file", syntaxFile, mode], {
      cwd: wsA, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, timeout: 30_000,
    }).then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: { code: number; stdout: string; stderr: string }) => error);
    const syntaxJson = await startSyntax("--json");
    const syntax = (() => { try { return JSON.parse(syntaxJson.stdout); } catch { return undefined; } })();
    const problem = syntax?.error?.cause?.detail?.[0];
    c("hosted start JSON carries the syntax diagnostic and writes nothing to stderr",
      syntaxJson.code === 1 && syntaxJson.stderr === "" && syntax?.outcome === "refused" && syntax.error?.code === "SCHEMA_INVALID"
        && syntax.error.cause?.code === "bad-request" && syntax.error.cause.detail?.length === 1
        && problem?.kind === LANG_PROBLEM_DETAIL_KIND && problem.code === "L1008" && problem.title === "Invalid syntax or newline hazard"
        && problem.where?.file === syntaxFile && problem.where.line === 3 && problem.where.column === 3
        && problem.cause?.includes("Unexpected token") && problem.fix === "Fix the syntax at the marked position.", syntaxJson);
    const syntaxPlain = await startSyntax("--plain");
    c("hosted start still prints the language problem in plain mode", syntaxPlain.code === 1 && syntaxPlain.stdout === ""
      && syntaxPlain.stderr.includes("L1008 Invalid syntax or newline hazard (syntax.cotal.js:3:3)")
      && syntaxPlain.stderr.includes("fix: Fix the syntax at the marked position."), syntaxPlain);
    const ps = await call("run-ps");
    c("nothing was recorded for it", ps.ok === true && (ps.data as RunListRowT[]).length === 0, ps.data);
  }

  console.log("A1a. hosted placement authority must be literal before credential minting");
  {
    const computed = await call("run-start", { source: COMPUTED_PLACEMENT, file: "computed-placement.cotal.js" });
    const details = ((computed.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; code?: string; cause?: string }>;
    c("run-start refuses a computed placement before hosted credential minting",
      computed.ok === false && computed.error?.code === "bad-request"
        && details.some((d) => d.kind === LANG_PROBLEM_DETAIL_KIND && d.code === "L3048" && String(d.cause).includes("manager must mint")), computed.error);
    const ps = await call("run-ps");
    c("the computed placement recorded no run",
      ps.ok === true && (ps.data as RunListRowT[]).length === 0, ps.data);

    const spread = await call("run-start", { source: TRAILING_SPREAD_PLACEMENT, file: "trailing-spread-placement.cotal.js" });
    const spreadDetails = ((spread.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; code?: string; cause?: string }>;
    c("run-start refuses a trailing option spread that can replace literal placement before hosted credential minting",
      spread.ok === false && spread.error?.code === "bad-request"
        && spreadDetails.some((d) => d.kind === LANG_PROBLEM_DETAIL_KIND && d.code === "L3048" && String(d.cause).includes("spreads its option bag")), spread.error);
    const spreadPs = await call("run-ps");
    c("the trailing option spread recorded no run",
      spreadPs.ok === true && (spreadPs.data as RunListRowT[]).length === 0, spreadPs.data);

    for (const [kind, source] of [
      ["conditional", CONDITIONAL_OPTIONS_PLACEMENT],
      ["variable", VARIABLE_OPTIONS_PLACEMENT],
      ["function-returned", FUNCTION_OPTIONS_PLACEMENT],
    ] as const) {
      const nonLiteral = await call("run-start", { source, file: `${kind}-options-placement.cotal.js` });
      const nonLiteralDetails = ((nonLiteral.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; code?: string; cause?: string }>;
      c(`run-start refuses a ${kind} option bag before hosted credential minting`,
        nonLiteral.ok === false && nonLiteral.error?.code === "bad-request"
          && nonLiteralDetails.some((d) => d.kind === LANG_PROBLEM_DETAIL_KIND && d.code === "L3048" && String(d.cause).includes("cannot inspect")), nonLiteral.error);
    }
    const nonLiteralPs = await call("run-ps");
    c("the non-literal option bags recorded no runs",
      nonLiteralPs.ok === true && (nonLiteralPs.data as RunListRowT[]).length === 0, nonLiteralPs.data);
  }

  console.log("A1b. a legacy-rail caller holding the same capability is refused run-start by name");
  {
    // The same `run` capability minted WITHOUT an issuance: its rows ride the legacy `ep` rail,
    // which carries no generation, so nothing binds the run to an issued ceiling.
    const legacyId = newIdentity();
    const legacyUid = mintLifecycleUid();
    const legacyCaller: EpCallerT = { owner: DEV_OWNER, actor: legacyId.id, uid: legacyUid };
    const legacyNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, legacyId, "agent", { lifecycleUid: legacyUid, capabilities: ["run"] }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const legacyService = await resolveService(legacyNc, spaceA, "manager", legacyCaller, { deadlineMs: 10_000 });
      const r = (await invokeCommand(legacyNc, spaceA, legacyService, "run-start", { source: PURE, file: "pure.cotal.js" }, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
      const details = ((r.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; actor?: string }>;
      c("run-start on the legacy rail is permission-denied with the unbound-caller-authority detail naming the caller",
        r.ok === false && r.error?.code === "permission-denied" && details.some((d) => d.kind === EP_UNBOUND_CALLER_AUTHORITY && d.actor === legacyId.id), r.error);
      const ps = (await invokeCommand(legacyNc, spaceA, legacyService, "run-ps", undefined, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
      c("nothing was recorded for it, and the legacy rail still serves the reads", ps.ok === true && (ps.data as RunListRowT[]).length === 0, ps.data);
    } finally {
      await legacyNc.drain().catch(() => legacyNc.close());
    }
  }

  console.log("A2. a pure program is started on the manager and runs to completion there");
  let pureId = "";
  {
    const r = await call("run-start", { source: PURE, file: "pure.cotal.js" });
    pureId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    c("run-start answers with a minted run id", r.ok === true && /^run-[0-9a-f]{32}$/.test(pureId), r);
    const first = await status(pureId);
    c("the run's record exists by the time run-start has answered", first?.status !== undefined && first.status.epoch === 1, first);
    // The admission (SPEC 14.8), read leader-served under a one-shot mediator credential: written
    // before the start answered, under the caller's issued generation, its ceiling the evidence's.
    const admNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: { endpoint: "manager", runId: pureId, takeoverId: newTakeoverId(), instanceId: mintLifecycleUid(), epoch: 1 } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const view = await readRunAdmission(await jetstreamManager(admNc), spaceA, "manager", pureId);
      const adm = view.admission;
      c("the run was admitted under the CALLER's issued generation, with issued provenance, before run-start answered",
        adm.caller.owner === DEV_OWNER && adm.caller.actor === id.id && adm.caller.uid === uid && adm.provenance.kind === "issued" && adm.provenance.ref.generation === issued.generation && view.revoked === undefined, adm);
      // The ceiling is the credential's whole native permission set, verbatim; what the run may do
      // in channels is the chat subjects that set admits, and this one admits none.
      c("its channel ceiling is the credential's own: a `capabilities: [run]` agent with no channels can neither post to nor read any channel through the run",
        !issuedPermitsSubject(adm.ceiling.publish, chatSubject(spaceA, DEV_OWNER, id.id, "build")) && !issuedPermitsPattern(adm.ceiling.subscribe, chatSubject(spaceA, "*", "*", "build"))
          && adm.ceiling.publish.allow.mode === "patterns" && adm.ceiling.publish.allow.patterns.length > 0, adm.ceiling);
    } finally {
      await admNc.drain().catch(() => admNc.close());
    }
    const done = await until(async () => { const v = await status(pureId); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    // A `log`-only program performs no effect, so its journal is the activation alone.
    c("run-status reports it completed, its journal holding the hosted activation under epoch 1",
      stateOf(done) === "completed" && done!.journal.some((row) => row.kind === "activation" && row.epoch === 1), done);
    const ps = await call("run-ps");
    const row = (ps.data as RunListRowT[] | undefined)?.find((x) => x.runId === pureId);
    c("run-ps lists it on the manager endpoint as completed", row?.endpoint === "manager" && row.state === "completed", ps.data);
    const resumed = await call("run-resume", { runId: pureId });
    const after = await status(pureId);
    c("run-resume of the completed run is failed-precondition, and no new activation is recorded",
      resumed.ok === false && resumed.error?.code === "failed-precondition" && String(resumed.error.message).includes("is already completed")
        && after?.status?.epoch === 1 && after.journal.length === done!.journal.length, { error: resumed.error, status: after?.status });
  }

  console.log("A2b. a wait on a channel outside the ceiling fails, and run-status says why");
  {
    // The same caller holds no channel, so the wait is refused at the effect (SPEC 14.8). The
    // refusal rides the status reply on its step row, through the manager's closed output schema.
    const r = await call("run-start", { source: 'await wait(message(channel("build")), { name: "wait-build" });\n', file: "wait.cotal.js" });
    const waitId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    const failed = await until(async () => { const v = await status(waitId); return stateOf(v) === "failed" ? v : undefined; }, 15_000);
    const settled = failed?.journal.findLast((row) => row.kind === "step" && row.state === "settled");
    c("the failed wait's step row carries the recorded refusal message beside its code",
      settled?.kind === "step" && settled.errorCode === "L4000" && settled.errorMessage?.includes('is not admitted to read channel "build"') === true, failed?.journal);
    // The run's own status records the same cause, and its run-ps row carries it through the
    // manager's closed row schema.
    const listed = ((await call("run-ps", undefined)).data as RunListRowT[] | undefined)?.find((row) => row.runId === waitId);
    c("the failed run's status and its ps row record the cause",
      failed?.status?.failure?.code === "L4000" && failed.status.failure.message.includes('is not admitted to read channel "build"') && listed?.failure?.code === "L4000", { status: failed?.status, listed });
  }

  console.log("A2c. a run's spawns are bounded by what its starter held when the run was admitted");
  {
    // The caller holds `run`, the worker role and its own event plane, and no other channel. Its
    // run hands on only that: `spawn`, which `run` carries, and no other channel or capability
    // (SPEC 14.8).
    writeFileSync(join(wsA, ".cotal", "agents", "wide.md"), `---\nname: wide\nrole: worker\nagent: run-answer-stub\nallowPublish: [secret]\ncapabilities: []\n---\n`);
    const settledRun = async (source: string, file: string): Promise<{ runId: string; v: RunStatusViewT | undefined }> => {
      const r = await call("run-start", { source, file });
      const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
      const v = await until(async () => { const s = await status(runId); return stateOf(s) === "failed" || stateOf(s) === "completed" ? s : undefined; }, 30_000);
      return { runId, v };
    };
    const wide = await settledRun('await spawn("wide");\n', "wide.cotal.js");
    c("a run's spawn of a catalog persona wider than its starter is refused, naming the run and the channel",
      stateOf(wide.v) === "failed" && wide.v?.status?.failure?.message.includes(`more than run ${wide.runId}'s starter held when the run was admitted`) === true
        && wide.v?.status?.failure?.message.includes("allowPublish secret") === true, wide.v?.status);
    // An inline persona names no harness, so the manager's default stands in for the stub's pin.
    process.env.COTAL_DEFAULT_AGENT = "run-answer-stub";
    try {
      const inlineWide = await settledRun('await spawn({ name: "inl-wide", prompt: "You answer.", capabilities: ["admin"] });\n', "inline-wide.cotal.js");
      c("so is an inline persona asking for a capability the starter does not hold",
        stateOf(inlineWide.v) === "failed" && inlineWide.v?.status?.failure?.message.includes("capabilities admin") === true, inlineWide.v?.status);
      const within = await settledRun('const h = await spawn({ name: "inl-ok", prompt: "You answer.", capabilities: ["spawn"] });\nlog("seat", h.agent);\n', "inline-ok.cotal.js");
      c("an inline persona within the starter's ceiling launches and the run completes", stateOf(within.v) === "completed", within.v?.status);
      // Endpoint commands are measured against the same admitted ceiling (SPEC 13.15).
      const epWithin = await settledRun('const h = await spawn({ name: "inl-ep", prompt: "You answer.", endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] });\nlog("seat", h.agent);\n', "inline-ep.cotal.js");
      c("an inline persona naming an endpoint command the starter held launches and the run completes", stateOf(epWithin.v) === "completed", epWithin.v?.status);
      const epWide = await settledRun('await spawn({ name: "inl-ep-wide", prompt: "You answer.", endpoints: [{ endpoint: "com.example.orders", commands: ["list", "refund"] }] });\n', "inline-ep-wide.cotal.js");
      c("one naming a command the starter did not hold is refused by name",
        stateOf(epWide.v) === "failed" && epWide.v?.status?.failure?.message.includes(`more than run ${epWide.runId}'s starter held when the run was admitted`) === true
          && epWide.v?.status?.failure?.message.includes("endpoints com.example.orders refund") === true, epWide.v?.status);
      // A command the starter gains after admission does not reach the run. The run parks, the
      // starter is issued again on a fresh generation with `refund` as well, and the spawn the run
      // makes once answered is still measured against the admitted ceiling (SPEC 14.8, 13.15).
      const gainRun = await call("run-start", { source: 'await checkpoint("gain", "Gain?");\nawait spawn({ name: "inl-ep-gained", prompt: "You answer.", endpoints: [{ endpoint: "com.example.orders", commands: ["list", "refund"] }] });\n', file: "inline-ep-gained.cotal.js" });
      const gainId = (gainRun.data as { runId?: string } | undefined)?.runId ?? "";
      await until(async () => pending(await status(gainId), "Gain?") ? true : undefined, 15_000);
      const wider = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
      const widerCreds = await withIssuerSession({ servers: brokerA.servers, space: spaceA, auth, tls: false }, (s) =>
        mintCreds(auth, id, "agent", { lifecycleUid: uid, capabilities: ["run", "role:worker"], endpointCapabilities: [{ endpoint: "com.example.orders", command: "list" }, { endpoint: "com.example.orders", command: "refund" }], allowPublish: [eventChannel({ owner: DEV_OWNER, actor: id.id })], expiresInSeconds: 3600, issued: wider, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
      const widerNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: widerCreds, tls: false }), maxReconnectAttempts: 0 });
      try {
        const widerService = await resolveService(widerNc, spaceA, "manager", { owner: DEV_OWNER, actor: id.id, uid, generation: wider.generation } as EpCallerT, { deadlineMs: 10_000 });
        const direct = (await invokeCommand(widerNc, spaceA, widerService, "spawn", { name: "ep-gained-direct", events: false, persona: { prompt: "You answer.", endpoints: [{ endpoint: "com.example.orders", commands: ["list", "refund"] }] } }, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
        c("the starter's wider credential may hand refund on in a spawn of its own", direct.ok === true, direct);
        await call("run-answer", { runId: gainId, stepKey: "/checkpoint:gain#0", value: "yes" });
        const gained = await until(async () => { const s = await status(gainId); return stateOf(s) === "failed" || stateOf(s) === "completed" ? s : undefined; }, 30_000);
        c("the parked run's spawn of the same persona is refused by name, as the starter did not hold refund when the run was admitted",
          stateOf(gained) === "failed" && gained?.status?.failure?.message.includes(`more than run ${gainId}'s starter held when the run was admitted`) === true
            && gained.status.failure.message.includes("endpoints com.example.orders refund") === true
            && !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("inl-ep-gained"), gained?.status);
      } finally {
        await widerNc.drain().catch(() => widerNc.close());
      }
      // A run revoked while it is parked starts no helper: a spawn its driver makes afterwards is
      // refused before anything is minted (SPEC 14.8). The spawn enters the manager with the
      // driver's caller, as the served spawn above hands it in.
      const parked = await call("run-start", { source: CHECKPOINT, file: "revoked-spawn.cotal.js" });
      const parkedId = (parked.data as { runId?: string } | undefined)?.runId ?? "";
      await until(async () => pending(await status(parkedId), "Ship it?") ? true : undefined, 15_000);
      await (mgr as unknown as { runHosting: { revoke(runId: string, by: string, reason: string): Promise<unknown> } }).runHosting.revoke(parkedId, "operator", "withdrawn mid-run");
      const driver = runDriverCaller(parkedId);
      const revokedSpawn = await mgr!.startAgent({ name: "inl-revoked", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false },
        principalKey(driver.owner, driver.actor).key, undefined, driver);
      const seats = (mgr as unknown as { agents: Map<string, unknown> }).agents;
      c("a spawn after its run was revoked is refused naming the revocation, and no helper starts",
        revokedSpawn.ok === false && String(revokedSpawn.error).includes("was revoked by operator (withdrawn mid-run)") && !seats.has("inl-revoked"), revokedSpawn);
      // A spawn the run places on another manager carries the run's id there, and that manager bounds
      // the helper by the run's admission, as the hosting manager does (SPEC 14.8). The placed manager
      // has its own workspace, so its own instance id.
      const wsP = mkdtempSync(join(tmpdir(), "cotal-runhost-wsP-"));
      scratch.push(wsP);
      mkdirSync(join(wsP, ".cotal", "agents"), { recursive: true });
      saveSpaceAuth(authDir(wsP), auth);
      const mgrP = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsP });
      await mgrP.start();
      try {
        const placedOn = (mgrP as unknown as { managerInstanceId: string }).managerInstanceId;
        const placement = `{ placement: { endpoint: "manager", instanceId: "${placedOn}" } }`;
        const seatsP = (mgrP as unknown as { agents: Map<string, unknown> }).agents;
        // Both managers now serve the class queue, and a run the placed manager took itself would make
        // its spawn a hosted one. So these runs start on the run's host by instance, from a caller that
        // holds what the main caller holds plus those commands on that one instance.
        const hostOn = (mgr as unknown as { managerInstanceId: string }).managerInstanceId;
        const pinId = newIdentity(), pinUid = mintLifecycleUid();
        const pinIssued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
        const pinCaller: EpCallerT = { owner: DEV_OWNER, actor: pinId.id, uid: pinUid, generation: pinIssued.generation } as EpCallerT;
        const pinCreds = await withIssuerSession({ servers: brokerA.servers, space: spaceA, auth, tls: false }, (s) =>
          mintCreds(auth, pinId, "agent", { lifecycleUid: pinUid, capabilities: ["run", "role:worker"], allowPublish: [eventChannel({ owner: DEV_OWNER, actor: pinId.id })],
            endpointCapabilities: instanceOnlyManagerCapabilities([{ endpoint: "manager", command: "describe" }, ...runCallerCapabilities(DEV_OWNER)], hostOn),
            expiresInSeconds: 3600, issued: pinIssued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
        const pinNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: pinCreds, tls: false }), maxReconnectAttempts: 0 });
        const hostService = await resolveService(pinNc, spaceA, "manager", pinCaller, { deadlineMs: 10_000, instanceId: hostOn });
        const callHost = async (command: string, args?: Record<string, unknown>): Promise<ReplyT> =>
          (await invokeCommand(pinNc, spaceA, hostService, command, args, {
            deadlineMs: 30_000, currentEpoch: async () => 0,
            ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
          })).reply;
        const statusHost = async (runId: string): Promise<RunStatusViewT | undefined> => {
          const r = await callHost("run-status", { runId });
          return r.ok ? r.data as RunStatusViewT : undefined;
        };
        // The run parks after the spawn, so the seat can be seen on the manager it was placed on.
        const placedRun = await callHost("run-start", {
          source: `const h = await spawn({ name: "pl-ok", prompt: "You answer.", capabilities: ["spawn"] }, ${placement});\nawait checkpoint("placed", "Placed?");\nlog("seat", h.agent);\n`,
          file: "placed-ok.cotal.js",
        });
        const placedId = (placedRun.data as { runId?: string } | undefined)?.runId ?? "";
        const parkedPlaced = await until(async () => { const s = await statusHost(placedId); return pending(s, "Placed?") ?? (stateOf(s) === "failed" ? s : undefined); }, 30_000);
        c("a spawn the run places on another manager, within the starter's ceiling, runs on that manager and not on the run's host",
          seatsP.has("pl-ok") && !seats.has("pl-ok"), { placed: [...seatsP.keys()], host: [...seats.keys()], parked: parkedPlaced });
        await callHost("run-answer", { runId: placedId, stepKey: "/checkpoint:placed#0", value: "yes" });
        const placedDone = await until(async () => { const s = await statusHost(placedId); return stateOf(s) === "completed" || stateOf(s) === "failed" ? s : undefined; }, 30_000);
        c("and the run completes", stateOf(placedDone) === "completed", placedDone?.status);
        const wideRun = await callHost("run-start", { source: `await spawn({ name: "pl-wide", prompt: "You answer.", capabilities: ["admin"] }, ${placement});\n`, file: "placed-wide.cotal.js" });
        const wideId = (wideRun.data as { runId?: string } | undefined)?.runId ?? "";
        const placedWide = { runId: wideId, v: await until(async () => { const s = await statusHost(wideId); return stateOf(s) === "failed" || stateOf(s) === "completed" ? s : undefined; }, 30_000) };
        c("the placed manager refuses a grant the starter did not hold when the run was admitted, naming the run",
          stateOf(placedWide.v) === "failed" && placedWide.v?.status?.failure?.message.includes(`more than run ${placedWide.runId}'s starter held when the run was admitted`) === true
            && placedWide.v?.status?.failure?.message.includes("capabilities admin") === true, placedWide.v?.status);
        await pinNc.drain().catch(() => pinNc.close());
        const placedRevoked = await mgrP.startAgent({ name: "pl-revoked", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false, runId: parkedId },
          principalKey(driver.owner, driver.actor).key, undefined, driver);
        c("the placed manager reads the run's revocation marker and refuses a revoked run's spawn, and no helper starts",
          placedRevoked.ok === false && String(placedRevoked.error).includes("was revoked by operator (withdrawn mid-run)") && !seatsP.has("pl-revoked"), placedRevoked);
        const forged = await mgrP.startAgent({ name: "pl-forged", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false, runId: placedId },
          principalKey(caller.owner, caller.actor).key, undefined, caller);
        c("a spawn naming a run its caller does not drive is refused, and no helper starts",
          forged.ok === false && String(forged.error).includes(`names run ${placedId}, but its caller is not that run's driver`) && !seatsP.has("pl-forged"), forged);
        const ghostId = "run-0123456789abcdef0123456789abcdef";
        const ghost = runDriverCaller(ghostId);
        const unknown = await mgrP.startAgent({ name: "pl-ghost", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false, runId: ghostId },
          principalKey(ghost.owner, ghost.actor).key, undefined, ghost);
        c("a spawn naming a run with no admission is refused, and no helper starts",
          unknown.ok === false && String(unknown.error).includes(`run ${ghostId}'s admission and revocation marker could not be read`) && !seatsP.has("pl-ghost"), unknown);
        const mismatched = await mgr!.startAgent({ name: "inl-mismatch", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false, runId: placedId },
          principalKey(driver.owner, driver.actor).key, undefined, driver);
        c("the run's host refuses a spawn whose driver names another run, and no helper starts",
          mismatched.ok === false && String(mismatched.error).includes(`names run ${placedId}, but its caller drives run ${parkedId}`) && !seats.has("inl-mismatch"), mismatched);
      } finally {
        await mgrP.stop({ withAgents: true });
      }
    } finally {
      delete process.env.COTAL_DEFAULT_AGENT;
    }
    // A starter holding the admin set is exempt, as its own spawns are, and the admission says so.
    const adminId = newIdentity();
    const adminUid = mintLifecycleUid();
    const adminIssued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
    const adminCaller = { owner: DEV_OWNER, actor: adminId.id, uid: adminUid, generation: adminIssued.generation } as EpCallerT;
    const adminCreds = await withIssuerSession({ servers: brokerA.servers, space: spaceA, auth, tls: false }, (s) =>
      mintCreds(auth, adminId, "agent", { lifecycleUid: adminUid, capabilities: ["run", "admin"], expiresInSeconds: 3600, issued: adminIssued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
    const adminNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: adminCreds, tls: false }), maxReconnectAttempts: 0 });
    try {
      const adminService = await resolveService(adminNc, spaceA, "manager", adminCaller, { deadlineMs: 10_000 });
      const adminCall = async (command: string, args?: Record<string, unknown>): Promise<ReplyT> =>
        (await invokeCommand(adminNc, spaceA, adminService, command, args, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
      const started = await adminCall("run-start", { source: 'const h = await spawn("wide");\nlog("seat", h.agent);\n', file: "admin-wide.cotal.js" });
      const adminRun = (started.data as { runId?: string } | undefined)?.runId ?? "";
      const done = await until(async () => {
        const r = await adminCall("run-status", { runId: adminRun });
        const v = r.ok ? r.data as RunStatusViewT : undefined;
        return stateOf(v) === "failed" || stateOf(v) === "completed" ? v : undefined;
      }, 30_000);
      c("a run started by a caller holding admin spawns the wider persona", stateOf(done) === "completed", done?.status);
      const readAdmission = async (runId: string) => {
        const admNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: { endpoint: "manager", runId, takeoverId: newTakeoverId(), instanceId: mintLifecycleUid(), epoch: 1 } }), tls: false }), maxReconnectAttempts: 0 });
        try { return (await readRunAdmission(await jetstreamManager(admNc), spaceA, "manager", runId)).admission; } finally { await admNc.close(); }
      };
      const exemptAdmission = await readAdmission(adminRun);
      const boundedAdmission = await readAdmission(wide.runId);
      c("its admission records the exemption, and the bounded starter's does not",
        exemptAdmission.spawnExempt === true && boundedAdmission.spawnExempt === undefined, { exempt: exemptAdmission.spawnExempt, bounded: boundedAdmission.spawnExempt });
    } finally {
      await adminNc.close();
    }
  }

  console.log("A3. a checkpoint parks the hosted run; run-answer resolves it from the outside");
  let cpId = "";
  {
    const r = await call("run-start", { source: CHECKPOINT, file: "cp.cotal.js" });
    cpId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    c("the checkpoint program starts", r.ok === true && cpId !== "", r);
    const parked = await until(async () => { const v = await status(cpId); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
    c("run-status shows the open pause and what it asks", pending(parked, "Ship it?")?.step === "/checkpoint:approve#0", parked?.journal);
    const shown = await execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", "show", cpId, "--space", spaceA],
      { cwd: wsA, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" } });
    c("run show lists the checkpoint under Needs an answer without a resume",
      /Needs an answer[\s\S]*\/checkpoint:approve#0 +Ship it\?/.test(shown.stdout), shown.stdout);
    const busy = await call("run-resume", { runId: cpId });
    c("run-resume of a run this manager is driving is a conflict",
      busy.ok === false && busy.error?.code === "conflict" && busy.error.message === `run ${cpId} is being driven by this manager already`, busy.error);
    const wrong = await call("run-answer", { runId: cpId, stepKey: "/checkpoint:nope#0" });
    c("run-answer at a key with no open pause is not-found", wrong.ok === false && wrong.error?.code === "not-found", wrong.error);
    const named = await call("run-answer", { runId: cpId, stepKey: "/checkpoint:approve#0", value: "yes", by: "someone-else" }).then((r) => r, (e: unknown) => ({ ok: false as const, error: { code: (e as { code?: string }).code, message: String((e as Error).message) } }));
    c("a request that names its own answerer is refused at the contract: `by` is not an input", named.ok === false && named.error?.code === "bad-request", named.error);
    const answered = await call("run-answer", { runId: cpId, stepKey: "/checkpoint:approve#0", value: "yes" });
    const data = answered.data as { token?: string; answerId?: string; settle?: { kind?: string } } | undefined;
    c("run-answer resolves the open checkpoint and reports the settle", answered.ok === true && typeof data?.answerId === "string" && data.settle !== undefined, answered);
    // The answer record, read under a one-shot run-operator READ credential: the form a served read
    // rides, which holds no write row at all and is enough to point-read the records store.
    const readNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", runId: cpId, takeoverId: newTakeoverId() } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const record = data?.token !== undefined && data.answerId !== undefined ? await readCheckpointAnswer(await openRecordsBucket(readNc, spaceA), "manager", data.token, data.answerId) : undefined;
      c("the answer is recorded under the CALLER as the manager knows them (an unmanaged credential: its principal), never a name the request chose",
        record?.by === principalKey(DEV_OWNER, id.id).key, record);
    } finally {
      await readNc.drain().catch(() => readNc.close());
    }
    // The ANSWERING form the manager minted for that write, re-minted here for the same pause and
    // pointed at a different one: the broker, not the resolver, is what refuses the foreign token.
    const pinnedNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", takeoverId: newTakeoverId(), answers: { token: data?.token ?? "" } } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const foreign = await recordCheckpointAnswer(await openRecordsBucket(pinnedNc, spaceA), "manager", { v: 1, token: "x".repeat(43), answerId: "y".repeat(43), by: "nobody", at: Date.now() })
        .then(() => "allowed", (e: unknown) => (denied(e) ? "denied" : String((e as Error).message).slice(0, 120)));
      c("an answering credential is minted for THAT pause alone: filing an answer on any other token is refused by the broker", foreign === "denied", foreign);
    } finally {
      await pinnedNc.drain().catch(() => pinnedNc.close());
    }
    const done = await until(async () => { const v = await status(cpId); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    c("and the hosted run completes", stateOf(done) === "completed", done?.status);
  }

  {
    console.log("A3b. a baseline seat answers only the ask relayed to its own incarnation");
    const timeout = timeoutFirstAskArm();
    const r = await (async () => {
      try {
        const started = await call("run-start", { source: ASK_TWO, file: "ask-two.cotal.js" });
        if (started.ok) await until(async () => timeout.attempts() >= 2 ? true : undefined, 30_000);
        return started;
      } finally { timeout.restore(); }
    })();
    const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    c("the hosted ask program starts", r.ok === true && runId !== "", r);
    const parked = await until(async () => {
      const v = await status(runId);
      return pendingStep(v, "/ask:size#0") ? v : undefined;
    }, 30_000);
    c("the ask parks after both baseline seats are spawned", pendingStep(parked, "/ask:size#0") !== undefined, parked?.journal);
    const managed = mgr as unknown as { agents: Map<string, { id: string; lifecycleUid: string; issued?: { generation: string; acceptedToken: string }; handle: { pid?: number } }> };
    for (const name of ["asked", "other"]) {
      const pid = managed.agents.get(name)?.handle.pid;
      if (pid !== undefined) ownedSeats.push(recordOwnedSeat(name, pid));
    }
    const seatCall = async (name: string, command: string, args?: Record<string, unknown>, self = true) => {
      const a = managed.agents.get(name)!;
      const creds = readFileSync(agentLifecycleSecretFilePaths(wsA, spaceA, name, a.lifecycleUid).creds, "utf8");
      const caller = { owner: DEV_OWNER, actor: a.id, uid: a.lifecycleUid, ...(a.issued ? { generation: a.issued.generation } : {}) } as EpCallerT;
      const seatNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
      try {
        const seatService = await resolveService(seatNc, spaceA, "manager", caller, { deadlineMs: 10_000 });
        return (await invokeCommand(seatNc, spaceA, seatService, command, args, {
          ...(self ? { target: { mode: "self" as const } } : {}), deadlineMs: 30_000, currentEpoch: async () => seatService.responder.epoch,
        })).reply;
      } catch (e) {
        return { ok: false as const, error: { code: (e as { code?: string }).code, message: String((e as Error).message) } };
      } finally { await seatNc.drain().catch(() => seatNc.close()); }
    };
    const startDenied = await seatCall("asked", "run-start", { source: PURE, file: "forbidden.cotal.js" }, false);
    c("the same baseline seat is still refused run-start by the broker", startDenied.ok === false && /REFUSED BY THE BROKER/.test(String(startDenied.error?.message)), startDenied.error);
    const other = await seatCall("other", "run-answer", { runId, stepKey: "/ask:size#0", value: { estimate: 3 } });
    c("a different baseline seat is refused the ask addressed to asked", other.ok === false && other.error?.code === "permission-denied" && String(other.error.message).includes("none is pending"), other.error);
    const cp = await call("run-start", { source: CHECKPOINT, file: "seat-forbidden-cp.cotal.js" });
    const cpRun = (cp.data as { runId?: string } | undefined)?.runId ?? "";
    await until(async () => { const v = await status(cpRun); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
    const unrelated = await seatCall("asked", "run-answer", { runId: cpRun, stepKey: "/checkpoint:approve#0", value: "no" });
    c("a baseline seat is refused an unrelayed checkpoint on another run", unrelated.ok === false && unrelated.error?.code === "permission-denied" && String(unrelated.error.message).includes("is not that pause"), unrelated.error);
    const asked = managed.agents.get("asked")!;
    const askedCredsPath = agentLifecycleSecretFilePaths(wsA, spaceA, "asked", asked.lifecycleUid).creds;
    const askedCreds = readFileSync(askedCredsPath, "utf8");
    const seat = new MeshAgent({
      space: spaceA, servers: brokerA.servers, name: "asked", id: asked.id, lifecycleUid: asked.lifecycleUid,
      acceptedToken: asked.issued?.acceptedToken, creds: askedCreds, subscribe: [], allowSubscribe: [],
      allowPublish: [], capabilities: [], kind: "agent", tls: false,
    });
    let renderedForm: { ok: true; token: string; answerId: string } | { ok: false; error: string } = { ok: false, error: "the seat rendered no pending ask" };
    try {
      await seat.start();
      await (seat as unknown as { pollTurns(): Promise<void> }).pollTurns();
      const surfaced = await until(async () => seat.peekPendingTurns(), 10_000);
      // The turn renders the native tool route (#5144). A seat that shells out answers the run and step
      // that route names with `cotal run answer`, which must act as this seat.
      const route = surfaced?.text.split("\n").find((s) => s.startsWith("Answer through your native Cotal tools:"))
        ?.match(/command="run-answer", self=true and args=(\{.*\})\.$/)?.[1];
      const routed = route === undefined ? undefined : JSON.parse(route.replace("<json record>", "null")) as { runId?: unknown; stepKey?: unknown };
      if (surfaced !== undefined && routed === undefined) renderedForm = { ok: false, error: "the seat's pending ask renders no native run-answer route" };
      if (typeof routed?.runId === "string" && typeof routed.stepKey === "string") {
        // `--json` so the receipt is the CLI's result envelope.
        renderedForm = await execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", "answer", routed.runId, routed.stepKey, "--value", '{"estimate":4}', "--json"], {
          cwd: wsA,
          env: {
            ...process.env,
            COTAL_HOME: home,
            COTAL_SKIP_CONNECTOR_SEED: "1",
            COTAL_NAME: "asked",
            COTAL_ID: asked.id,
            COTAL_LIFECYCLE_UID: asked.lifecycleUid,
            COTAL_ACCEPTED_TOKEN: asked.issued?.acceptedToken ?? "",
          },
        }).then(({ stdout }) => {
          const out = JSON.parse(stdout) as { command?: unknown; outcome?: unknown; target?: { run?: unknown }; result?: { kind?: unknown; action?: unknown; result?: { token?: unknown; answerId?: unknown }; answer?: { step?: unknown; value?: { estimate?: unknown }; valueGiven?: unknown } } };
          const reply = out.result?.result;
          const echoed = out.result?.answer;
          // The manager's answer does not repeat the run id, so the receipt names the run the command
          // did, and echoes the step and the value it filed.
          return out.command === "run" && out.outcome === "ok" && out.target?.run === runId && out.result?.kind === "run-receipt" && out.result.action === "answer"
            && typeof reply?.token === "string" && typeof reply.answerId === "string"
            && echoed?.step === "/ask:size#0" && echoed.valueGiven === true && echoed.value?.estimate === 4
            ? { ok: true as const, token: reply.token, answerId: reply.answerId }
            : { ok: false as const, error: `the CLI returned no answer coordinate: ${stdout}` };
        }, (e: unknown) => ({ ok: false as const, error: String((e as Error).message) }));
      }
    } finally {
      await seat.stop();
    }
    let recordedBy: string | undefined;
    if (renderedForm.ok) {
      const readNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", runId, takeoverId: newTakeoverId() } }), tls: false }), maxReconnectAttempts: 0 });
      try {
        recordedBy = (await readCheckpointAnswer(await openRecordsBucket(readNc, spaceA), "manager", renderedForm.token, renderedForm.answerId))?.by;
      } finally { await readNc.drain().catch(() => readNc.close()); }
    }
    c("the addressed baseline seat's `cotal run answer` for the run and step its turn names, with --json, is accepted through the shipped CLI path as asked", renderedForm.ok && recordedBy === "asked", { renderedForm, recordedBy });
    const answered = await until(async () => {
      const v = await status(runId);
      return v?.journal.some((row) => row.kind === "step" && row.step === "/ask:size#0" && row.state === "settled") ? v : undefined;
    }, 15_000);
    c("the addressed baseline seat answers through self-targeted run-answer", answered?.journal.some((row) => row.kind === "step" && row.step === "/ask:size#0" && row.state !== "pending") === true, answered?.journal);
    await call("run-answer", { runId: cpRun, stepKey: "/checkpoint:approve#0", value: "cleanup" });
    const done = await until(async () => { const v = await status(runId); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    c("the ask settles on the checkpoint plane and the hosted run completes", stateOf(done) === "completed", done?.status);
    c("the hosted ask retries a single client timeout while arming its timer",
      timeout.attempts() === 2 && stateOf(done) === "completed", { attempts: timeout.attempts(), status: done?.status });
  }

  console.log("A4. resume refusals name the fact");
  {
    const missing = await call("run-resume", { runId: "run-" + "0".repeat(32) });
    c("run-resume of a run that was never started is not-found", missing.ok === false && missing.error?.code === "not-found", missing.error);
  }

  console.log("A5. a manager restart takes a parked run back from its journal");
  let callB: (command: string, args?: Record<string, unknown>) => Promise<ReplyT> = call;
  const statusB = async (id2: string): Promise<RunStatusViewT | undefined> => {
    const x = await callB("run-status", { runId: id2 });
    return x.ok ? x.data as RunStatusViewT : undefined;
  };
  {
    const r = await call("run-start", { source: CHECKPOINT, file: "cp2.cotal.js" });
    const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    const parked = await until(async () => { const v = await status(runId); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
    c("a second checkpoint program parks under epoch 1", parked?.status?.epoch === 1 && stateOf(parked) === "running", parked?.status);
    // The default pty runtime runs seats in this process and cannot hand them to a successor, so a
    // sparing stop is refused. The restart takes the predecessor's seats down with it.
    await mgr.stop({ withAgents: true });
    mgr = undefined;
    const interruptedTakeover = newTakeoverId();
    const interruptedNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId, takeoverId: interruptedTakeover, instanceId: mintLifecycleUid(), epoch: 2 } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      await activateRun(jetstream(interruptedNc), await jetstreamManager(interruptedNc), { space: spaceA, runId, holder: `stopped.${interruptedTakeover}`, epoch: 2, fencingToken: 2, takeoverId: interruptedTakeover, at: Date.now(), expect: "existing" });
    } finally { await interruptedNc.close(); }
    const leftBehind = await awaitSeatsExited(ownedSeats, 5_000);
    c("the stopped predecessor took its own seat processes down with it",
      ownedSeats.length === 2 && ownedSeats.every((s) => s.token !== undefined)
        && leftBehind.running.length === 0 && leftBehind.unverifiable.length === 0,
      { seats: ownedSeats.map((s) => ({ name: s.name, identity: s.token !== undefined })), leftBehind });
    // A restart more than one delivery-lease TTL after the daemon came up is the ordinary case on a
    // real mesh. The successor challenges the daemon before it remints, and only the lease holder
    // may answer, so the daemon must still hold its lease then. Reaching this point takes about one
    // TTL, so wait past it rather than let the host's load decide which case runs.
    await wait(Math.max(0, deliveryBootAt + LEASE_TTL_MS + LEASE_TTL_MS / 4 - Date.now()));
    const leaseRow = await delivery!.ep.readDeliveryLeaseEntry(0).catch(() => undefined);
    c("more than one delivery-lease TTL after it came up, the delivery daemon still holds its lease",
      Date.now() - deliveryBootAt > LEASE_TTL_MS && leaseRow !== undefined && delivery!.ep.ownsDeliveryLease(leaseRow.info),
      { sinceBootMs: Date.now() - deliveryBootAt, rowPresent: leaseRow !== undefined });
    const t0 = Date.now();
    mgrB = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
    await mgrB.start();
    const serviceB = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
    // The successor serves at epoch 1; a currency read pinned at 0 would reject its every reply.
    callB = async (command: string, args?: Record<string, unknown>): Promise<ReplyT> =>
      (await invokeCommand(nc!, spaceA, serviceB, command, args, {
        deadlineMs: 30_000, currentEpoch: async () => serviceB.responder.epoch,
        ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
      })).reply;
    const taken = await until(async () => { const v = await statusB(runId); return v?.status?.epoch === 3 ? v : undefined; }, 15_000);
    c("the successor takes the parked run back beyond an unnoted activation: epoch 3, the pause still open",
      taken?.status?.epoch === 3 && stateOf(taken) === "running" && pending(taken, "Ship it?") !== undefined, { status: taken?.status, ms: Date.now() - t0 });
    const busy = await callB("run-resume", { runId });
    c("and holds it: a resume is a conflict on the successor too", busy.ok === false && busy.error?.code === "conflict", busy.error);
    const activations = (taken?.journal ?? []).filter((row): row is Extract<RunJournalRowT, { kind: "activation" }> => row.kind === "activation");
    const holders = activations.map((row) => row.holder);
    c("each attempt activated under ITS OWN holder id (the manager's id plus the takeover id), so no two attempts share the tuple the barrier admits as one process",
      activations.length === 3 && new Set(holders).size === 3 && holders.every((h) => /\.[0-9a-f]{16}$/.test(h)), holders);
    const answered = await callB("run-answer", { runId, stepKey: "/checkpoint:approve#0", value: "go" });
    c("the answer lands on the taken-back run", answered.ok === true, answered);
    const done = await until(async () => { const v = await statusB(runId); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    c("and it completes under the successor", stateOf(done) === "completed" && done?.status?.epoch === 3, done?.status);
    const ps = await callB("run-ps");
    c("run-ps on the successor shows all three runs completed",
      ps.ok === true && [pureId, cpId, runId].every((x) => (ps.data as RunListRowT[]).find((row) => row.runId === x)?.state === "completed"), ps.data);
  }
  console.log("A5a. a fresh batched scan takes back inherited runs after a dropped connection");
  {
    await seedCompletedHistory();
    const startPaused = async (file: string) => {
      const r = await callB("run-start", { source: CHECKPOINT, file });
      const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
      const view = await until(async () => { const v = await statusB(runId); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
      if (view?.status?.epoch !== 1 || stateOf(view) !== "running") throw new Error(`checkpoint did not park: ${JSON.stringify(r)}`);
      return runId;
    };
    const runId = await startPaused("retry.cotal.js");
    const revokedId = await startPaused("revoked-on-retry.cotal.js");
    await mgrB.stop({ withAgents: true });
    mgrB = undefined;
    const logs: string[] = [];
    const sockets = new Set<Socket>();
    let droppedJwt: string | undefined;
    let retryJwt: string | undefined;
    let heldScan: (() => void) | undefined;
    let batches = 0;
    let pointReads = 0;
    const port = Number(new URL(brokerA.servers).port);
    const relay = createServer((client) => {
      const upstream = connectSocket(port, "127.0.0.1");
      let tail = "";
      let jwt: string | undefined;
      for (const s of [client, upstream]) {
        sockets.add(s);
        s.on("error", () => s.destroy());
        s.on("close", () => { sockets.delete(s); client.destroy(); upstream.destroy(); });
      }
      upstream.pipe(client);
      client.on("data", (bytes: Buffer) => {
        const data = tail + bytes.toString("latin1");
        jwt ??= /(?:^|\r\n)CONNECT [^\r\n]*"jwt":"([^"]+)"/.exec(data)?.[1];
        tail = data.slice(jwt ? -512 : -16_384);
        if (droppedJwt !== undefined && jwt === droppedJwt) {
          // The client can redial despite its zero-attempt setting. Refuse that same connection
          // promptly so its in-flight scan rejects as closed rather than waiting for a timeout.
          upstream.unpipe(client);
          client.end("-ERR 'Authorization Violation'\r\n");
          return;
        }
        if (heldScan === undefined && jwt !== undefined && /(?:H?PUB) \$JS\.API\.DIRECT\.GET\.KV_cotal_records_/.test(data)) {
          if (droppedJwt === undefined) {
            droppedJwt = jwt;
            client.resetAndDestroy();
            return;
          }
          // Hold the retry's first inventory read until the gate and unchanged run are observed.
          retryJwt = jwt;
          batches++;
          client.pause();
          heldScan = () => { upstream.write(bytes); client.resume(); };
          return;
        }
        if (retryJwt !== undefined && jwt === retryJwt) {
          const chunk = bytes.toString("latin1");
          batches += (chunk.match(/(?:H?PUB) \$JS\.API\.DIRECT\.GET\.KV_cotal_records_/g) ?? []).length;
          pointReads += (chunk.match(/(?:H?PUB) \$JS\.API\.STREAM\.MSG\.GET\./g) ?? []).length;
        }
        upstream.write(bytes);
      });
    });
    let hosting: InstanceType<typeof RunHosting> | undefined;
    try {
      await new Promise<void>((ready, reject) => { relay.once("error", reject); relay.listen(0, "127.0.0.1", ready); });
      const address = relay.address();
      if (!address || typeof address === "string") throw new Error("relay has no TCP address");
      const successor = hosting = new RunHosting({
        space: spaceA, servers: `nats://127.0.0.1:${address.port}`, endpoint: "manager", instanceId: mintLifecycleUid(),
        holder: { id: principalKey(DEV_OWNER, newIdentity().id).key, lifecycleUid: mintLifecycleUid() }, auth, log: (line) => void logs.push(line),
      });
      await successor.revoke(revokedId, "operator", "withdrawn before takeover");
      await successor.reconcile();
      c("the initial reconcile loses its inventory connection", droppedJwt !== undefined && logs.some((line) => line.includes("boot reconcile failed: connection closed")), logs);
      const releaseScan = await until(async () => heldScan, 5_000);
      const parked = await successor.status({ runId });
      const missing = await successor.resume({ runId: `run-${"0".repeat(32)}` }).then(() => undefined, (e: unknown) => e as { code?: string });
      c("the run gate is open and the inherited run is still parked before retry completes", missing?.code === "not-found" && parked.status?.epoch === 1 && pending(parked, "Ship it?") !== undefined, { missing, status: parked.status });
      releaseScan?.();
      const recovered = releaseScan && await until(async () => { const v = await successor.status({ runId }); return v.status?.epoch === 2 ? v : undefined; }, 10_000);
      c("a fresh scan takes back the admitted run once without another reconcile call",
        recovered?.status?.epoch === 2 && pending(recovered, "Ship it?") !== undefined && recovered.journal.filter((r) => r.kind === "activation").length === 2, { status: recovered?.status, logs });
      c("the retry reads multiple batches without point reads for completed runs", batches > 1 && pointReads < 20, { batches, pointReads });
      const revoked = await successor.status({ runId: revokedId });
      c("the retry still leaves the revoked run parked", revoked.status?.epoch === 1 && revoked.revoked?.by === "operator"
        && revoked.journal.filter((r) => r.kind === "activation").length === 1, { status: revoked.status, logs });
      // Clean up the inherited run after the assertions, even on the pre-fix build.
      if (!recovered) await successor.resume({ runId });
      await successor.answer({ runId, stepKey: "/checkpoint:approve#0", value: "go" }, "operator");
      if (!await until(async () => stateOf(await successor.status({ runId })) === "completed" || undefined, 10_000))
        throw new Error("the recovered run did not complete");
    } finally {
      await hosting?.stop();
      for (const socket of sockets) socket.destroy();
      if (relay.listening) await new Promise<void>((done) => relay.close(() => done()));
    }
    mgrB = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
    await mgrB.start();
    const serviceB = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
    callB = async (command, args) => (await invokeCommand(nc!, spaceA, serviceB, command, args, {
      deadlineMs: 30_000, currentEpoch: async () => serviceB.responder.epoch,
      ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
    })).reply;
  }
  console.log("A6. the boot gate: no start or resume is served until the reconcile has taken back the predecessor's runs");
  {
    // A third checkpoint program parked under the successor, then the successor stopped: the run
    // is recorded running and is exactly what the next incarnation's reconcile takes back.
    const r = await callB("run-start", { source: CHECKPOINT, file: "cp3.cotal.js" });
    const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    const parked = await until(async () => { const v = await statusB(runId); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
    c("a third checkpoint program parks under the successor", parked !== undefined && stateOf(parked) === "running", parked?.status);
    await mgrB.stop({ withAgents: true });
    mgrB = undefined;
    // The host on its own, as the manager composes it, so the window between "serving" and
    // "reconciled" is held open by hand rather than raced. Its log is kept: a program's log lines go
    // nowhere else.
    const hostLog: string[] = [];
    const hosting = new RunHosting({
      space: spaceA, servers: brokerA.servers, endpoint: "manager", instanceId: mintLifecycleUid(),
      holder: { id: principalKey(DEV_OWNER, newIdentity().id).key, lifecycleUid: mintLifecycleUid() }, auth, log: (line: string) => void hostLog.push(line),
    });
    const code = (e: unknown) => (e as { code?: string })?.code;
    // A refusal at the admission cap gives the slot back. The parked run is the subject while no host
    // drives it: a resume claims its slot and reads its record before any drive, which is exactly
    // where the cap refuses. A finished run is refused before that, so a second host stands in now,
    // marked reconciled by hand so it takes nothing back and capped by hand, and nothing is driven.
    const capped = new RunHosting({
      space: spaceA, servers: brokerA.servers, endpoint: "manager", instanceId: mintLifecycleUid(),
      holder: { id: principalKey(DEV_OWNER, newIdentity().id).key, lifecycleUid: mintLifecycleUid() }, auth, log: () => undefined,
    });
    const gate = capped as unknown as { launching: Map<symbol, string | undefined>; reconciled: boolean };
    gate.reconciled = true;
    for (let i = 0; i < 8; i++) gate.launching.set(Symbol(`held-${i}`), `run-held${i}`);
    const first = await capped.resume({ runId }).then(() => undefined, (e: unknown) => e);
    const second = await capped.resume({ runId }).then(() => undefined, (e: unknown) => e);
    c("a resume refused at the admission cap is resource-exhausted and gives its slot back: the next attempt is refused the same way, never as a conflict on a run nobody is driving",
      code(first) === "resource-exhausted" && code(second) === "resource-exhausted" && capped.liveCount === 0, { first: code(first), second: code(second), live: capped.liveCount });
    c("and the refusal is not-executed and names the runs holding the launch slots",
      (first as { outcome?: string })?.outcome === "not-executed" && /\(run-held0, run-held1, .*run-held7\); nothing was written/.test(String((first as Error)?.message)), (first as Error)?.message);
    await capped.stop();
    // The boot gate refuses before any admission is read, so the served context here only needs
    // the shape: the issued caller on the versioned rail, as the manager's dispatcher hands it in.
    const served: EpServeContextT = {
      identity: { endpoint: "manager", instanceId: mintLifecycleUid(), epoch: 1 },
      subject: { plane: "request", rail: "v1", route: "one", endpoint: "manager", command: "run-start", target: null, caller, nonce: "n".repeat(22) },
      request: { v: 1, id: "i".repeat(22), op: { endpoint: "manager", command: "run-start" }, class: "ephemeral", replyExpected: true, from: { id: `${DEV_OWNER}.${id.id}`, name: id.id }, deadlineMs: 1000 },
    };
    const early = await hosting.start(served, { source: PURE, file: "pure.cotal.js" }).then(() => undefined, (e: unknown) => e);
    c("a start before the reconcile has returned is refused unavailable, never launched", code(early) === "unavailable" && hosting.liveCount === 0, early);
    const reconciling = hosting.reconcile();
    const during = await hosting.resume({ runId }).then(() => undefined, (e: unknown) => e);
    c("a resume of the very run the reconcile is taking back, arriving while it collects, is refused unavailable", code(during) === "unavailable", during);
    await reconciling;
    c("the reconcile took the parked run back: one live drive", hosting.liveCount === 1, hosting.liveCount);
    const after = await hosting.resume({ runId }).then(() => undefined, (e: unknown) => e);
    c("and once it has, a resume of that run is a conflict: one attempt per run", code(after) === "conflict" && hosting.liveCount === 1, after);
    // Started fresh on the successor at epoch 1, so the takeback is its epoch 2.
    const taken = await until(async () => { const v = await hosting.status({ runId }).catch(() => undefined); return v?.status?.epoch === 2 ? v : undefined; }, 15_000);
    c("the taken-back run is under epoch 2 with its pause still open", taken?.status?.epoch === 2 && pending(taken, "Ship it?") !== undefined, taken?.status);
    const answered = await hosting.answer({ runId, stepKey: "/checkpoint:approve#0", value: "go" }, "dana").then((v) => v, (e: unknown) => e);
    c("an answer through the host lands", typeof (answered as { answerId?: unknown })?.answerId === "string", answered);
    const done = await until(async () => { const v = await hosting.status({ runId }).catch(() => undefined); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    c("and the run completes there", stateOf(done) === "completed", done?.status);
    c("the program's log line is written to the hosting manager's log", hostLog.includes(`run ${runId}: log resolved resolved`), hostLog.filter((line) => line.startsWith(`run ${runId}`)));
    // A fresh attempt may record its program and activation without ever noting running.
    const freshId = `run-${newTakeoverId()}${newTakeoverId()}`;
    const freshTakeover = newTakeoverId();
    const readerNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", runId, takeoverId: newTakeoverId() } }), tls: false }), maxReconnectAttempts: 0 });
    let original: Awaited<ReturnType<typeof readRunAdmission>>;
    let pins: NonNullable<Awaited<ReturnType<typeof readRunRecord>>>["spec"]["value"]["pins"];
    try {
      original = await readRunAdmission(await jetstreamManager(readerNc), spaceA, "manager", runId);
      pins = (await readRunRecord(await openRecordsBucket(readerNc, spaceA), "manager", runId))!.spec.value.pins;
    } finally { await readerNc.close(); }
    const admitNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-admitter", { runAdmitter: { endpoint: "manager", runId: freshId } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const js = jetstream(admitNc);
      const createOnly = { create: async (key: string, data: Uint8Array) => {
        const h = headers();
        h.set("Nats-Expected-Last-Subject-Sequence", "0");
        return (await js.publish(`$KV.${admissionBucket(spaceA)}.${key}`, data, { headers: h })).seq;
      } } as unknown as Parameters<typeof createRunAdmission>[0];
      await createRunAdmission(createOnly, { ...original.admission, runId: freshId });
    } finally { await admitNc.close(); }
    const freshNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId: freshId, takeoverId: freshTakeover, instanceId: mintLifecycleUid(), epoch: 1 } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      await activateRun(jetstream(freshNc), await jetstreamManager(freshNc), { space: spaceA, runId: freshId, holder: `stopped.${freshTakeover}`, epoch: 1, fencingToken: 1, takeoverId: freshTakeover, at: Date.now(), expect: "new" });
      const kv = await openRecordsBucket(freshNc, spaceA);
      await createRunSpec(kv, "manager", freshId, { pins, createdAt: Date.now() });
      await recordRunProgram(kv, "manager", { v: 1, run: freshId, source: PURE, at: Date.now() });
    } finally { await freshNc.close(); }
    await hosting.resume({ runId: freshId });
    const fresh = await until(async () => { const v = await hosting.status({ runId: freshId }); return v.status?.state === "completed" ? v : undefined; }, 15_000);
    c("hosted resume recovers a fresh run with no first running note under epoch 2", fresh?.status?.epoch === 2 && fresh.status.fencingToken === 2, fresh?.status);
    // Revocation through the host (SPEC 14.8): the marker is written under a per-run admitter and a
    // hosted resume refuses by name, before any slot is spent on a drive.
    await hosting.revoke(runId, "operator", "withdrawn after review");
    const revokedResume = await hosting.resume({ runId }).then(() => undefined, (e: unknown) => e);
    c("a hosted resume of a revoked run is permission-denied naming who revoked it and why, and no drive is launched",
      code(revokedResume) === "permission-denied" && /revoked by operator \(withdrawn after review\)/.test(String((revokedResume as Error)?.message)) && hosting.liveCount === 0, revokedResume);
    await hosting.stop();
    // A user-auth mesh hosts no runs: the family is refused by name, and no host is stood up to
    // gate. The manager on a user-marked workspace, asked by a static caller holding `run`.
    const wsUser = mkdtempSync(join(tmpdir(), "cotal-runhost-wsUser-"));
    scratch.push(wsUser);
    mkdirSync(join(wsUser, ".cotal", "agents"), { recursive: true });
    saveSpaceAuth(authDir(wsUser), auth);
    mkdirSync(userAuthStateDir(wsUser, spaceA), { recursive: true });
    writeFileSync(join(userAuthStateDir(wsUser, spaceA), "idp.json"), "{}\n");
    recordMesh({ space: spaceA, server: brokerA.servers, root: wsUser, mode: "user", ts: new Date().toISOString() });
    // A second workspace is required so this manager is not the static successor.
    // The daemon already bound at wsA would then fail the store-identity challenge.
    // Unbind it first so start sees an absent rail (not a named store). Restore it
    // after this cell so A7's static successor still remints into the same store.
    await delivery?.stop().catch(() => {});
    delivery = undefined;
    const mgrU = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsUser });
    await mgrU.start();
    try {
      const serviceU = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
      const refused = (await invokeCommand(nc, spaceA, serviceU, "run-start", { source: PURE, file: "pure.cotal.js" }, { deadlineMs: 10_000, currentEpoch: async () => serviceU.responder.epoch })).reply;
      c("a user-auth mesh refuses run-start as unimplemented, naming the space: no host stands there, and no `--local` is offered", refused.ok === false && refused.error?.code === "unimplemented" && String(refused.error?.message).includes("user-auth space") && !String(refused.error?.message).includes("--local"), refused.error);
    } finally {
      await mgrU.stop({ withAgents: true });
      removeMesh(spaceA);
    }
    delivery = await bootDeliveryDaemon({
      space: spaceA, servers: brokerA.servers, auth,
      reloadStoreIdentity: workspaceSecretStore(wsA).identity,
    });
    mgrB = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
    await mgrB.start();
  }

  console.log("A7. `--local` on a static-auth mesh drives and answers under the run's own credentials");
  {
    // The mesh registry entry `cotal run` resolves the trust material through; the folder holds
    // the space signer, so the local drive mints the run-driver and run-operator profiles itself.
    recordMesh({ space: spaceA, server: brokerA.servers, root: wsA, mode: "auth", ts: new Date().toISOString() });
    const file = join(wsA, "cp-local.cotal.js");
    writeFileSync(file, CHECKPOINT);
    const LOGS: string[] = [];
    const realLog = console.log;
    console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
    const cli = async (positionals: string[], values: Record<string, string | boolean> = {}): Promise<string> => {
      LOGS.length = 0;
      await runWorkflow({ values: { server: brokerA.servers, space: spaceA, local: true, ...values }, positionals, raw: [] });
      return LOGS.join("\n");
    };
    let localId = "", journal = "", answer = "", finished = "", answered = "";
    try {
      // The drive holds this process until the pause is answered; it runs beside the answer below.
      // A local start names its own ceiling (SPEC 14.8): the operator's evidence, on the command line.
      const driven = cli(["start"], { file, "admit-read": "none", "admit-publish": "none" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
      for (let i = 0; i < 100 && localId === ""; i++) { await wait(100); localId = /starting run (run-[0-9a-f]+) on endpoint/.exec(LOGS.join("\n"))?.[1] ?? ""; }
      // A start that never names its run is graded below by name, not read further.
      if (localId !== "") {
        for (let i = 0; i < 50 && !journal.includes("asks        Ship it?"); i++) { await wait(200); journal = await cli(["journal", localId]); }
        answer = await cli(["answer", localId, "/checkpoint:approve#0"], { by: "dana", value: '"yes"' });
      }
      finished = await driven;
      if (localId !== "") answered = await cli(["journal", localId]);
    } finally {
      console.log = realLog;
      process.exitCode = undefined;
    }
    c("a local start on the auth broker activates under the run-driver credential it minted for itself", localId !== "", localId);
    c("a local journal read rides a one-shot run-operator READ credential", journal.includes("/checkpoint:approve#0  pending"), journal);
    // The receipt names the step, the value and the answer id; the answerer `--by` named is on the
    // journal's answered line.
    c("a local answer rides the ANSWERING form and names the answerer with --by",
      answer.includes("Answer accepted") && /Step:\s+\/checkpoint:approve#0/.test(answer) && /Value:\s+"yes"/.test(answer) && /Answer id:\s+\S+/.test(answer)
        && answered.split("\n").some((l) => l.includes("/checkpoint:approve#0") && l.includes("answered") && l.includes("dana")),
      { answer, answered });
    c("and the held local drive then completes", finished.includes(`run ${localId}: completed`), finished);
    // A revoked run is not resumed: the marker is written from the folder's trust material, the
    // resume refuses by name, and a second revoke is not an error.
    let revoked = "", again = "", resumed = "";
    // The CLI refuses through `console.error` + `process.exit(1)`; in-process, the exit is turned
    // into a throw and the message captured, so the refusal is read rather than the suite ended.
    const realError = console.error, realExit = process.exit;
    console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
    console.error = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
    process.exit = ((code?: number) => { throw new Error(`exit ${code}: ${LOGS.join("\n")}`); }) as never;
    try {
      revoked = await cli(["revoke", localId], { by: "dana", reason: "the review was withdrawn" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
      again = await cli(["revoke", localId], { by: "dana", reason: "again" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
      resumed = await cli(["resume", localId], { file }).then((out) => out, (e: Error) => `threw: ${e.message}`);
    } finally {
      console.log = realLog;
      console.error = realError;
      process.exit = realExit;
      process.exitCode = undefined;
    }
    c("`cotal run revoke --local` writes the revocation marker and says what it means", revoked.includes(`run ${localId} on manager: revoked by dana (the review was withdrawn)`), revoked);
    c("a second revoke is idempotent and keeps the first marker's reason", again.includes("revoked by dana (the review was withdrawn)"), again);
    c("a local resume of the revoked run is refused by name, before any drive", resumed.includes("threw:") && resumed.includes("revoked by dana"), resumed);
    // A local run's helper is bounded by the ceiling the operator named on the command line (SPEC 14.8).
    const reader = join(wsA, "reader-local.cotal.js");
    writeFileSync(reader, 'const h = await spawn({ name: "loc-reader", prompt: "You read review.", allowSubscribe: ["review"] }, { events: false });\nlog("seat", h.agent);\n');
    const wider = join(wsA, "wider-local.cotal.js");
    writeFileSync(wider, 'await spawn({ name: "loc-wide", prompt: "You read secret.", allowSubscribe: ["secret"] }, { events: false });\n');
    let readerOut = "", readerShow = "", widerOut = "";
    process.env.COTAL_DEFAULT_AGENT = "run-answer-stub";
    console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
    try {
      readerOut = await cli(["start"], { file: reader, "admit-read": "review", "admit-publish": "none" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
      const readerId = /starting run (run-[0-9a-f]+) on endpoint/.exec(LOGS.join("\n"))?.[1] ?? "";
      if (!readerOut.includes(": completed")) readerShow = await cli(["show", readerId]).then((out) => out, (e: Error) => `threw: ${e.message}`);
      widerOut = await cli(["start"], { file: wider, "admit-read": "review", "admit-publish": "none" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
    } finally {
      console.log = realLog;
      delete process.env.COTAL_DEFAULT_AGENT;
      process.exitCode = undefined;
    }
    c("a local run's helper reading a channel the operator admitted launches, and the run completes", readerOut.includes(": completed"), { readerOut, readerShow });
    c("a local run's helper reading past the admitted channels is refused, naming the channel and the --local ceiling",
      widerOut.includes("threw:") && widerOut.includes("allowSubscribe secret") && widerOut.includes("`--admit-read`"), widerOut);
    // A local run admitted before this release recorded the CLI's own holder id as its caller's uid
    // and its channels as chat subjects alone, so its helpers cannot be measured. The admission is
    // written as that release wrote it: create-only, under a one-shot run-admitter credential.
    const oldId = "run-00112233445566778899aabbccddeeff", oldActor = "cli_run_0a1b2c3d";
    const admitNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-admitter", { runAdmitter: { endpoint: "manager", runId: oldId } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const js = jetstream(admitNc);
      const createOnly = { create: async (key: string, data: Uint8Array) => {
        const h = headers();
        h.set("Nats-Expected-Last-Subject-Sequence", "0");
        return (await js.publish(`$KV.${admissionBucket(spaceA)}.${key}`, data, { headers: h })).seq;
      } } as unknown as Parameters<typeof createRunAdmission>[0];
      await createRunAdmission(createOnly, {
        version: 1, space: spaceA, endpoint: "manager", runId: oldId, instanceId: "0a1b2c3d4e5f60718293a4b5c6",
        caller: { owner: DEV_OWNER, actor: oldActor, uid: "u_0a1b2c3d4e5f60718293" },
        ceiling: { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "patterns", patterns: [chatSubject(spaceA, "*", "*", "review")] }, deny: [] } },
        provenance: { kind: "operator", by: oldActor, reason: "cotal run start --local --admit-read review --admit-publish none" },
        admittedAt: Date.now(),
      });
    } finally {
      await admitNc.drain().catch(() => admitNc.close());
    }
    const oldDriver = runDriverCaller(oldId);
    const oldSpawn = await mgrB!.startAgent({ name: "old-reader", agent: "run-answer-stub", persona: { prompt: "You read review." }, events: false, runId: oldId },
      principalKey(oldDriver.owner, oldDriver.actor).key, undefined, oldDriver);
    c("a local run admitted before this release is refused its helpers by name, and told to start again",
      oldSpawn.ok === false && String(oldSpawn.error).includes(`run ${oldId}'s admission records caller uid`) && String(oldSpawn.error).includes("Start the run again"), oldSpawn);
  }

  console.log("A8. the launch deadline a client uses outlives the manager's activation wait");
  c("RUN_LAUNCH_DEADLINE_MS > RUN_ACTIVATION_WAIT_MS, so the manager's own \"still launching\" refusal is what a slow activation reads as",
    RUN_LAUNCH_DEADLINE_MS > RUN_ACTIVATION_WAIT_MS, { RUN_LAUNCH_DEADLINE_MS, RUN_ACTIVATION_WAIT_MS });

  console.log("A9. the same manager resumes a hosted run after a broker outage");
  {
    const file = join(wsA, "outage.cotal.js");
    writeFileSync(file, 'await sleep("8s", { name: "before" }); await sleep("1s", { name: "after" });');
    const cli = async (...args: string[]) => (await execFile(process.execPath,
      [resolve("bin/dist/cotal.js"), "run", ...args, "--space", spaceA, "--server", brokerA.servers, "--json"],
      { cwd: wsA, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, timeout: 30_000 })).stdout;
    const creds = await mintCreds(auth, newIdentity(), "delivery");
    const timerConnection = () => dialBroker(brokerA.servers, creds, -1);
    let timerNc = await timerConnection();
    try {
      const timer = await startTimerWriter(timerNc, spaceA);
      void timer.done.catch(() => {});
      const start = JSON.parse(await cli("start", "--file", file));
      const runId: string = start.result.result.runId;
      const show = async (): Promise<RunStatusViewT> => JSON.parse(await cli("show", runId)).result.view;
      const parked = await until(async () => {
        const view = await show();
        return pendingStep(view, "/sleep:before#0") !== undefined ? view : undefined;
      }, 15_000);
      if (!parked) throw new Error("the outage run never parked at its first sleep");
      const errors: string[] = [];
      const realError = console.error;
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); realError(...args); };
      try {
        await brokerA.interrupt(async () => {
          const interrupted = await until(async () => errors.find(line => line.includes(runId)
            && line.includes('"released" status write did not land')), 80_000);
          if (!interrupted) throw new Error("the outage did not interrupt a journal append");
        });
      } finally {
        console.error = realError;
        await timerNc.close();
        await timer.stop();
      }
      timerNc = await timerConnection();
      const restarted = await startTimerWriter(timerNc, spaceA);
      void restarted.done.catch(() => {});
      const completed = await until(async () => {
        const view = await show().catch(() => undefined);
        return view?.status?.state === "completed" ? view : undefined;
      }, 45_000);
      const activations = completed?.journal.flatMap(row => row.kind === "activation" ? [row.epoch] : []);
      c("the original manager replays and activates exactly one successor without a resume command",
        JSON.stringify(activations) === "[1,2]" && completed?.status?.holder.split(".")[0] === parked.status?.holder.split(".")[0], activations);
      c("the recovered run completes both recorded sleeps", ["before", "after"].every(name =>
        completed?.journal.some(row => row.kind === "step" && row.step === `/sleep:${name}#0` && row.outcome === "ok")), completed?.journal);
      await restarted.stop();
    } finally {
      await timerNc.close();
    }
  }

  await nc.drain().catch(() => undefined);
  nc = undefined;
  await mgrB.stop({ withAgents: true });
  mgrB = undefined;
} catch (e) {
  fail++;
  console.log("  ✗ FAIL: phase A threw", (e as Error).stack ?? String(e));
  // Phase B reuses `mgr`, so a phase-A manager a throw left running must stop here, seats with it,
  // or it keeps driving runs and logging into phase B's captured output.
  try { await mgr?.stop({ withAgents: true }); } catch { /* reported by the teardown census */ }
  try { await mgrB?.stop({ withAgents: true }); } catch { /* reported by the teardown census */ }
  mgr = undefined;
  mgrB = undefined;
}

// ── Phase B: open broker, the shipped `cotal run` client ─────────────────────────────────────
try {
  const port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  const spaceB = "runhost-open";
  const sd = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}runhost-js-`));
  scratch.push(sd);
  const broker = spawnProc("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", sd], { stdio: "ignore" });
  teardownOnSignal(broker, sd);
  kids.push(broker);
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { up = (await probeConnect(server, { timeoutMs: 400 })).ok; if (!up) await wait(120); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  await setupSpaceStreams({ servers: server, space: spaceB });
  const wsB = mkdtempSync(join(tmpdir(), "cotal-runhost-wsB-"));
  scratch.push(wsB);
  mkdirSync(join(wsB, ".cotal", "agents"), { recursive: true });
  recordMesh({ space: spaceB, server, root: wsB, mode: "open", ts: new Date().toISOString() });
  const file = join(wsB, "cp.cotal.js");
  writeFileSync(file, CHECKPOINT);
  const runCli = (...args: string[]) => execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", ...args], {
    cwd: wsB, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" }, timeout: 30_000,
  });
  const { stdout: localList } = await runCli("list", "--local", "--plain");
  c("B0. The local list on a broker-only open mesh keeps the local journal and offers offline simulation instead of start",
    localList.includes("Open meshes cannot host workflow runs.") && ["cotal", "pnpm cotal"].some((cli) =>
      localList.includes(`${cli} r show <run-id> --local`) && localList.includes(`${cli} r simulate <file>`) && !localList.includes(`${cli} r start`)), localList);
  const { stdout: hostedList, stderr: hostedListErrors } = await runCli("--space", spaceB, "--server", server, "--plain");
  c("B0b. The hosted list on a broker-only open mesh succeeds and points to the local inventory and offline simulation",
    hostedList.includes("Open meshes cannot host workflow runs.") && hostedListErrors === "" && ["cotal", "pnpm cotal"].some((cli) =>
      hostedList.includes(`${cli} r list --local --space ${spaceB} --server '${server}'`) && hostedList.includes(`${cli} r simulate <file>`)
        && !hostedList.includes(`${cli} r start`)), { hostedList, hostedListErrors });
  const selectors = ["--endpoint", "custom", "--space", spaceB, "--server", server, "--json"];
  const missing = ["show", "run-missing", ...selectors];
  const lookup = (...flags: string[]) => runCli(...missing, ...flags).catch((error: { code?: number; stdout: string; stderr: string }) => error);
  const [direct, local, pinned] = await Promise.all([lookup(), lookup("--local"), lookup("--on", mintLifecycleUid())]);
  const missingResult = JSON.parse(direct.stdout || "{}");
  c("B0d. Unpinned show on a broker-only open mesh reports a missing run just as an explicit local read does",
    "code" in direct && direct.code === 2 && direct.stderr === "" && direct.stdout === local.stdout && missingResult.error?.code === "TARGET_NOT_FOUND"
      && missingResult.target?.space === spaceB && missingResult.target?.endpoint === "custom" && missingResult.target?.run === "run-missing"
      && missingResult.error?.remedy === `list the recorded runs with \`cotal run list --local --space ${spaceB} --server '${server}' --endpoint custom --json\``, direct);
  const pinnedError = JSON.parse(pinned.stdout || "{}").error;
  c("B0e. An explicit manager pin does not read the broker journal",
    "code" in pinned && pinned.code === 2 && pinned.stderr === "" && pinnedError?.code === "TARGET_UNAVAILABLE"
      && pinnedError?.remedy.endsWith("a stack started with --no-manager has none"), pinned);
  const inventoryArgs = ["list", "--endpoint", "custom", "--space", spaceB, "--server", server, "--json"];
  const hostedInventory = await runCli(...inventoryArgs);
  const localInventory = await runCli(...inventoryArgs, "--local");
  const unchecked = JSON.parse(hostedInventory.stdout);
  const checked = JSON.parse(localInventory.stdout);
  c("B0c. Workflow JSON distinguishes an unchecked broker-only inventory from a checked empty endpoint",
    hostedInventory.stderr === "" && unchecked.outcome === "ok" && unchecked.completeness === "not-checked"
      && unchecked.result?.kind === "runs" && unchecked.result.items?.length === 0
      && unchecked.warnings?.length === 1 && unchecked.warnings[0]?.code === "TARGET_UNAVAILABLE"
      && unchecked.warnings[0]?.message.includes("Add `--local` to this command")
      && localInventory.stderr === "" && checked.outcome === "ok" && checked.completeness === "complete"
      && checked.result?.kind === "runs" && checked.result.items?.length === 0
      && checked.warnings?.length === 1 && checked.warnings[0]?.code === "ENDPOINT_HAS_NO_RUNS"
      && checked.warnings[0]?.target.endpoint === "custom", { hostedInventory, localInventory });
  const brokerOnlyStart = await runCli("start", "./cp.cotal.js", "--json").catch((error: { code?: number; stdout?: string }) => error);
  const plainStart = await runCli("start", "./cp.cotal.js", "--plain").catch((error: { code?: number; stderr?: string }) => error);
  const refusal = JSON.parse(brokerOnlyStart.stdout || "{}");
  const openStartRemedy = "test the program offline with `cotal r simulate <file>`, or use a static-auth mesh to host the run";
  c("B0a. Hosted start on a broker-only open mesh gives the same simulation and static-auth guidance in JSON and plain output",
    "code" in brokerOnlyStart && brokerOnlyStart.code === 2 && refusal.outcome === "refused" && refusal.target?.space === spaceB
      && refusal.error?.code === "UNSUPPORTED" && refusal.error?.message === "an open mesh cannot host workflow runs because it does not issue caller authority or record run admission"
      && refusal.error?.remedy === openStartRemedy
      && "code" in plainStart && plainStart.code === 2
      && plainStart.stderr?.split("\n").some((line) => line.trim() === openStartRemedy) === true, { refusal, plainStart });
  mgr = new Manager({ space: spaceB, servers: server, runtime: "pty", workspaceRoot: wsB });
  await mgr.start();

  const LOGS: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
  const cli = async (positionals: string[], values: Record<string, string | boolean> = {}): Promise<string> => {
    LOGS.length = 0;
    await runWorkflow({ values: { server, space: spaceB, ...values }, positionals, raw: [] });
    return LOGS.join("\n");
  };
  // An open mesh issues no caller authority and keeps no admission store (SPEC 14.8), so it hosts
  // no run and admits no local one: both refusals name the fact. The hosted one is classified for
  // the command kernel; the local one goes through `console.error` +
  // `process.exit(1)`, captured here the way A7 captures them.
  const realError = console.error, realExit = process.exit;
  console.error = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
  process.exit = ((code?: number) => { throw new Error(`exit ${code}: ${LOGS.join("\n")}`); }) as never;
  let hostedOut = "", localOut = "", ps = "", plainPs = "";
  let hostedRefusal: { outcome?: unknown; code?: unknown } | undefined, unknownRun: { outcome?: unknown; code?: unknown; message?: unknown } | undefined;
  let unknownPin: { outcome?: unknown; code?: unknown; message?: unknown; remedy?: unknown } | undefined, pinMs = -1, pinnedPs = "";
  const madeUp = mintLifecycleUid();
  try {
    hostedOut = await cli(["start"], { file }).then((out) => out, (e: Error) => { hostedRefusal = e as typeof hostedRefusal; return `threw: ${e.message}`; });
    localOut = await cli(["start"], { file, local: true, "admit-read": "none", "admit-publish": "none" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
    // `--json` writes one result envelope straight to stdout, so the listing is read there.
    const realWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => { LOGS.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)); return true; }) as typeof process.stdout.write;
    try { ps = await cli(["ps"], { json: true }); } finally { process.stdout.write = realWrite; }
    plainPs = await cli(["ps"], { plain: true });
    await cli(["show", "run-00000000000000000000000000000000"], { json: true }).catch((e: unknown) => { unknownRun = e as typeof unknownRun; });
    // A pin that names no running manager is refused before any describe, so it does not wait out
    // the describe's deadline, and it names the manager that does run.
    const startedAt = Date.now();
    await cli(["ps"], { on: madeUp }).catch((e: unknown) => { unknownPin = e as typeof unknownPin; });
    pinMs = Date.now() - startedAt;
    const named = /the one running is ([a-z0-9]+)\./.exec(String(unknownPin?.message ?? ""))?.[1];
    if (named !== undefined) pinnedPs = await cli(["ps"], { on: named }).then(() => "ok", (e: Error) => `threw: ${e.message}`);
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exit = realExit;
    process.exitCode = undefined;
  }
  c("B1. `cotal run start` on an open mesh with a manager is still refused as UNSUPPORTED", hostedRefusal?.outcome === "refused" && hostedRefusal.code === "UNSUPPORTED" && hostedOut.includes("an open mesh cannot host workflow runs"), hostedOut);
  c("B2. `cotal run start --local` on an open mesh is refused before any drive: no admission store stands there", localOut.includes("threw: exit 1") && localOut.includes("an open mesh keeps no admission store"), localOut);
  const listed = (() => { try { return JSON.parse(ps) as { command?: unknown; outcome?: unknown; target?: { space?: unknown }; result?: { kind?: unknown; items?: unknown } }; } catch { return undefined; } })();
  c("B3. `cotal run ps` still reads there, and lists nothing", listed?.command === "run" && listed.outcome === "ok" && listed.target?.space === spaceB
    && listed.result?.kind === "runs" && Array.isArray(listed.result.items) && listed.result.items.length === 0, ps);
  c("B3a. The open mesh list explains that it cannot host runs and offers offline simulation instead of start",
    plainPs.includes("Open meshes cannot host workflow runs.") && plainPs.includes("cotal r simulate <file>") && !plainPs.includes("cotal r start"), plainPs);
  c("B4. `cotal run show` of a run the manager holds no record of is refused TARGET_NOT_FOUND for the command kernel", unknownRun?.outcome === "refused" && unknownRun.code === "TARGET_NOT_FOUND" && String(unknownRun.message).includes("no record"), unknownRun);
  c("B5. `cotal run ps --on <id>` naming no running manager is refused TARGET_NOT_FOUND at once, naming the pin and the manager that runs",
    unknownPin?.outcome === "refused" && unknownPin.code === "TARGET_NOT_FOUND" && pinMs < 5_000
      && String(unknownPin.message).startsWith(`--on ${madeUp} names no manager running for space ${spaceB}; the one running is `) && !/ep\.v1|rail|SPEC/.test(String(unknownPin.message))
      && /^run it again with --on [a-z0-9]+, or without --on$/.test(String(unknownPin.remedy)), { unknownPin, pinMs });
  c("B6. and the manager it names is the running one: `run ps --on` that id reads", pinnedPs.includes("ok"), pinnedPs);
  await mgr.stop({ withAgents: true });
  mgr = undefined;
  const recordedId = "run-recorded";
  const recordedAt = Date.now();
  const fixture = await connect({ servers: server });
  try {
    await createRunSpec(await openRecordsBucket(fixture, spaceB), "custom", recordedId, {
      pins: { seed: "recorded", startedAt: recordedAt, yieldEvery: 1, stepBudget: 1, effectCeiling: 1, languageVersion: "1" }, createdAt: recordedAt,
    });
    const takeoverId = newTakeoverId();
    await activateRun(jetstream(fixture), await jetstreamManager(fixture), {
      space: spaceB, runId: recordedId, holder: `fixture.${takeoverId}`, epoch: 1, fencingToken: 1, takeoverId, at: recordedAt, expect: "new",
    });
  } finally { await fixture.close(); }
  const recorded = await runCli("show", recordedId, ...selectors);
  const recordedResult = JSON.parse(recorded.stdout);
  c("B7. Unpinned show reads a recorded journal at the requested endpoint directly from the broker",
    recorded.stderr === "" && recordedResult.outcome === "ok" && recordedResult.target?.space === spaceB
      && recordedResult.result?.view?.runId === recordedId && recordedResult.result.view.endpoint === "custom"
      && recordedResult.result.view.journal.some((row: RunJournalRowT) => row.kind === "activation" && row.epoch === 1), recorded);
} catch (e) {
  fail++;
  console.log("  ✗ FAIL: phase B threw", (e as Error).stack ?? String(e));
}

async function checkHostedTurnOutages(): Promise<void> {
  const space = "runhost-turns";
  const turnAuth = await createSpaceAuth(space);
  const broker = await bootBroker(turnAuth);
  const root = mkdtempSync(join(tmpdir(), "cotal-runhost-turns-"));
  scratch.push(root);
  let host: InstanceType<typeof Manager> | undefined;
  let daemon: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  try {
    const provisioner = await mintCreds(turnAuth, newIdentity(), "provisioner");
    await setupSpaceStreams({ servers: broker.servers, space, creds: provisioner });
    await checkDisconnectedWatcher(broker.servers, provisioner);
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
    saveSpaceAuth(authDir(root), turnAuth);
    recordMesh({ space, server: broker.servers, root, mode: "auth", ts: new Date().toISOString() });
    for (const name of ["turn-unanswered", "turn-reconnect", "turn-expires", "turn-control", "turn-ordered", "turn-closed", "turn-cancelled", "turn-late", "turn-bounded", "turn-journal-restore", "turn-journal-cancel", "turn-journal-timeout", "turn-race", "turn-race-bound", "turn-parallel", "turn-local-race", "turn-refused-race"])
      writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\nagent: run-answer-stub\ncapabilities: []\n---\n`);
    daemon = await bootDeliveryDaemon({ space, servers: broker.servers, auth: turnAuth, reloadStoreIdentity: workspaceSecretStore(root).identity });
    const manager = new RefusingTurnCancelManager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
    host = manager;
    await host.start();
    const cli = async (...args: string[]) => JSON.parse((await execFile(process.execPath,
      [resolve("bin/dist/cotal.js"), "run", ...args, "--space", space, "--server", broker.servers, "--json"],
      { cwd: root, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, timeout: 15_000 })).stdout);
    const goalReader = await mintCreds(turnAuth, newIdentity(), "goal-writer", { goalWriter: { endpoint: "manager" } });
    const readTurnState = async (runId: string, goalId: string) => {
      const nc = await dialBroker(broker.servers, goalReader, 0);
      try { return (await readGoalResult(await actionContext(nc, space), { endpoint: "manager", caller: runDriverCaller(runId), goalId }))?.state; }
      finally { await nc.close(); }
    };
    const start = async (source: string) => {
      const file = join(root, "turn-outage.cotal.js");
      writeFileSync(file, source);
      return (await cli("start", "--file", file)).result.result.runId as string;
    };
    const show = async (runId: string) => {
      try { return (await cli("show", runId)).result.view as RunStatusViewT; }
      catch { return undefined; }
    };
    await checkTurnCancelRefusal(manager, start, show);
    await checkLocalTurnCancellation(manager, root, broker.servers, space, readTurnState);
    await turnOutageCells(host, broker, space, root, readTurnState, start, show);
  } finally {
    try { await host?.stop({ withAgents: true }); } finally {
      try { await daemon?.stop(); } finally { await broker.stop(); }
    }
  }
}

class RefusingTurnCancelManager extends Manager {
  refuseGoal?: string;
  refusals = 0;

  protected override async serveTurnCancel(ctx: EpServeContextT): Promise<{ goalId: string; state: string }> {
    if (this.refuseGoal !== undefined && (ctx.request.args as { goalId?: string } | undefined)?.goalId === this.refuseGoal) {
      this.refusals++;
      throw new EpEnvelopeError("failed-precondition", "fixture refuses withdrawal of this turn");
    }
    return super.serveTurnCancel(ctx);
  }
}

function turnCancellationRace(name: string, local = false) {
  const sleep = MeshHandler.prototype.sleep;
  const append = RunJournalStore.prototype.append;
  let openWinner!: () => void, openAfter!: () => void;
  const winner = new Promise<void>(resolve => { openWinner = resolve; });
  const after = new Promise<void>(resolve => { openAfter = resolve; });
  let atAfter = false;
  let bound: { runId: string; goalId: string } | undefined;
  let errorMessage: string | undefined;
  MeshHandler.prototype.sleep = async function (req, ctx) {
    if (ctx.key.name === `${name}-winner`) { await winner; return null; }
    if (ctx.key.name === `${name}-after`) { atAfter = true; await after; return null; }
    return sleep.call(this, req, ctx);
  };
  RunJournalStore.prototype.append = async function (entry) {
    await append.call(this, entry);
    if (entry.kind !== "turn" || entry.name !== name) return;
    if (entry.state === "pending" && typeof entry.external?.goalId === "string")
      bound = { runId: entry.run, goalId: entry.external.goalId };
    if (entry.status === "failed") errorMessage = entry.error?.message;
  };
  return {
    source: `const seat = await spawn(${local ? `{ name: "${name}", prompt: "Wait for a turn." }` : JSON.stringify(name)}, { events: false });
      await race({ winner: async () => { await sleep("1s", { name: "${name}-winner" }); return "winner"; },
        loser: async () => { await turn(seat, { name: "${name}", deadline: "2m" }); } }, { name: "scope" });
      await sleep("1s", { name: "${name}-after" });`,
    bound: () => bound, errorMessage: () => errorMessage, atAfter: () => atAfter, openWinner, openAfter,
    close() { openWinner(); openAfter(); MeshHandler.prototype.sleep = sleep; RunJournalStore.prototype.append = append; },
  };
}

function recordTurnRaceSeat(manager: InstanceType<typeof Manager>, name: string) {
  const pid = (manager as unknown as HostedTurnHarness).agents.get(name)?.handle.pid;
  if (pid === undefined) throw new Error(`${name}: bound turn has no live seat process`);
  ownedSeats.push(recordOwnedSeat(name, pid));
}

async function checkTurnCancelRefusal(manager: RefusingTurnCancelManager, start: (source: string) => Promise<string>,
  show: (id: string) => Promise<RunStatusViewT | undefined>,
): Promise<void> {
  const name = "turn-refused-race";
  const race = turnCancellationRace(name);
  try {
    const runId = await start(race.source);
    const turn = await until(async () => race.bound(), 20_000);
    const slot = (manager as unknown as HostedTurnHarness).runHosting.runs.get(runId);
    if (turn === undefined || slot === undefined) throw new Error(`${name}: loser did not park`);
    recordTurnRaceSeat(manager, name);
    manager.refuseGoal = turn.goalId;
    race.openWinner();
    const reachedAfter = await Promise.race([slot.drive.done.then(() => false), until(async () => race.atAfter() ? true : undefined, 10_000)]);
    const beforeCompletion = await show(runId);
    race.openAfter();
    const outcome = await outcomeWithin(slot.drive, 15_000);
    const view = await show(runId);
    const loser = beforeCompletion?.journal.find(row => row.kind === "step" && row.effect === "turn" && row.state === "settled");
    c("a final Manager refusal fails only the losing turn and the hosted race continues without release",
      manager.refusals === 1 && reachedAfter === true && beforeCompletion?.status?.state === "running"
        && loser?.kind === "step" && loser.status === "failed" && loser.errorCode === "L4000"
        && race.errorMessage()?.includes("fixture refuses withdrawal of this turn") === true
        && outcome?.status === "completed" && view?.status?.state === "completed" && view.status.epoch === 1
        && view.journal.filter(row => row.kind === "step" && row.status === "failed").length === 1,
      { refusals: manager.refusals, reachedAfter, loser, errorMessage: race.errorMessage(), outcome, status: view?.status });
  } finally { delete manager.refuseGoal; race.close(); }
}

async function checkLocalTurnCancellation(manager: InstanceType<typeof Manager>, root: string, server: string, space: string,
  readTurnState: (runId: string, goalId: string) => Promise<string | undefined>,
): Promise<void> {
  const name = "turn-local-race";
  const race = turnCancellationRace(name, true);
  const file = join(root, `${name}.cotal.js`);
  writeFileSync(file, race.source);
  const defaultAgent = process.env.COTAL_DEFAULT_AGENT;
  process.env.COTAL_DEFAULT_AGENT = "run-answer-stub";
  const driven = runWorkflow({ values: { server, space, local: true, file, "admit-read": "none", "admit-publish": "none" },
    positionals: ["start"], raw: [] }).then(() => "returned", (e: Error) => e.message);
  try {
    const turn = await Promise.race([driven.then(() => undefined), until(async () => race.bound(), 20_000)]);
    if (turn === undefined) throw new Error(`${name}: local loser did not park`);
    recordTurnRaceSeat(manager, name);
    const beforeWinner = await readTurnState(turn.runId, turn.goalId);
    race.openWinner();
    const reachedAfter = await Promise.race([driven.then(() => false), until(async () => race.atAfter() ? true : undefined, 10_000)]);
    const beforeCompletion = await readTurnState(turn.runId, turn.goalId);
    race.openAfter();
    const result = await driven;
    const afterCompletion = await readTurnState(turn.runId, turn.goalId);
    c("a local race withdraws the losing turn at the Manager before the run completes",
      beforeWinner === undefined && reachedAfter === true && beforeCompletion === "cancelled" && result === "returned" && process.exitCode === undefined,
      { beforeWinner: beforeWinner ?? "pending", reachedAfter, beforeCompletion: beforeCompletion ?? "pending", afterCompletion, result, exitCode: process.exitCode });
  } finally {
    race.close();
    await driven;
    if (defaultAgent === undefined) delete process.env.COTAL_DEFAULT_AGENT;
    else process.env.COTAL_DEFAULT_AGENT = defaultAgent;
    process.exitCode = undefined;
  }
}

// Teardown runs on the failing path too, so a phase that threw with seats up still takes them down.
// Phase A's own catch already stopped `mgrB`; `mgr` here is phase B's.
try { await nc?.drain(); } catch { /* teardown */ }
try { await mgr?.stop({ withAgents: true }); } catch { /* teardown */ }
try { await delivery?.stop(); } catch { /* teardown */ }
for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* gone */ } }
await brokerA.stop().catch(() => undefined);

console.log("C. accepted turns survive broker reconnection until their own deadline");
try { await checkHostedTurnOutages(); } catch (e) {
  fail++;
  console.log("  ✗ FAIL: phase C threw", (e as Error).stack ?? String(e));
}
{
  // An unverifiable seat is a failure here, never an exit: the cell cannot claim a clean teardown
  // for a process whose identity it could not check.
  const leftBehind = await awaitSeatsExited(ownedSeats, 5_000);
  c("teardown: no seat process this suite's managers spawned outlives the managers' own stop",
    leftBehind.running.length === 0 && leftBehind.unverifiable.length === 0, leftBehind);
  // Bounded fallback for a red run: SIGKILL only a recorded seat whose start identity still
  // verifies. An unverifiable one is refused and reported, never signalled.
  const { signalled, refused } = killVerifiedSeats(ownedSeats);
  if (signalled.length) console.log(`  ! SIGKILLed verified seat processes left running: ${signalled.join(", ")}`);
  if (refused.length) console.log(`  ! refused to signal seats with unverifiable identity: ${JSON.stringify(refused)}`);
  const stillUp = await awaitSeatsExited(ownedSeats, 5_000);
  if (stillUp.running.length) console.log(`  ! seat processes still running after SIGKILL: ${stillUp.running.join(", ")}`);
}

const EXPECTED_CELLS = 139;
if (pass + fail !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE — ran ${pass + fail} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  fail += 1;
}
rc = fail === 0 ? 0 : 1;
for (const d of scratch) rmSync(d, { recursive: true, force: true });
console.log(`run-host-live.smoke: ${pass} passed, ${fail} failed`);
process.exit(rc);
