/**
 * `turn` on the real planes: the manager's turn RELAY, submitted under the step's own identity.
 *
 * The load-bearing properties, one block each: the goalId is the request id and the acceptance
 * floor binds before the terminal wait (spawn's recovery discipline, so a resumed run re-attaches
 * instead of re-relaying); the seat's context — every unconsumed notice addressed to it — rides
 * the submission as one durable payload and is consumed BY the goal that carried it; the deadline
 * is double-covered and the client's own armed pause is the L4003 authority that outlives a dead
 * manager; seat death is L4002 whether the manager said so (the reap terminal) or presence did
 * (the client's own watch); a handoff yield resolves against the run roster (L4005 outside it,
 * L4004 across worktrees) and honoring one — the next turn in the scope targeting its `to` —
 * links the goal chain and moves the run record's conversation owner, most-recent-per-scope,
 * with ambiguity recording nothing.
 *
 * The far side is a suite-served MANAGER-SHAPED goal endpoint built from core primitives (the
 * runtime never imports `@cotal-ai/manager`); the real-manager fidelity ride is bin/smoke's. The
 * suite scripts each turn's terminal — it IS the seat's yield, reduced to the fact the client
 * reads back.
 *
 * Run: pnpm smoke:runtime-mesh-turn   (needs nats-server on PATH)
 */
import { spawn as spawnProc } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, TimeoutError } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  AGENT_ASLEEP_CODE,
  AGENT_ASLEEP_DETAIL,
  isReachable,
  createEndpointStreams,
  createSpaceStreams,
  openRecordsBucket,
  timerWriterContext,
  timerWriterConsumerConfig,
  timerWriterDurable,
  armCheckpointTimer,
  eptReqStreamName,
  presenceBucket,
  readCheckpointSettle,
  readGoalStatus,
  compileContract,
  TURN_INPUT_SCHEMA,
  SPAWN_INPUT_SCHEMA,
  SPAWN_OUTPUT_SCHEMA,
  GRACEFUL_INPUT_SCHEMA,
  STOP_OUTPUT_SCHEMA,
  INSPECT_INPUT_SCHEMA,
  AGENT_ROW_SCHEMA,
  CANCEL_INPUT_SCHEMA,
  TURN_YIELD_OUTPUT_SCHEMA,
  TURN_OUTPUT_SCHEMA,
  contractDigest,
  contractStoreContext,
  publishContractArtifact,
  contractArtifactCanonicalBytes,
  epAuthBucket,
  serveIssuanceGateKv,
  provisionEndpointGateOpen,
  endpointRegistrationBarrier,
  registerServiceInstance,
  authorizeServeGrant,
  serveEndpoint,
  actionContext,
  bindGoal,
  createGoal,
  commitGoalResult,
  requestGoalCancel,
  recordGoalIndex,
  mintCheckpoint,
  resumeCheckpoint,
  expireCheckpoint,
  goalKey,
  turnHoldToken,
  goalRefOf,
  submissionFingerprint,
  writeRunNotice,
  readRunNotice,
  createRunSpec,
  writeRunStatus,
  replayRunJournal,
  newTakeoverId,
  EpEnvelopeError,
  EP_UNANSWERED,
  type EpCommandDef,
  type EpServeContext,
  type EpCaller,
  type Presence,
  type AgentStopped,
  type ActionContext,
} from "@cotal-ai/core";
import { EffectError, type JournalEntry } from "@cotal-ai/lang";
import { MeshHandler, EpfSettleWatcher, startRun } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { withDeadline, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { POLL_ATTEMPTS, loopLag, type LoopLagObserver } from "../src/host-starvation.js";

const SPACE = "meshturn";
const EP = "manager";
const MGR_IID = "m".repeat(26);
const HOLDER = { id: "manager", lifecycleUid: "u_meshturn" };
const CALLER: EpCaller = { owner: "local", actor: "wf_meshturn", uid: "a".repeat(26) };

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Grade a rejection as a value rather than a process kill (the bare-call trap). */
const safe = (p: Promise<unknown>): Promise<unknown> =>
  p.catch((e: unknown) => ({ threw: true, name: (e as Error)?.name, code: (e as { code?: string })?.code, kind: (e as { kind?: string })?.kind, message: (e as Error)?.message ?? String(e) }));

// ── broker + planes ────────────────────────────────────────────────────────────────────────────
const PORT = await pickFreePort();
const sd = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}meshturn-`));
const broker = spawnProc("nats-server", ["-js", "-sd", sd, "-p", String(PORT), "-a", "127.0.0.1"], { stdio: "ignore" });
teardownOnSignal(broker, sd);
const done = () => {
  try { broker.kill("SIGKILL"); } catch { /* already gone */ }
  rmSync(sd, { recursive: true, force: true });
};
process.on("exit", done);
let up = false;
for (let i = 0; i < 60 && !up; i += 1) { up = await isReachable(`nats://127.0.0.1:${PORT}`); if (!up) await wait(100); }
if (!up) throw new Error(`nats-server did not come up on ${PORT}`);

const nc = await connect({ servers: `nats://127.0.0.1:${PORT}` });
const js = jetstream(nc);
const jsm = await jetstreamManager(nc);
await createEndpointStreams(jsm, new Kvm(nc), SPACE);
await createSpaceStreams(jsm, SPACE);
const kv = await openRecordsBucket(nc, SPACE);
// The liveness registry the client's own death watch reads. The suite provisions it without a
// TTL, so a row lives until deleted — death is the suite's explicit delete, never decay.
const presenceKv = await new Kvm(nc).create(presenceBucket(SPACE));

// The timer pump: the client's own deadline pause rides the mediated timer plane, and no delivery
// daemon runs here. Drain WIDE before a block that needs its own arm.
await jsm.consumers.add(eptReqStreamName(SPACE), timerWriterConsumerConfig(SPACE, { ackWaitMs: 5_000 }));
const writerC = await js.consumers.get(eptReqStreamName(SPACE), timerWriterDurable(SPACE));
const wctx = await timerWriterContext(nc, SPACE);
const armPending = async (expect = 4): Promise<void> => {
  for await (const m of await writerC.fetch({ max_messages: expect, expires: 1_200 })) {
    await armCheckpointTimer(wctx, { subject: m.subject, headers: m.headers, data: m.data });
    m.ack();
  }
};

const cc = (root: unknown) => compileContract({ root: root as Record<string, unknown> });
const COMPILED = {
  spawn: { input: cc(SPAWN_INPUT_SCHEMA), output: cc(SPAWN_OUTPUT_SCHEMA) },
  turn: { input: cc(TURN_INPUT_SCHEMA), output: cc(TURN_OUTPUT_SCHEMA) },
  despawn: { input: cc(GRACEFUL_INPUT_SCHEMA), output: cc(STOP_OUTPUT_SCHEMA) },
  inspect: { input: cc(INSPECT_INPUT_SCHEMA), output: cc(AGENT_ROW_SCHEMA) },
  cancel: { input: cc(CANCEL_INPUT_SCHEMA), output: cc(TURN_YIELD_OUTPUT_SCHEMA) },
};
for (const field of ["agent", "role", "model", "variant"]) {
  c(`served spawn refuses blank ${field}`, !COMPILED.spawn.input.validate({ name: "worker", [field]: " \t" }));
}
c("served spawn accepts omitted optional fields", COMPILED.spawn.input.validate({ name: "worker" }));
const DOCUMENT = {
  urn: "ai.cotal.test.turnmgr", revision: 1, attributes: [], events: [],
  commands: [
    { name: "spawn", class: "ephemeral" as const, targeted: false, capability: "manager.spawn", inputDigest: COMPILED.spawn.input.closureDigest, outputDigest: COMPILED.spawn.output.closureDigest },
    { name: "turn", class: "ephemeral" as const, targeted: true, modes: ["owner", "any"], capability: "manager.lifecycle", inputDigest: COMPILED.turn.input.closureDigest, outputDigest: COMPILED.turn.output.closureDigest },
    { name: "despawn", class: "ephemeral" as const, targeted: true, modes: ["owner", "any"], capability: "manager.lifecycle", inputDigest: COMPILED.despawn.input.closureDigest, outputDigest: COMPILED.despawn.output.closureDigest },
    { name: "inspect", class: "ephemeral" as const, targeted: false, capability: "manager.read", inputDigest: COMPILED.inspect.input.closureDigest, outputDigest: COMPILED.inspect.output.closureDigest },
    { name: "cancel", class: "ephemeral" as const, targeted: false, capability: "manager.lifecycle", inputDigest: COMPILED.cancel.input.closureDigest, outputDigest: COMPILED.cancel.output.closureDigest },
  ],
};
const ROOT_DIGEST = contractDigest(DOCUMENT);
const MANIFEST = { v: 1 as const, root: ROOT_DIGEST, members: [] as string[] };
const CLOSURE_DIGEST = contractDigest(MANIFEST);

const store = await contractStoreContext(nc, SPACE);
const artifactIndex = new Map<string, unknown>();
{
  const values: unknown[] = [];
  const seen = new Set<string>();
  for (const source of [SPAWN_INPUT_SCHEMA, SPAWN_OUTPUT_SCHEMA, TURN_INPUT_SCHEMA, TURN_OUTPUT_SCHEMA, GRACEFUL_INPUT_SCHEMA, STOP_OUTPUT_SCHEMA, INSPECT_INPUT_SCHEMA, AGENT_ROW_SCHEMA, CANCEL_INPUT_SCHEMA, TURN_YIELD_OUTPUT_SCHEMA]) {
    const rootDigest = contractDigest(source);
    if (seen.has(rootDigest)) continue;
    seen.add(rootDigest);
    values.push(source, { v: 1, root: rootDigest, members: [] });
  }
  values.push(DOCUMENT, MANIFEST);
  for (const v of values) {
    artifactIndex.set(contractDigest(v), v);
    await publishContractArtifact(store, contractArtifactCanonicalBytes(v));
  }
}
const readClusterArtifact = (digest: string): unknown => artifactIndex.get(digest);
const authKv = await new Kvm(nc).open(epAuthBucket(SPACE));
const fence = serveIssuanceGateKv(authKv, SPACE, { endpoint: EP, instanceId: MGR_IID });
await provisionEndpointGateOpen(authKv, { endpoint: EP, instanceId: MGR_IID, principal: "local.mgr" });
const authority = { authorize: (endpoint: string, owner: string) => ({ authorized: endpoint === EP && owner === "local", revision: 0 }) };
const barrier = endpointRegistrationBarrier(authKv, SPACE, { endpoint: EP, instanceId: MGR_IID, opId: MGR_IID });
await registerServiceInstance(kv, {
  space: SPACE,
  spec: { endpoint: EP, owner: "local", clusterDigests: [CLOSURE_DIGEST], protocol: { v: 1 } },
  instanceId: MGR_IID, registrant: { owner: "local" }, authority, barrier, readClusterArtifact,
});
const observed = await fence.observe();
if (observed === null) throw new Error("the suite endpoint's issuance gate vanished after registration");
const EXEC_EPOCH = observed.processEpoch;
const grant = await authorizeServeGrant(kv, {
  space: SPACE, endpoint: EP, instanceId: MGR_IID, epoch: EXEC_EPOCH,
  holder: { owner: "local" }, authority, readProcessEpoch: () => EXEC_EPOCH, readClusterArtifact,
});

// The fake manager's book-keeping — what the cells read.
const goalCtx = await actionContext(nc, SPACE);
const spawnAccepts = new Map<string, Record<string, unknown>>();
const allocations: Array<{ goalId: string; name: string; owner: string; actor: string; uid: string; persona: string }> = [];
const mappings = new Map<string, { lifecycleUid: string; mappingRevision: number }>();
const putPresence = async (name: string, u: string, principal: string, status: Presence["status"] = "idle"): Promise<void> => {
  const row: Presence = { card: { id: principal, name, kind: "agent" }, lifecycleUid: u, status, ts: Date.now() };
  await presenceKv.put(principal, JSON.stringify(row));
};
let seat = 0;
const terminals: Promise<void>[] = [];

const spawnHandler = async (ctx: EpServeContext): Promise<unknown> => {
  const args = (ctx.request.args ?? {}) as Record<string, unknown>;
  const persona = String(args.name);
  const goalId = ctx.request.id;
  const { fingerprint } = submissionFingerprint(ctx.request as unknown, ctx.subject);
  const prior = spawnAccepts.get(goalId);
  if (prior !== undefined) {
    if (prior.fingerprint !== fingerprint) throw new EpEnvelopeError("failed-precondition", `goal "${goalId}" was accepted under a different submission (SPEC 13.6)`);
    return prior;
  }
  const ref = goalRefOf(ctx.subject, goalId);
  const b = await bindGoal(goalCtx, ref, fingerprint);
  if (!b.bound) throw new EpEnvelopeError("failed-precondition", `goal "${goalId}" is already bound (SPEC 13.6)`);
  await createGoal(goalCtx, ref, {
    fingerprint, command: "spawn",
    caller: { id: `${ctx.subject.caller.owner}.${ctx.subject.caller.actor}`, lifecycleUid: ctx.subject.caller.uid },
    acceptedEpoch: EXEC_EPOCH, requestId: goalId, sourceSeq: 0, acceptedAt: Date.now(), readinessDeadlineMs: 30_000,
  });
  seat += 1;
  const name = `${persona}-${seat}`;
  const actor = `seat${seat}`;
  const uid = `s${String(seat).padStart(25, "0")}`;
  allocations.push({ goalId, name, owner: "local", actor, uid, persona });
  mappings.set(`local.${actor}`, { lifecycleUid: uid, mappingRevision: 1 });
  const acceptance = {
    name, owner: "local", actor, uid, goalId, fingerprint, readinessDeadlineMs: 30_000,
    executor: { lifecycleUid: MGR_IID, epoch: EXEC_EPOCH },
  };
  spawnAccepts.set(goalId, acceptance);
  terminals.push((async () => {
    await putPresence(name, uid, `local.${actor}`);
    await commitGoalResult(goalCtx, { ref, now: Date.now(), cause: "complete", state: "succeeded", data: { name, agent: "claude", id: `local.${actor}`, mode: "pty", lifecycleUid: uid }, committer: { instanceId: MGR_IID, epoch: EXEC_EPOCH } });
  })().catch((e) => { console.log("  ! fake spawn terminal failed:", (e as Error).message); }));
  return acceptance;
};

/** One relayed turn's scripted ENDING, in the REAL terminal shapes a relay can commit: a yield is
 *  a `complete succeeded` proving the SEAT's live executor currency (the goal is target-pinned),
 *  and a deadline is a DENY over the goal-bound hold's recorded expired settle — there is no
 *  complete-failed arm at all, because a dead target has no honest early terminal (SPEC 13.6
 *  item 7). An answer the relay never saved is a `readiness` terminal past the deadline. A turn
 *  withdrawn by its caller, which is the run, is a `cancel` nobody told this step about. An empty
 *  queue scripts NO ending (the deadline and death cells need a turn nobody answers). */
type TurnEnding =
  | { state: "succeeded"; status: "done" | "blocked" | "handoff"; to?: string; note?: string; delayMs?: number }
  | { state: "deadline"; delayMs?: number; agentDownAt?: number }
  | { state: "uncertain"; delayMs?: number }
  | { state: "withdrawn"; delayMs?: number };
const turnEndings: TurnEnding[] = [];
const turnAccepts = new Map<string, Record<string, unknown>>();
/** Scripted faults for the NEXT turn invokes, one per invoke, in order. `entry` throws before the
 *  goal plane is touched (the shape a serve boundary refusing a dead target produces); `afterGoal`
 *  throws once the goal record exists, which is the lost-reply shape the client re-submits over. */
const turnFaults: Array<{ where: "entry"; err: Error } | { where: "hang" }> = [];
const turnInvokes: Array<{ goalId: string; payload: string; deadlineMs: number; handoffFrom?: string; target: { owner: string; actor: string; lifecycleUid: string } }> = [];

/** What the Manager keeps of a turn relayed to an agent that then falls asleep, and the row it answers
 *  `inspect` with. Each field left out has the value of a turn whose process really ended. */
interface KeptTurn {
  command?: string;
  accepter?: string;
  hold?: "none" | "other-turn" | "other-holder";
  refused?: true;
  stopped?: AgentStopped;
  /** Runs while the Manager reads the row. */
  during?: () => Promise<void>;
  asked: number;
}
const keptTurns = new Map<string, KeptTurn>();
const holdOf = (ref: ReturnType<typeof goalRefOf>) => ({ endpoint: EP, token: turnHoldToken(goalKey(ref)) });
const keepTurn = async (ref: ReturnType<typeof goalRefOf>, kept: KeptTurn, seat: { name: string; owner: string; actor: string; uid: string }, deadlineMs: number): Promise<void> => {
  await recordGoalIndex(goalCtx, ref, kept.accepter ?? MGR_IID, { ...seat, readinessDeadlineMs: deadlineMs });
  if (kept.hold === "none") return;
  const now = Date.now();
  await mintCheckpoint(kv, js, SPACE, {
    ref: holdOf(ref), instanceId: MGR_IID, epoch: EXEC_EPOCH,
    goal: { caller: ref.caller, goalId: kept.hold === "other-turn" ? "another-turn" : ref.goalId },
    holder: { id: EP, lifecycleUid: kept.hold === "other-holder" ? "x".repeat(26) : MGR_IID },
    deadline: now + deadlineMs, now,
  });
};

const turnHandler = async (ctx: EpServeContext): Promise<unknown> => {
  const args = (ctx.request.args ?? {}) as Record<string, unknown>;
  const goalId = ctx.request.id;
  const t = ctx.request.target as { owner: string; actor: string; lifecycleUid: string };
  turnInvokes.push({
    goalId, payload: String(args.payload), deadlineMs: Number(args.deadlineMs),
    ...(args.handoffFrom !== undefined ? { handoffFrom: String(args.handoffFrom) } : {}),
    target: { owner: t.owner, actor: t.actor, lifecycleUid: t.lifecycleUid },
  });
  const fault = turnFaults.shift();
  if (fault?.where === "entry") throw fault.err;
  const { fingerprint } = submissionFingerprint(ctx.request as unknown, ctx.subject);
  const prior = turnAccepts.get(goalId);
  if (prior !== undefined) {
    if (prior.fingerprint !== fingerprint) throw new EpEnvelopeError("failed-precondition", `goal "${goalId}" was accepted under a different submission (SPEC 13.6)`);
    return prior;
  }
  const alloc = allocations.find((a) => a.owner === t.owner && a.actor === t.actor && a.uid === t.lifecycleUid);
  const name = alloc?.name ?? `${t.owner}.${t.actor}`;
  // The hold instant is the manager's, read at accept BEFORE the goal-plane writes and the reply;
  // a client that read its own clock after the round-trip could not coincide with it.
  const heldAt = Date.now();
  const ref = goalRefOf(ctx.subject, goalId);
  const b = await bindGoal(goalCtx, ref, fingerprint);
  if (!b.bound) throw new EpEnvelopeError("failed-precondition", `goal "${goalId}" is already bound (SPEC 13.6)`);
  const deadlineMs = args.deadlineAt === undefined ? Number(args.deadlineMs) : Number(args.deadlineAt) - heldAt;
  const kept = keptTurns.get(name);
  await createGoal(goalCtx, ref, {
    fingerprint, command: kept?.command ?? "turn",
    caller: { id: `${ctx.subject.caller.owner}.${ctx.subject.caller.actor}`, lifecycleUid: ctx.subject.caller.uid },
    acceptedEpoch: EXEC_EPOCH, requestId: goalId, sourceSeq: 0, acceptedAt: Date.now(), readinessDeadlineMs: deadlineMs,
    target: { owner: t.owner, actor: t.actor, lifecycleUid: t.lifecycleUid, mappingRevision: 1 },
  });
  if (kept !== undefined) await keepTurn(ref, kept, { name, owner: t.owner, actor: t.actor, uid: t.lifecycleUid }, deadlineMs);
  // The lost reply: the goal record is written and the caller is not answered until after its own
  // accept deadline (TURN_ACCEPT_DEADLINE_MS, 30s), which is the one shape that sends the client
  // back for its own acceptance. Bounded rather than forever, because this endpoint serves one
  // request at a time and the re-read has to be served after it.
  if (fault?.where === "hang") await wait(33_000);
  const acceptance = {
    name, owner: t.owner, actor: t.actor, uid: t.lifecycleUid, goalId, fingerprint,
    deadlineAt: heldAt + deadlineMs, executor: { lifecycleUid: MGR_IID, epoch: EXEC_EPOCH },
  };
  turnAccepts.set(goalId, acceptance);
  await wait(10);
  const ending = turnEndings.shift();
  const handoffFrom = args.handoffFrom !== undefined ? String(args.handoffFrom) : undefined;
  const runCaller = { owner: ctx.subject.caller.owner, actor: ctx.subject.caller.actor, uid: ctx.subject.caller.uid };
  if (ending !== undefined) {
    terminals.push((async () => {
      if (ending.delayMs !== undefined) await wait(ending.delayMs);
      if (ending.state === "succeeded") {
        const data = { status: ending.status, ...(ending.to !== undefined ? { to: ending.to } : {}), ...(ending.note !== undefined ? { note: ending.note } : {}), ...(handoffFrom !== undefined ? { handoffFrom } : {}), at: Date.now() };
        await commitGoalResult(goalCtx, {
          ref, now: Date.now(), cause: "complete", state: "succeeded", data,
          committer: { instanceId: MGR_IID, epoch: EXEC_EPOCH },
          executor: { lifecycleUid: t.lifecycleUid, epoch: 0 },
          resolveCurrentEpoch: () => 0,
        });
        return;
      }
      if (ending.state === "withdrawn") {
        await requestGoalCancel(goalCtx, { request: ctx.subject, goalId, mode: "graceful" });
        await commitGoalResult(goalCtx, {
          ref, now: Date.now(), cause: "cancel", data: { cancelledBy: "caller" },
          committer: { instanceId: MGR_IID, epoch: EXEC_EPOCH },
        });
        return;
      }
      if (ending.state === "uncertain") {
        // The relay commits this past the deadline. The commit's clock stands past it here, so the
        // client reads the terminal while its own pause is still armed.
        await commitGoalResult(goalCtx, {
          ref, now: Date.now() + deadlineMs + 1_000, cause: "readiness", data: { reason: "the answer was not saved" },
          committer: { instanceId: MGR_IID, epoch: EXEC_EPOCH },
        });
        return;
      }
      // The deadline, in the real shape: a goal-bound hold, owner-expired once due, then the deny
      // whose predicate core verifies against that recorded settle.
      const holdRef = { endpoint: EP, token: `${goalId.slice(0, 42)}h` };
      const mintedAt = Date.now();
      await mintCheckpoint(kv, js, SPACE, {
        ref: holdRef, instanceId: MGR_IID, epoch: EXEC_EPOCH,
        goal: { caller: runCaller, goalId },
        holder: { id: "fakemgr", lifecycleUid: MGR_IID },
        deadline: mintedAt + 150, now: mintedAt,
      });
      await wait(250);
      await expireCheckpoint(kv, js, jsm, SPACE, { ref: holdRef, now: Date.now() });
      await commitGoalResult(goalCtx, {
        ref, now: Date.now(), cause: "deny", denial: { kind: "hold-expired", token: holdRef.token },
        data: { reason: "turn-deadline", ...(handoffFrom !== undefined ? { handoffFrom } : {}), ...(ending.agentDownAt !== undefined ? { agentDownAt: ending.agentDownAt } : {}) },
        committer: { instanceId: MGR_IID, epoch: EXEC_EPOCH },
      });
    })().catch((e) => { console.log("  ! fake turn terminal failed:", (e as Error).message); }));
  }
  return acceptance;
};

const defs: EpCommandDef[] = [
  { command: "spawn", contract: COMPILED.spawn, handler: spawnHandler },
  { command: "turn", contract: COMPILED.turn, handler: turnHandler },
  { command: "despawn", contract: COMPILED.despawn, handler: (ctx: EpServeContext) => {
    const t = ctx.request.target as { owner: string; actor: string };
    return { name: `${t.owner}.${t.actor}`, stopped: true, graceful: ((ctx.request.args ?? {}) as { graceful?: unknown }).graceful !== false };
  } },
  { command: "inspect", contract: COMPILED.inspect, handler: async (ctx: EpServeContext) => {
    const name = String((ctx.request.args as { name?: unknown }).name);
    const kept = keptTurns.get(name), alloc = allocations.find((a) => a.name === name);
    if (kept === undefined || alloc === undefined) throw new EpEnvelopeError("not-found", `no agent "${name}"`);
    kept.asked += 1;
    if (kept.refused) throw new EpEnvelopeError("permission-denied", `"${name}" is not yours to read`);
    await kept.during?.();
    return {
      name, id: `local.${alloc.actor}`, agent: "claude", space: SPACE, mode: "pty", status: "asleep", uptimeMs: 1, mesh: "asleep",
      lifecycleUid: alloc.uid, ...(kept.stopped !== undefined ? { stopped: kept.stopped } : {}),
    };
  } },
  // As the manager does, it moves a relay this stand-in accepted to `cancelling` and then commits
  // the cancel terminal, and refuses a goal it never accepted.
  { command: "cancel", contract: COMPILED.cancel, handler: async (ctx: EpServeContext) => {
    const raw = (ctx.request.args ?? {}) as { goalId?: unknown; mode?: unknown };
    const goalId = String(raw.goalId);
    if (!turnAccepts.has(goalId)) throw new EpEnvelopeError("failed-precondition", `no turn "${goalId}" of this caller is pending on this manager`);
    await requestGoalCancel(goalCtx, { request: ctx.subject, goalId, mode: (raw.mode ?? "graceful") as "graceful" | "terminate" });
    const { fact } = await commitGoalResult(goalCtx, {
      ref: goalRefOf(ctx.subject, goalId), now: Date.now(), cause: "cancel", data: { cancelledBy: "caller" },
      committer: { instanceId: MGR_IID, epoch: EXEC_EPOCH },
    });
    return { goalId, state: fact.state };
  } },
];
const serve = serveEndpoint(nc, SPACE, grant, defs, { public: true }, {
  resolveTarget: (t) => mappings.get(`${t.owner}.${t.actor}`),
});

const mk = (runId: string): MeshHandler => new MeshHandler(
  nc, kv, js, jsm,
  { space: SPACE, endpoint: EP, runId, caller: CALLER, instanceId: "i".repeat(26), epoch: 1, holder: HOLDER, defaultCheckpointTimeout: "1h" },
  new EpfSettleWatcher(jsm, SPACE, 3_000),
  () => Date.now(),
);
const pollingHandler = (runId: string, notices: string[], lag: LoopLagObserver = loopLag()): MeshHandler => new MeshHandler(
  nc, kv, js, jsm,
  { space: SPACE, endpoint: EP, runId, caller: CALLER, instanceId: "i".repeat(26), epoch: 1, holder: HOLDER, defaultCheckpointTimeout: "1h" },
  new EpfSettleWatcher(jsm, SPACE, 3_000), () => Date.now(), undefined, lag, (note) => notices.push(note),
);
const stepCtx = (requestId: string, opts: { resume?: Record<string, unknown>; key?: Record<string, unknown> } = {}) => {
  const listeners: ((reason: string) => void)[] = [];
  const signal = {
    cancelled: false, reason: undefined as string | undefined,
    onCancel(fn: (reason: string) => void) { listeners.push(fn); },
  };
  const bound: Record<string, unknown> = {};
  const ctx = {
    key: opts.key ?? { scope: [], kind: "turn", name: "", occurrence: 0 },
    requestId, attempt: 0, signal,
    ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
    bind: async (facts: Record<string, unknown>) => { Object.assign(bound, facts); },
  };
  return {
    ctx: ctx as never,
    bound,
    cancel(reason: string) { signal.cancelled = true; signal.reason = reason; for (const fn of listeners) fn(reason); },
  };
};
const token = (tag: string) => (tag.repeat(43)).slice(0, 43);
const lease = (() => { let n = 0; return () => ({ holder: "m1", epoch: 1, fencingToken: (n += 1), takeoverId: newTakeoverId() }); })();
const driven = (args: Parameters<typeof startRun>[2]) =>
  startRun(js, jsm, args).catch((e: unknown) => ({ status: "threw" as const, error: `${(e as Error)?.name}: ${(e as Error)?.message?.slice(0, 140)}` }));
const journalEntries = async (runId: string, kind: string): Promise<JournalEntry[]> => {
  const back = await replayRunJournal(js, jsm, SPACE, runId, newTakeoverId());
  return back.records
    .map((r) => r.record)
    .filter((r) => r.kind === "step")
    .map((r) => (r as { entry: unknown }).entry as JournalEntry)
    .filter((e) => e.kind === kind);
};
/** Spawn one seat through the handler under test, so the roster registration is the real path. */
const spawnSeat = async (handler: MeshHandler, tag: string, persona = "builder"): Promise<{ agent: string; persona: string } | undefined> => {
  const got = await withDeadline(safe(handler.spawn({ persona }, stepCtx(token(tag)).ctx)), 20_000, `the ${persona} spawn`);
  if (got !== undefined && typeof (got as { agent?: unknown }).agent === "string") return got as { agent: string; persona: string };
  console.log("  ! spawn did not yield a handle:", JSON.stringify(got));
  return undefined;
};
const isTurnResult = (v: unknown): v is { status: string; to?: { agent: string }; note?: string; at: number } =>
  v !== null && typeof v === "object" && typeof (v as { status?: unknown }).status === "string" && typeof (v as { at?: unknown }).at === "number";

// Focused placement proof excludes unrelated cancellation and deadline fixtures.
const placedHostOnly = process.argv.includes("--placed-host");
if (!placedHostOnly) {
// ── 1) a driven program turns end to end: the done yield ─────────────────────────────────────
{
  console.log("• 1 — a driven program turns its agent end to end");
  turnEndings.push({ state: "succeeded", status: "done", delayMs: 400 });
  const out = await withDeadline(driven({
    space: SPACE, endpoint: EP, kv, runId: "tn-1", lease: lease(),
    source: `const b = await spawn("builder");\nconst r = await turn(b, { name: "build", deadline: "5m" });\nlog("turned", r.status);`,
    handler: mk("tn-1"),
  }), 30_000, "the turning run");
  c("the run completes through the real relay accept and the real terminal", out?.status === "completed", JSON.stringify(out));
  const entries = await journalEntries("tn-1", "turn");
  const pending = entries.filter((e) => e.state === "pending").at(-1);
  const settled = entries.find((e) => e.state === "settled");
  const inv = turnInvokes[0];
  c("the turn goal was bound under the step's own request id: the envelope id IS the goalId",
    inv !== undefined && pending?.requestId === inv.goalId, { requestId: pending?.requestId, goalId: inv?.goalId });
  c("the acceptance floor and deadline are bound as the entry's external state before the wait",
    pending?.external?.goalId === pending?.requestId
      && typeof pending?.external?.deadlineAt === "number"
      && typeof pending?.external?.name === "string"
      && typeof pending?.external?.owner === "string"
      && typeof pending?.external?.actor === "string"
      && Array.isArray(pending?.external?.noticeIds),
    JSON.stringify(pending?.external));
  c("the bound deadline is the acceptance's own instant (the manager's hold), not a second clock read before the round-trip",
    inv !== undefined && pending?.external?.deadlineAt === (turnAccepts.get(inv.goalId) as { deadlineAt?: unknown } | undefined)?.deadlineAt,
    { bound: pending?.external?.deadlineAt, served: (turnAccepts.get(inv?.goalId ?? "") as { deadlineAt?: unknown } | undefined)?.deadlineAt });
  c("the settled entry records the yield: status done, at stamped",
    settled?.status === "ok" && isTurnResult(settled.result) && settled.result.status === "done",
    JSON.stringify(settled?.result));
  const payload = inv === undefined ? undefined : JSON.parse(inv.payload) as { run?: unknown; step?: unknown; context?: unknown; noticeIds?: unknown };
  c("the submission's payload carries the run, the step, the rendered context and the notice ids",
    payload?.run === "tn-1" && typeof payload.step === "string" && String(payload.step).includes("turn:build")
      && typeof payload.context === "string" && String(payload.context).includes("<run-context")
      && Array.isArray(payload.noticeIds),
    JSON.stringify(payload));
  c("the target pins the spawned seat's own incarnation",
    inv !== undefined && allocations[0] !== undefined && inv.target.lifecycleUid === allocations[0].uid, JSON.stringify(inv?.target));
  const settle = inv === undefined ? undefined : await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: inv.goalId });
  c("the done yield claims the client's own armed deadline: the pause is settled", settle !== undefined, settle?.settle);
}

// ── 2) notices ride the payload and are consumed by the goal that carried them ────────────────
{
  console.log("• 2 — the seat's unconsumed notices ride the payload and are consumed by the turn");
  const handler = mk("tn-2");
  const a = await spawnSeat(handler, "b");
  if (a === undefined) { fail += 1; console.log("  ✗ FAIL: no seat to turn"); }
  else {
    await writeRunNotice(kv, EP, "n1".padEnd(20, "x"), {
      v: 1, run: "tn-2", addressee: a.agent, step: "/notify#0",
      fact: { decision: "release", outcome: "approved", detail: { tag: "v1" } }, at: Date.now(),
    });
    const T = token("c");
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 300 });
    const before = turnInvokes.length;
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(T).ctx)), 20_000, "the noticed turn");
    c("the turn resolves done", isTurnResult(got) && got.status === "done", JSON.stringify(got));
    const inv = turnInvokes[before];
    const payload = inv === undefined ? undefined : JSON.parse(inv.payload) as { context?: string; noticeIds?: string[] };
    c("the rendered context carries the notice's decision and outcome",
      payload?.context !== undefined && payload.context.includes("release") && payload.context.includes("approved"),
      payload?.context);
    const nid = payload?.noticeIds?.[0];
    const read = nid === undefined ? undefined : await readRunNotice(kv, EP, "tn-2", a.agent, nid);
    c("the notice is consumed BY this goal after the yield",
      read?.consumed !== undefined && read.consumed.by === T, JSON.stringify(read?.consumed));
  }
}

// ── 3) an idempotent resubmission is served, never re-relayed ─────────────────────────────────
{
  console.log("• 3 — the same pinned id resubmitted is served the recorded acceptance");
  const handler = mk("tn-3");
  const a = await spawnSeat(handler, "d");
  if (a !== undefined) {
    const T = token("e");
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
    const acceptsBefore = turnAccepts.size;
    const first = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(T).ctx)), 20_000, "the first submission");
    const again = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(T).ctx)), 20_000, "the resubmission");
    c("both submissions return the identical yield",
      isTurnResult(first) && isTurnResult(again) && first.status === "done" && again.status === "done" && first.at === again.at,
      { first: JSON.stringify(first), again: JSON.stringify(again) });
    c("the far side accepted once for two submissions",
      turnInvokes.filter((i) => i.goalId === T).length === 2 && turnAccepts.size === acceptsBefore + 1,
      { invokes: turnInvokes.filter((i) => i.goalId === T).length });
  }
}

// ── 4) a resume with the bound external state re-attaches without re-invoking ─────────────────
{
  console.log("• 4 — a resume with the bound state re-attaches to the pending relay");
  const handler = mk("tn-4");
  const a = await spawnSeat(handler, "f");
  if (a !== undefined) {
    const T = token("g");
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 2_500 });
    const first = stepCtx(T);
    const firstP = safe(handler.turn({ agent: a, deadline: "5m" }, first.ctx));
    for (let i = 0; i < 100 && first.bound.goalId === undefined; i += 1) await wait(50);
    c("the external state is bound before the terminal wait", first.bound.goalId === T, JSON.stringify(first.bound));
    const invokesBefore = turnInvokes.length;
    const resumed = await withDeadline(safe(mk("tn-4").turn({ agent: a, deadline: "5m" }, stepCtx(T, { resume: { ...first.bound } }).ctx)), 20_000, "the resumed attempt");
    const original = await withDeadline(firstP, 20_000, "the original attempt");
    c("both attempts read the one recorded yield",
      isTurnResult(resumed) && isTurnResult(original) && resumed.status === "done" && original.status === "done",
      { resumed: JSON.stringify(resumed), original: JSON.stringify(original) });
    c("the resume sent NOTHING to the endpoint: the recorded acceptance is the submission",
      turnInvokes.length === invokesBefore, { extra: turnInvokes.length - invokesBefore });
  }
}

// ── 5) the client's own deadline authority: L4003 with nobody answering ───────────────────────
{
  console.log("• 5 — the deadline elapses with no yield: the client's own pause is the L4003 authority");
  const handler = mk("tn-5");
  const a = await spawnSeat(handler, "h");
  if (a !== undefined) {
    const T = token("i");
    // No scripted ending: the relay accepts and nobody ever yields.
    const p = safe(handler.turn({ agent: a, deadline: "3s" }, stepCtx(T).ctx));
    await wait(800);
    await armPending(24);
    const got = await withDeadline(p, 20_000, "the abandoned turn");
    c("the turn throws the effect's own L4003",
      (got as { code?: string })?.code === "L4003" && (got as { kind?: string })?.kind === "turn-deadline", JSON.stringify(got));
  }
}

// ── 6) the manager's deadline verdict maps to the same L4003 ──────────────────────────────────
{
  console.log("• 6 — a manager-committed turn-deadline failure is the same L4003");
  const handler = mk("tn-6");
  const a = await spawnSeat(handler, "j");
  if (a !== undefined) {
    const T = token("k");
    turnEndings.push({ state: "deadline", delayMs: 300 });
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(T).ctx)), 20_000, "the manager-expired turn");
    c("the deny's turn-deadline reason maps to L4003",
      (got as { code?: string })?.code === "L4003", JSON.stringify(got));
    const settle = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: T });
    c("the terminal claims the client's armed pause on the way out", settle !== undefined, settle?.settle);
  }
  // The relay marks a seat that died while the turn was outstanding on the deny it rides to
  // (`agentDownAt`): read here, before the client's own presence poll could notice, that death is
  // the agent-down failure, never a deadline the program could have set longer.
  const a2 = await spawnSeat(handler, "j2");
  if (a2 !== undefined) {
    const T2 = token("k2");
    turnEndings.push({ state: "deadline", delayMs: 300, agentDownAt: Date.now() });
    const got2 = await withDeadline(safe(handler.turn({ agent: a2, deadline: "5m" }, stepCtx(T2).ctx)), 20_000, "the deadline deny of a dead seat");
    c("a deny marked agentDownAt is the agent-down L4002, never the deadline",
      (got2 as { code?: string })?.code === "L4002" && (got2 as { kind?: string })?.kind === "turn"
        && String((got2 as { message?: string })?.message).includes("carries its death"),
      JSON.stringify(got2));
  }
  // An answer the relay never managed to save ends the goal `uncertain`, past the deadline.
  const a3 = await spawnSeat(handler, "j3");
  if (a3 !== undefined) {
    const T3 = token("k3");
    turnEndings.push({ state: "uncertain", delayMs: 300 });
    const got3 = await withDeadline(safe(handler.turn({ agent: a3, deadline: "5m" }, stepCtx(T3).ctx)), 20_000, "the turn whose answer was not saved");
    c("a turn that ended uncertain is the catchable L4003, and it says why",
      (got3 as { code?: string })?.code === "L4003" && (got3 as { kind?: string })?.kind === "turn-deadline"
        && String((got3 as { message?: string })?.message).includes("the answer was not saved"),
      JSON.stringify(got3));
  }
}

// (There is deliberately NO manager agent-down terminal block: a dead target has no honest early
// goal ending — the deadline deny converges the plane, and the client's own presence watch, block
// 8, is the run's L4002 authority.)

{
  console.log("• 7 — a runtime pause preserves the lifecycle and the held turn retains its deadline");
  const handler = mk("tn-7");
  const a = await spawnSeat(handler, "pauseSpawn");
  if (a !== undefined) {
    const alloc = allocations.find((x) => `${x.name}#${x.uid}` === a.agent);
    if (!alloc) throw new Error("the turn fixture never allocated its seat");
    const held = token("heldPauseTurn");
    const step = stepCtx(held);
    const p = safe(handler.turn({ agent: a, deadline: "40s" }, step.ctx));
    for (let i = 0; i < 30 && step.bound.goalId !== held; i += 1) await wait(100);
    if (step.bound.goalId !== held) throw new Error("the turn was not held before the seat paused");
    await putPresence(alloc.name, alloc.uid, `local.${alloc.actor}`, "asleep");
    const opened = Date.now();
    const lapse = { lapsedSince: opened - 35_000, lastReadAt: opened - 500 };
    const deathWatch = handler as unknown as {
      presenceDeath(name: string, uid: string, watch: { lapsedSince?: number; lastReadAt: number }, decided: () => Promise<boolean>): Promise<unknown>;
    };
    const reason = await deathWatch.presenceDeath(alloc.name, alloc.uid, lapse, async () => false);
    c("an asleep heartbeat clears the pending lapse shared by down-waits and turns", reason === undefined && lapse.lapsedSince === undefined);
    // This fixture's presence bucket has no TTL, so the sleeping row survives the lapse window.
    await armPending(24);
    const got = await withDeadline(p, 50_000, "the paused seat's held turn");
    c("the held turn waits for its deadline rather than classifying the sleeping incarnation as dead",
      (got as { code?: string })?.code === "L4003" && (got as { kind?: string })?.kind === "turn-deadline", JSON.stringify(got));

    await putPresence(alloc.name, alloc.uid, `local.${alloc.actor}`, "asleep");
    const fresh = token("pauserefusal");
    const result = await withDeadline(safe(handler.turn({ agent: a, deadline: "1m" }, stepCtx(fresh).ctx)), 3_000, "the fresh turn to a sleeper");
    const detail = result as { code?: string; kind?: string; message?: string };
    c("a fresh turn to a sleeper fails before its deadline with L4030 and a wake remedy",
      detail?.code === "L4030" && detail.kind === "turn" && detail.message === `${alloc.name} is asleep. Ask the Manager that holds it to wake it.`, detail?.message);
    const goal = await readGoalStatus(goalCtx, { endpoint: EP, caller: CALLER, goalId: fresh });
    c("the refused fresh turn did not submit a goal", goal === undefined && !turnInvokes.some(({ goalId }) => goalId === fresh), goal);
  }
}

// ── 7b) the process ended for good under an agent that is kept asleep ───────────────────────────
{
  console.log("• 7b — a kept agent's turn ends when its Manager proves that the turn lost its process");
  const handler = mk("tn-7b");
  const turnOf = async (tag: string, kept: Omit<KeptTurn, "asked">, opts: { deadline?: string; asleep?: (ref: { endpoint: string; caller: EpCaller; goalId: string }, step: ReturnType<typeof stepCtx>, row: KeptTurn, uid: string) => Promise<void> | void } = {}) => {
    const a = await spawnSeat(handler, tag);
    const alloc = allocations.find((x) => `${x.name}#${x.uid}` === a?.agent);
    if (a === undefined || alloc === undefined) throw new Error(`the kept turn ${tag} never got its seat`);
    const row: KeptTurn = { ...kept, asked: 0 };
    keptTurns.set(alloc.name, row);
    const goalId = token(`${tag}Kept`), step = stepCtx(goalId);
    const got = safe(handler.turn({ agent: a, deadline: opts.deadline ?? "14s" }, step.ctx));
    for (let i = 0; i < 100 && step.bound.goalId !== goalId; i += 1) await wait(100);
    if (step.bound.goalId !== goalId) throw new Error(`the kept turn ${tag} was never accepted`);
    await opts.asleep?.({ endpoint: EP, caller: CALLER, goalId }, step, row, alloc.uid);
    await putPresence(alloc.name, alloc.uid, `local.${alloc.actor}`, "asleep");
    return { row, got: withDeadline(got, 40_000, `the kept turn ${tag}`) as Promise<{ code?: string; name?: string; message?: string; status?: string } | undefined> };
  };
  const ends = (reason: AgentStopped["reason"], more: Omit<KeptTurn, "asked" | "stopped"> = {}): Omit<KeptTurn, "asked"> => ({ ...more, stopped: { at: Date.now() + 60_000, reason } });
  const claim = (ref: Parameters<typeof holdOf>[0]) => resumeCheckpoint(kv, js, jsm, SPACE, { ref: holdOf(ref), presenter: { id: EP, lifecycleUid: MGR_IID }, now: Date.now() });
  const [killed, requested, ordinary, earlier, elsewhere, refused, otherCommand, claimed, otherTurn, otherHolder, unheld, answered, cancelled] = await Promise.all([
    turnOf("7ba", ends("killed"), { deadline: "5m" }),
    turnOf("7bb", ends("requested"), { deadline: "5m" }),
    turnOf("7bc", {}),
    turnOf("7bd", { stopped: { at: Date.now() - 60_000, reason: "killed" } }),
    turnOf("7be", ends("killed", { accepter: "x".repeat(26) })),
    turnOf("7bf", ends("killed", { refused: true })),
    turnOf("7bg", ends("killed", { command: "spawn" })),
    turnOf("7bh", ends("killed"), { asleep: async (ref) => { await claim(ref); } }),
    turnOf("7bi", ends("killed", { hold: "other-turn" })),
    turnOf("7bj", ends("killed", { hold: "other-holder" })),
    turnOf("7bk", ends("killed", { hold: "none" })),
    // Saved without a claim, which no Manager does, so the last read of the result decides here.
    turnOf("7bl", ends("killed"), { asleep: (ref, _step, row, uid) => { row.during = async () => {
      await commitGoalResult(goalCtx, {
        ref, now: Date.now(), cause: "complete", state: "succeeded", data: { status: "done", at: Date.now() },
        committer: { instanceId: MGR_IID, epoch: EXEC_EPOCH }, executor: { lifecycleUid: uid, epoch: 0 }, resolveCurrentEpoch: () => 0,
      });
    }; } }),
    turnOf("7bm", ends("killed"), { asleep: (_ref, step, row) => { row.during = async () => { step.cancel("the scope ended"); }; } }),
  ]);
  await armPending(64);
  const down = async (turn: typeof killed, reason: string): Promise<boolean> => {
    const got = await turn.got;
    return got?.code === "L4002" && String(got.message).includes("its process ended at ") && String(got.message).includes(`: ${reason})`);
  };
  c("7b a killed process ends the kept agent's turn as L4002, long before its deadline", await down(killed, "killed"), JSON.stringify(await killed.got));
  c("7b so does a process that was put to sleep at once", await down(requested, "requested"), JSON.stringify(await requested.got));
  for (const [what, turn] of Object.entries({
    "an ordinary sleeper": ordinary, "an end before the turn was accepted": earlier, "a turn that another Manager accepted": elsewhere,
    "a refused inspect": refused, "a goal of another command": otherCommand, "a hold that an answer has claimed": claimed,
    "a hold of another turn": otherTurn, "a hold of another holder": otherHolder, "a turn without a hold": unheld,
  })) {
    const got = await turn.got;
    c(`7b ${what} leaves the turn its deadline`, got?.code === "L4003", JSON.stringify(got));
  }
  c("7b an answer saved during those reads wins", (await answered.got)?.status === "done", JSON.stringify(await answered.got));
  c("7b a cancellation during those reads wins", (await cancelled.got)?.name === "Cancelled", JSON.stringify(await cancelled.got));
  c("7b the Manager was asked about every turn it accepted", [killed, requested, ordinary, earlier, refused, claimed, otherTurn, otherHolder, unheld, answered, cancelled].every(({ row }) => row.asked > 0));
}

// ── 8) the client's own death watch: presence gone, nobody commits, L4002 ─────────────────────
{
  console.log("• 8 — the seat's presence row vanishes with no terminal: the client's own watch is the L4002 authority");
  const handler = mk("tn-8");
  const a = await spawnSeat(handler, "n");
  if (a !== undefined) {
    const alloc = allocations.find((x) => `${x.name}#${x.uid}` === a.agent);
    const T = token("o");
    // No scripted ending, and the seat dies mid-wait: the manager (which would reap) says nothing.
    const p = safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(T).ctx));
    await wait(1_200);
    if (alloc !== undefined) await presenceKv.delete(`local.${alloc.actor}`);
    // A lapsed row is the death only once it has stayed absent for the 30s confirmation window.
    const got = await withDeadline(p, 60_000, "the orphaned turn");
    c("the client observes the death itself and throws L4002, naming the reason",
      (got as { code?: string })?.code === "L4002" && String((got as { message?: string })?.message).includes("lapsed"),
      JSON.stringify(got));
    const settle = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: T });
    c("the death claims the armed pause", settle !== undefined, settle?.settle);
  }
}

// ── 8b) the same watch: a live successor under the name is superseded, not lapsed ───────────────
{
  console.log("• 8b — a successor under the name is superseded before the lapse window");
  const handler = mk("tn-8b");
  const a = await spawnSeat(handler, "n8b");
  if (a !== undefined) {
    const alloc = allocations.find((x) => `${x.name}#${x.uid}` === a.agent);
    const T = token("o8b");
    const p = safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(T).ctx));
    await wait(1_200);
    if (alloc !== undefined) {
      await presenceKv.delete(`local.${alloc.actor}`);
      const successor: Presence = {
        card: { id: `local.${alloc.actor}`, name: alloc.name, kind: "agent" },
        lifecycleUid: `z${"0".repeat(25)}`,
        status: "idle",
        ts: Date.now(),
      };
      await presenceKv.put(successor.card.id, JSON.stringify(successor));
    }
    const got = await withDeadline(p, 15_000, "the superseded turn");
    c("a live successor reads as superseded through the turn's own watch",
      (got as { code?: string })?.code === "L4002" && String((got as { message?: string })?.message).includes("superseded")
        && !String((got as { message?: string })?.message).includes("lapsed"),
      JSON.stringify(got));
    const settle = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: T });
    c("the superseded death claims the armed pause", settle !== undefined, settle?.settle);
  }
}

// ── 9) handoff honored: the roster resolves `to`, the link and the owner move ─────────────────
{
  console.log("• 9 — a handoff yield resolves to the roster handle; the next turn links the chain");
  const handler = mk("tn-9");
  const a = await spawnSeat(handler, "p");
  const b = await spawnSeat(handler, "q", "reviewer");
  await createRunSpec(kv, EP, "tn-9", { pins: { seed: "s", startedAt: 1, yieldEvery: 1, stepBudget: 100, effectCeiling: 100, languageVersion: "1" }, createdAt: Date.now() });
  await writeRunStatus(kv, EP, "tn-9", { observedSpecRevision: 1, state: "running", holder: "m1", epoch: 1, fencingToken: 1, journalHigh: 0, at: Date.now() });
  if (a !== undefined && b !== undefined) {
    const bName = b.agent.split("#")[0]!;
    const T1 = token("r");
    turnEndings.push({ state: "succeeded", status: "handoff", to: bName, note: "your tree now", delayMs: 300 });
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(T1).ctx)), 20_000, "the handing-off turn");
    c("the yield resolves `to` against the run roster, as the full handle",
      isTurnResult(got) && got.status === "handoff" && got.to?.agent === b.agent && got.note === "your tree now",
      JSON.stringify(got));
    const T2 = token("s");
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 300 });
    const honored = await withDeadline(safe(handler.turn({ agent: b, deadline: "5m" }, stepCtx(T2).ctx)), 20_000, "the honoring turn");
    c("the honoring turn completes", isTurnResult(honored) && honored.status === "done", JSON.stringify(honored));
    const inv = turnInvokes.find((i) => i.goalId === T2);
    c("the honoring submission carries the goal-chain link: handoffFrom is the previous turn's goalId",
      inv?.handoffFrom === T1, JSON.stringify(inv));
    const settled = await readGoalResultData(T2);
    c("the manager mirrors the link into the terminal's own data",
      settled?.handoffFrom === T1, JSON.stringify(settled));
  }
}

// ── 10) a handoff outside the roster is L4005 ─────────────────────────────────────────────────
{
  console.log("• 10 — a handoff to an agent outside the run's roster is L4005");
  const handler = mk("tn-10");
  const a = await spawnSeat(handler, "t");
  if (a !== undefined) {
    turnEndings.push({ state: "succeeded", status: "handoff", to: "stranger", delayMs: 200 });
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(token("u")).ctx)), 20_000, "the stray handoff");
    c("the yield is refused as the effect's own L4005",
      (got as { code?: string })?.code === "L4005" && (got as { kind?: string })?.kind === "turn-handoff", JSON.stringify(got));
  }
}

// ── 11) a handoff across worktrees is L4004 ───────────────────────────────────────────────────
{
  console.log("• 11 — a handoff to an agent in a different worktree is L4004");
  const handler = mk("tn-11");
  // The worktree'd colleague enters through ADOPTION (spawn({worktree}) is still seam-refused):
  // a settled spawn entry whose recorded handle carries the worktree, exactly what a resumed run
  // replays. This also exercises the roster seeding an adopted run depends on.
  await handler.adopted([{
    v: 1, seq: 1, run: "tn-11", scope: "", kind: "spawn", name: "wt", occurrence: 0,
    inputHash: "sha256:0", requestId: token("v"), state: "settled", status: "ok",
    result: { agent: `treed-1#${"t".repeat(26)}`, persona: "builder", worktree: "wt-1" },
    external: { goalId: token("v"), name: "treed-1", owner: "local", actor: "treedseat", uid: "t".repeat(26) },
  } as unknown as JournalEntry]);
  const a = await spawnSeat(handler, "w");
  if (a !== undefined) {
    turnEndings.push({ state: "succeeded", status: "handoff", to: "treed-1", delayMs: 200 });
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(token("x")).ctx)), 20_000, "the cross-tree handoff");
    c("the yield is refused as the effect's own L4004",
      (got as { code?: string })?.code === "L4004" && String((got as { message?: string })?.message).includes("worktree"),
      JSON.stringify(got));
  }
}

// ── 12) the memo is spent at every begin; ambiguity records nothing ───────────────────────────
{
  console.log("• 12 — honoring is immediate-only and two same-name pending handoffs record nothing");
  const handler = mk("tn-12");
  const a = await spawnSeat(handler, "y");
  const b = await spawnSeat(handler, "z", "reviewer");
  const d = await spawnSeat(handler, "A", "tester");
  if (a !== undefined && b !== undefined && d !== undefined) {
    const bName = b.agent.split("#")[0]!;
    // Not-honored-immediately: a handoff to b, then a turn on d (not b) spends the memo.
    turnEndings.push({ state: "succeeded", status: "handoff", to: bName, delayMs: 200 });
    c("the ignored handoff ended within its deadline",
      await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(token("B")).ctx)).then(() => true), 20_000, "the ignored handoff") === true);
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
    c("the intervening turn ended within its deadline",
      await withDeadline(safe(handler.turn({ agent: d, deadline: "5m" }, stepCtx(token("C")).ctx)).then(() => true), 20_000, "the intervening turn") === true);
    const T3 = token("D");
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
    c("the late turn on b ended within its deadline",
      await withDeadline(safe(handler.turn({ agent: b, deadline: "5m" }, stepCtx(T3).ctx)).then(() => true), 20_000, "the late turn on b") === true);
    c("a handoff not honored by the NEXT turn in the scope links nothing",
      turnInvokes.find((i) => i.goalId === T3)?.handoffFrom === undefined,
      JSON.stringify(turnInvokes.find((i) => i.goalId === T3)));
    // Ambiguity: two concurrent turns in ONE scope both yield handoff to b with no begin between
    // the yields — the memo goes ambiguous and the next turn on b links nothing.
    const TA = token("E"); const TB = token("F");
    turnEndings.push({ state: "succeeded", status: "handoff", to: bName, delayMs: 700 });
    turnEndings.push({ state: "succeeded", status: "handoff", to: bName, delayMs: 900 });
    const pa = safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(TA).ctx));
    await wait(150);
    const pb = safe(handler.turn({ agent: d, deadline: "5m" }, stepCtx(TB).ctx));
    c("the concurrent handoffs ended within its deadline",
      await withDeadline(Promise.all([pa, pb]).then(() => true), 20_000, "the concurrent handoffs") === true);
    const T4 = token("G");
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
    c("the post-ambiguity turn ended within its deadline",
      await withDeadline(safe(handler.turn({ agent: b, deadline: "5m" }, stepCtx(T4).ctx)).then(() => true), 20_000, "the post-ambiguity turn") === true);
    c("two pending handoffs naming one agent record no linkage at all",
      turnInvokes.find((i) => i.goalId === T4)?.handoffFrom === undefined,
      JSON.stringify(turnInvokes.find((i) => i.goalId === T4)));
  }
}

// ── 13) a turn on an agent this run never spawned refuses loudly ──────────────────────────────
{
  console.log("• 13 — a turn outside the run's roster refuses loudly, before any wire work");
  const handler = mk("tn-13");
  const invokesBefore = turnInvokes.length;
  const got = await withDeadline(safe(handler.turn({ agent: { agent: `ghost#${"g".repeat(26)}`, persona: "dev" }, deadline: "5m" }, stepCtx(token("H")).ctx)), 10_000, "the roster refusal");
  c("the refusal names the roster and reaches no endpoint",
    (got as { threw?: boolean })?.threw === true && String((got as { message?: string })?.message).includes("roster") && turnInvokes.length === invokesBefore,
    JSON.stringify(got));
}

// ── 14) cancellation claims the armed pause ───────────────────────────────────────────────────
{
  console.log("• 14 — a cancelled turn unwinds as Cancelled and claims its pause");
  const handler = mk("tn-14");
  const a = await spawnSeat(handler, "I");
  if (a !== undefined) {
    const T = token("J");
    const step = stepCtx(T);
    const p = safe(handler.turn({ agent: a, deadline: "5m" }, step.ctx));
    await wait(1_000);
    step.cancel("a race decided against this branch");
    const got = await withDeadline(p, 20_000, "the cancelled turn");
    c("the turn unwinds as Cancelled", (got as { name?: string })?.name === "Cancelled", JSON.stringify(got));
    const settle = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: T });
    c("the cancellation claims the armed pause", settle !== undefined, settle?.settle);
  }
}

// ── 14b) a withdrawn turn fails the step of a branch nobody cancelled ─────────────────────────
// An earlier attempt of the run gave the turn up and ended before its journal said so. The other
// arm waits for a person, so a race whose turn arm only unwinds never ends.
{
  console.log("• 14b: a turn that an earlier attempt withdrew fails its step, and the race goes on");
  turnEndings.push({ state: "withdrawn", delayMs: 2_000 });
  const out = await withDeadline(driven({
    space: SPACE, endpoint: EP, kv, runId: "tn-14b", lease: lease(),
    source: `const b = await spawn("builder");
const work = async () => {
  try { return (await turn(b, { name: "review", deadline: "5m" })).status; }
  catch (e) { return e.code + ": " + e.message; }
};
const done = await race({ work, stop: () => checkpoint("stop", "stop?", { timeout: "24h", onExpiry: "proceed" }) }, { name: "work-or-stop" });
log("raced", done.index, done.value);`,
    handler: mk("tn-14b"),
  }), 25_000, "the race over the withdrawn turn");
  const step = (await journalEntries("tn-14b", "turn")).find((e) => e.state === "settled");
  const raced = (await journalEntries("tn-14b", "race")).find((e) => e.state === "settled");
  c("the run completes instead of waiting for the other arm", out?.status === "completed", { out, step, raced });
  c("the step is recorded as failed, and its message names the withdrawal",
    step?.status === "failed" && step.error?.code === "L4000" && step.error.message.includes("was withdrawn before a yield"), step);
  c("the arm's own catch decided the race", raced?.status === "ok" && JSON.stringify(raced.result).includes("was withdrawn before a yield"), raced);
}

// ── 15) adoption seeds the memos: a rebuilt handler honors a recorded handoff ─────────────────
{
  console.log("• 15 — an adopted run rebuilds its roster and handoff memos from the journal alone");
  const fresh = mk("tn-15");
  const aUid = "K".toLowerCase().repeat(26);
  const bUid = "L".toLowerCase().repeat(26);
  seat += 1; const aActor = `seat${seat}`;
  seat += 1; const bActor = `seat${seat}`;
  mappings.set(`local.${aActor}`, { lifecycleUid: aUid, mappingRevision: 1 });
  mappings.set(`local.${bActor}`, { lifecycleUid: bUid, mappingRevision: 1 });
  allocations.push({ goalId: token("M"), name: "adopt-a", owner: "local", actor: aActor, uid: aUid, persona: "builder" });
  allocations.push({ goalId: token("N"), name: "adopt-b", owner: "local", actor: bActor, uid: bUid, persona: "reviewer" });
  await putPresence("adopt-a", aUid, `local.${aActor}`);
  await putPresence("adopt-b", bUid, `local.${bActor}`);
  await fresh.adopted([
    {
      v: 1, seq: 1, run: "tn-15", scope: "", kind: "spawn", name: "a", occurrence: 0,
      inputHash: "sha256:0", requestId: token("M"), state: "settled", status: "ok",
      result: { agent: `adopt-a#${aUid}`, persona: "builder" },
      external: { goalId: token("M"), name: "adopt-a", owner: "local", actor: aActor, uid: aUid },
    },
    {
      v: 1, seq: 2, run: "tn-15", scope: "", kind: "spawn", name: "b", occurrence: 0,
      inputHash: "sha256:0", requestId: token("N"), state: "settled", status: "ok",
      result: { agent: `adopt-b#${bUid}`, persona: "reviewer" },
      external: { goalId: token("N"), name: "adopt-b", owner: "local", actor: bActor, uid: bUid },
    },
    {
      v: 1, seq: 3, run: "tn-15", scope: "", kind: "turn", name: "hand", occurrence: 0,
      inputHash: "sha256:0", requestId: token("O"), state: "settled", status: "ok",
      result: { status: "handoff", to: { agent: `adopt-b#${bUid}`, persona: "reviewer" }, at: 1 },
      external: { goalId: token("O"), name: "adopt-a", owner: "local", actor: aActor, uid: aUid, deadlineAt: 1, noticeIds: [] },
    },
  ] as unknown as JournalEntry[]);
  const T = token("P");
  turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
  const got = await withDeadline(safe(fresh.turn({ agent: { agent: `adopt-b#${bUid}`, persona: "reviewer" }, deadline: "5m" }, stepCtx(T).ctx)), 20_000, "the adopted honoring turn");
  c("the adopted handler turns the recorded roster's agent", isTurnResult(got) && got.status === "done", JSON.stringify(got));
  c("the adopted memo links the recorded handoff into the honoring submission",
    turnInvokes.find((i) => i.goalId === T)?.handoffFrom === token("O"),
    JSON.stringify(turnInvokes.find((i) => i.goalId === T)));
}

// ── 16) permits.turns: the budget is spent at the turn that would exceed it ───────────────────
{
  console.log("• 16 — a turns permit: the turn past the budget is L4001, before any wire work, and an adopted run counts recorded turns");
  const handler = mk("tn-16");
  const b = await withDeadline(safe(handler.spawn({ persona: "builder", permits: { turns: 1 } }, stepCtx(token("Q")).ctx)), 20_000, "the permitted spawn") as { agent: string; persona: string } | undefined;
  turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
  const first = await withDeadline(safe(handler.turn({ agent: b!, deadline: "5m" }, stepCtx(token("R")).ctx)), 20_000, "the first permitted turn");
  c("the first turn is within the budget", isTurnResult(first) && first.status === "done", JSON.stringify(first));
  const before = turnInvokes.length;
  const second = await withDeadline(safe(handler.turn({ agent: b!, deadline: "5m" }, stepCtx(token("S")).ctx)), 10_000, "the over-budget turn");
  c("the second is the catchable L4001 (kind permit-turns), naming the budget, and reaches no endpoint",
    (second as { code?: string })?.code === "L4001" && (second as { kind?: string })?.kind === "permit-turns"
      && String((second as { message?: string })?.message).includes("permit of 1") && turnInvokes.length === before,
    JSON.stringify(second));
  // The budget is spent by turns the journal recorded, whatever they came to: a recovering run
  // reads them from its entries, never from a counter the dead process held.
  const alloc = allocations.find((a) => `${a.name}#${a.uid}` === b?.agent);
  const fresh = mk("tn-16");
  await fresh.adopted([
    {
      v: 1, seq: 1, run: "tn-16", scope: "", kind: "spawn", name: "builder", occurrence: 0,
      inputHash: "sha256:0", requestId: token("Q"), state: "settled", status: "ok", result: b,
      external: { goalId: token("Q"), name: alloc?.name, owner: alloc?.owner, actor: alloc?.actor, uid: alloc?.uid, permits: { turns: 1 }, spawnedAt: Date.now() - 1_000 },
    },
    {
      v: 1, seq: 2, run: "tn-16", scope: "", kind: "turn", name: "", occurrence: 0,
      inputHash: "sha256:0", requestId: token("R"), state: "settled", status: "failed", error: { code: "L4003", kind: "turn-deadline", message: "elapsed" },
      external: { goalId: token("R"), name: alloc?.name, owner: alloc?.owner, actor: alloc?.actor, uid: alloc?.uid, deadlineAt: 1, noticeIds: [] },
    },
  ] as unknown as JournalEntry[]);
  const adopted = await withDeadline(safe(fresh.turn({ agent: b!, deadline: "5m" }, stepCtx(token("T")).ctx)), 10_000, "the adopted over-budget turn");
  c("an adopted run reads the spent budget off its journal: a recorded turn counts even when it ended on a deadline",
    (adopted as { code?: string })?.code === "L4001" && (adopted as { kind?: string })?.kind === "permit-turns", JSON.stringify(adopted));

  // THE REAL CALLER HANDS OVER AN APPEND LOG, and a completed step is in it TWICE. The driver seeds
  // from `RunJournalAppender.steps()`, which replays every record in order: the pending one and the
  // settled one. Counting rows rather than steps charged one turn to the budget twice, so an agent
  // with two turns was refused its second the moment its run recovered. `fork.ts` carries the same
  // warning about the same list. The cell below is the shape a driver actually passes.
  const two = await withDeadline(safe(handler.spawn({ persona: "builder", permits: { turns: 2 } }, stepCtx(token("Q2")).ctx)), 20_000, "the two-turn spawn") as { agent: string; persona: string } | undefined;
  const alloc2 = allocations.find((a) => `${a.name}#${a.uid}` === two?.agent);
  const log = mk("tn-16");
  const turnExt = { goalId: token("R2"), name: alloc2?.name, owner: alloc2?.owner, actor: alloc2?.actor, uid: alloc2?.uid, deadlineAt: 1, noticeIds: [] };
  await log.adopted([
    {
      v: 1, seq: 1, run: "tn-16", scope: "", kind: "spawn", name: "builder", occurrence: 0,
      inputHash: "sha256:0", requestId: token("Q2"), state: "pending",
      external: { goalId: token("Q2"), name: alloc2?.name, owner: alloc2?.owner, actor: alloc2?.actor, uid: alloc2?.uid, permits: { turns: 2 }, spawnedAt: Date.now() - 1_000 },
    },
    {
      v: 1, seq: 2, run: "tn-16", scope: "", kind: "spawn", name: "builder", occurrence: 0,
      inputHash: "sha256:0", requestId: token("Q2"), state: "settled", status: "ok", result: two,
      external: { goalId: token("Q2"), name: alloc2?.name, owner: alloc2?.owner, actor: alloc2?.actor, uid: alloc2?.uid, permits: { turns: 2 }, spawnedAt: Date.now() - 1_000 },
    },
    {
      v: 1, seq: 3, run: "tn-16", scope: "", kind: "turn", name: "one", occurrence: 0,
      inputHash: "sha256:0", requestId: token("R2"), state: "pending", external: turnExt,
    },
    {
      v: 1, seq: 4, run: "tn-16", scope: "", kind: "turn", name: "one", occurrence: 0,
      inputHash: "sha256:0", requestId: token("R2"), state: "settled", status: "ok",
      result: { status: "done", at: 1 }, external: turnExt,
    },
  ] as unknown as JournalEntry[]);
  turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
  const secondOfTwo = await withDeadline(safe(log.turn({ agent: two!, deadline: "5m" }, stepCtx(token("S2")).ctx)), 20_000, "the second of two permitted turns");
  c("ONE recorded turn costs ONE turn, though the append log holds it twice: the second of two proceeds",
    isTurnResult(secondOfTwo) && secondOfTwo.status === "done", JSON.stringify(secondOfTwo));
  const thirdOfTwo = await withDeadline(safe(log.turn({ agent: two!, deadline: "5m" }, stepCtx(token("T2")).ctx)), 10_000, "the third of two permitted turns");
  c("and the third is still refused, so the fold did not lose the count",
    (thirdOfTwo as { code?: string })?.code === "L4001" && (thirdOfTwo as { kind?: string })?.kind === "permit-turns", JSON.stringify(thirdOfTwo));
}

// ── 16b) a turn the endpoint refused took no turn, and a lost reply over a dead seat is L4002 ─
{
  console.log("• 16b — a refused turn spends no permit, and the acceptance re-read classes a gone seat as L4002");
  const handler = mk("tn-16b");
  const b = await withDeadline(safe(handler.spawn({ persona: "builder", permits: { turns: 1 } }, stepCtx(token("Qb")).ctx)), 20_000, "the one-turn spawn") as { agent: string; persona: string } | undefined;
  // A permit is a budget for turns the AGENT TAKES. A turn the endpoint refused never reached it,
  // and nothing durable records it, so a recovering run would read a different count than a live
  // one that had already spent it.
  turnFaults.push({ where: "entry", err: new EpEnvelopeError("unavailable", "the manager is not serving turns") });
  const refused = await withDeadline(safe(handler.turn({ agent: b!, deadline: "5m" }, stepCtx(token("Rb")).ctx)), 20_000, "the refused turn");
  c("the endpoint's refusal reaches the program as the refusal it is",
    String((refused as { message?: string })?.message).includes("was refused by"), JSON.stringify(refused));
  turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
  const after = await withDeadline(safe(handler.turn({ agent: b!, deadline: "5m" }, stepCtx(token("Sb")).ctx)), 20_000, "the turn after the refusal");
  c("the agent's one permitted turn is still there: a refused turn spent nothing",
    isTurnResult(after) && after.status === "done", JSON.stringify(after));

  // The lost reply: the invoke did not come back but the goal record exists, so the acceptance is
  // asked for again. If the seat died in between, that re-read carries the SAME `expired`, and
  // classing it as an ordinary refusal turned a catchable L4002 into an uncatchable fault.
  const h2 = mk("tn-16b");
  const b2 = await withDeadline(safe(h2.spawn({ persona: "builder" }, stepCtx(token("Tb")).ctx)), 20_000, "the second spawn") as { agent: string; persona: string } | undefined;
  turnFaults.push({ where: "hang" });
  turnFaults.push({ where: "entry", err: new EpEnvelopeError("expired", "target is not a live managed agent") });
  const gone = await withDeadline(safe(h2.turn({ agent: b2!, deadline: "5m" }, stepCtx(token("Ub")).ctx)), 90_000, "the turn whose re-read found the seat gone");
  c("a seat that died between the submit and the acceptance re-read is the catchable L4002",
    (gone as { code?: string })?.code === "L4002" && (gone as { kind?: string })?.kind === "turn", JSON.stringify(gone));

  // The Manager refuses for a sleeping agent. A turn that is not on record was never sent, and the program may send
  // it again. One that landed may have been carried out before the agent fell asleep, so it must not look unsent.
  const asleep = () => new EpEnvelopeError("failed-precondition", "the agent is asleep", [{ kind: AGENT_ASLEEP_DETAIL, code: AGENT_ASLEEP_CODE }], "not-executed");
  turnFaults.push({ where: "entry", err: asleep() });
  const unsent = await withDeadline(safe(h2.turn({ agent: b2!, deadline: "5m" }, stepCtx(token("Vb")).ctx)), 20_000, "the turn refused for a sleeping agent");
  c("a turn that the Manager refuses because the agent is asleep is the catchable L4030",
    (unsent as { code?: string })?.code === AGENT_ASLEEP_CODE && (unsent as { kind?: string })?.kind === "turn", JSON.stringify(unsent));
  turnFaults.push({ where: "hang" }, { where: "entry", err: asleep() });
  const sent = await withDeadline(safe(h2.turn({ agent: b2!, deadline: "5m" }, stepCtx(token("Wb")).ctx)), 90_000, "the landed turn whose agent fell asleep");
  c("a turn that landed is not reported as unsent when its agent is asleep by the time it is asked for again",
    (sent as { code?: string })?.code === undefined && (sent as { kind?: string })?.kind === undefined
      && String((sent as { message?: string })?.message).includes("landed but its acceptance could not be re-read: the agent is asleep")
      && turnInvokes.filter(({ goalId }) => goalId === token("Wb")).length === 2, JSON.stringify(sent));
}

// ── 17) permits.wallClock: a deadline the agent's remaining wall clock cannot hold is refused ─
{
  console.log("• 17 — a wall-clock permit: a turn that would run past it is L4001, one that fits proceeds");
  const handler = mk("tn-17");
  const b = await withDeadline(safe(handler.spawn({ persona: "builder", permits: { wallClock: "30s" } }, stepCtx(token("U")).ctx)), 20_000, "the clocked spawn") as { agent: string; persona: string } | undefined;
  const before = turnInvokes.length;
  const over = await withDeadline(safe(handler.turn({ agent: b!, deadline: "5m" }, stepCtx(token("V")).ctx)), 10_000, "the over-clock turn");
  c("a deadline past the remaining wall clock is L4001 (kind permit-wall-clock), naming both, and reaches no endpoint",
    (over as { code?: string })?.code === "L4001" && (over as { kind?: string })?.kind === "permit-wall-clock"
      && String((over as { message?: string })?.message).includes("runs past") && turnInvokes.length === before,
    JSON.stringify(over));
  turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
  const within = await withDeadline(safe(handler.turn({ agent: b!, deadline: "5s" }, stepCtx(token("W")).ctx)), 20_000, "the within-clock turn");
  c("a deadline the remaining wall clock holds proceeds", isTurnResult(within) && within.status === "done", JSON.stringify(within));
}

// ── 17b) a turn the host died under is submitted again with its handoff ───────────────────────
{
  console.log("• 17b — a successor submits a turn that was accepted and not yet recorded with the same handoff");
  const handler = mk("tn-17b");
  const a = await spawnSeat(handler, "hoA");
  const b = await withDeadline(safe(handler.spawn({ persona: "reviewer" }, stepCtx(token("hoB")).ctx)), 20_000, "the second spawn") as { agent: string; persona: string };
  const sent = (tag: string) => turnInvokes.filter((i) => i.goalId === token(tag));
  // The host dies after the Manager accepted the turn and before the turn is bound to its entry.
  // Its successor submits the turn again, and only the same content is the same request.
  turnEndings.push({ state: "succeeded", status: "handoff", to: b.agent.split("#")[0]!, delayMs: 100 });
  await withDeadline(safe(handler.turn({ agent: a!, deadline: "5m" }, stepCtx(token("hoF")).ctx)), 20_000, "the handoff");
  const dying = stepCtx(token("hoG"));
  (dying.ctx as unknown as { bind: () => Promise<void> }).bind = async () => { throw new Error("the host died here"); };
  turnEndings.push({ state: "succeeded", status: "done", delayMs: 100 });
  const died = await withDeadline(safe(handler.turn({ agent: b, deadline: "5s" }, dying.ctx)), 20_000, "the turn the host died under");
  const row = (seq: number, kind: string, name: string, goal: string, more: Record<string, unknown>) =>
    ({ v: 1, seq, run: "tn-17b", scope: "", kind, name, occurrence: 0, inputHash: "sha256:0", requestId: token(goal), ...more });
  const seatOf = (handle: string, goal: string) => {
    const s = allocations.find((x) => `${x.name}#${x.uid}` === handle)!;
    return { goalId: token(goal), name: s.name, owner: s.owner, actor: s.actor, uid: s.uid };
  };
  const successor = mk("tn-17b");
  await successor.adopted([
    row(1, "spawn", "a", "hoA", { state: "settled", status: "ok", result: a, external: seatOf(a!.agent, "hoA") }),
    row(2, "spawn", "b", "hoB", { state: "settled", status: "ok", result: b, external: seatOf(b.agent, "hoB") }),
    row(3, "turn", "hand", "hoF", { state: "settled", status: "ok", result: { status: "handoff", to: b, at: 1 }, external: { ...seatOf(a!.agent, "hoF"), deadlineAt: 1, noticeIds: [] } }),
    row(4, "turn", "", "hoG", { state: "pending" }),
  ] as unknown as JournalEntry[]);
  const resumed = await withDeadline(safe(successor.turn({ agent: b, deadline: "5s" }, stepCtx(token("hoG")).ctx)), 20_000, "the resumed turn");
  c("a turn that was accepted but not yet recorded is submitted again with its handoff, as the same request",
    String((died as { message?: string })?.message).includes("the host died here") && isTurnResult(resumed) && resumed.status === "done"
      && sent("hoG").length === 2 && sent("hoG").every((i) => i.handoffFrom === token("hoF")),
    JSON.stringify({ died, resumed, sent: sent("hoG") }));
}

// ── 18) a budget this host cannot meter is refused at spawn, before anything is submitted ─────
{
  console.log("• 18 — permits this host has no meter for are refused loudly at spawn");
  const handler = mk("tn-18");
  const before = spawnAccepts.size;
  const tokens = await withDeadline(safe(handler.spawn({ persona: "builder", permits: { tokens: 5_000 } }, stepCtx(token("X")).ctx)), 10_000, "the unmeterable spawn");
  c("permits.tokens is refused naming the meter this host lacks, and no spawn was submitted",
    (tokens as { threw?: boolean })?.threw === true && String((tokens as { message?: string })?.message).includes("no meter") && spawnAccepts.size === before,
    JSON.stringify(tokens));
  const zero = await withDeadline(safe(handler.spawn({ persona: "builder", permits: { turns: 0 } }, stepCtx(token("Y")).ctx)), 10_000, "the zero-turn spawn");
  c("a turns budget that is not a positive integer is refused as malformed",
    (zero as { threw?: boolean })?.threw === true && String((zero as { message?: string })?.message).includes("positive integer") && spawnAccepts.size === before,
    JSON.stringify(zero));
  // THE OTHER POLICY OPTION, THE SAME RULE. `supervise` is a restart policy this host can
  // enforce: unknown keys and malformed values are refused before a spawn is submitted, and a
  // well-formed policy travels as `{ restarts, windowMs }` so the manager can restart in place.
  const sup = await withDeadline(safe(handler.spawn({ persona: "builder", supervise: { restart: "always" } }, stepCtx(token("Z")).ctx)), 10_000, "the unknown-key supervise spawn");
  c("an unknown supervise key is refused, never accepted and ignored",
    (sup as { threw?: boolean })?.threw === true && String((sup as { message?: string })?.message).includes("not a restart policy this host enforces") && spawnAccepts.size === before,
    JSON.stringify(sup));
  const well = await withDeadline(safe(handler.spawn({ persona: "builder", supervise: { restarts: 2, window: "5m" } }, stepCtx(token("S1")).ctx)), 10_000, "the well-formed supervise spawn");
  c("a well-formed supervise travels as restarts and windowMs and the spawn is submitted",
    well !== undefined && (well as { threw?: boolean })?.threw !== true && spawnAccepts.size === before + 1,
    JSON.stringify({ well, accepts: spawnAccepts.size, before }));
}

// Each seam delegates to the real plane unless the selected poll is being faulted. The hosted
// CLI/proxy reproduction covers the actual client timeout separately from these boundary cells.
{
  console.log("• 20: turn poll reads recover, fail bounded by name, and retire abandoned relays");
  type PollSeam = {
    actionCtx(): Promise<ActionContext>;
    expired(...args: unknown[]): Promise<unknown>;
    presenceDeath(...args: unknown[]): Promise<unknown>;
  };
  const inject = async (handler: MeshHandler, read: string, goalId: string, fault: () => void): Promise<() => void> => {
    const seam = handler as unknown as PollSeam;
    if (read === "readGoalResult") {
      const streams = (await seam.actionCtx()).jsm.streams;
      const original = streams.getMessage;
      streams.getMessage = function(stream, query) {
        if ("last_by_subj" in query && query.last_by_subj?.endsWith(`.${goalId}.result`)) fault();
        return original.call(this, stream, query);
      };
      return () => { streams.getMessage = original; };
    }
    const key = read as "expired" | "presenceDeath";
    const original = seam[key];
    seam[key] = async (...args) => { fault(); return original.apply(handler, args); };
    return () => { seam[key] = original; };
  };
  for (const read of ["readGoalResult", "expired", "presenceDeath"]) {
    const notices: string[] = [];
    const handler = pollingHandler(`tn-poll-${read}`, notices);
    const a = await spawnSeat(handler, `poll-spawn-${read}`);
    if (a === undefined) throw new Error(`no seat for ${read} polling regression`);
    const goalId = token(`poll-once-${read}`);
    let faults = 0;
    const restore = await inject(handler, read, goalId, () => {
      if (faults++ === 0) throw new TimeoutError();
    });
    try {
      turnEndings.push({ state: "succeeded", status: "done", delayMs: 1_500 });
      const before = turnInvokes.length;
      const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(goalId).ctx)), 20_000, `the ${read} retry`);
      c(`${read}: a transient timeout does not settle the turn`, isTurnResult(got) && got.status === "done", got);
      c(`${read}: retry is observable and never resubmits the turn`,
        notices.some((n) => n.includes(read) && n.includes("retrying")) && turnInvokes.length === before + 1, notices);
    } finally { restore(); }

    const persistentId = token(`poll-always-${read}`);
    let attempts = 0;
    const restorePersistent = await inject(handler, read, persistentId, () => {
      if (attempts++ < POLL_ATTEMPTS) throw new TimeoutError();
    });
    try {
      const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(persistentId).ctx)), 30_000, `the ${read} retry budget`);
      c(`${read}: repeated timeouts fail bounded and name the read`,
        attempts === POLL_ATTEMPTS && (got as { code?: string })?.code === "L4026"
        && String((got as { message?: string })?.message).includes(read), got);
      const fact = await import("@cotal-ai/core").then(({ readGoalResult }) => readGoalResult(goalCtx, { endpoint: EP, caller: CALLER, goalId: persistentId }));
      c(`${read}: an abandoned turn's relay is cancelled before the handler returns`, fact?.state === "cancelled", fact);
      const timer = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: persistentId });
      c(`${read}: an abandoned turn's primary timer is claimed before the handler returns`, timer?.settle === "resumed", timer);
    } finally { restorePersistent(); }
  }

  const notices: string[] = [];
  const handler = pollingHandler("tn-poll-cancel", notices);
  const a = await spawnSeat(handler, "poll-cancel-spawn");
  if (a === undefined) throw new Error("no seat for cancellation polling regression");
  const goalId = token("poll-cancel");
  const step = stepCtx(goalId);
  let attempts = 0;
  const restore = await inject(handler, "readGoalResult", goalId, () => {
    attempts++;
    step.cancel("cancel during a timed-out read");
    throw new TimeoutError();
  });
  try {
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, step.ctx)), 20_000, "cancellation during retry");
    c("cancellation interrupts a retry rather than exhausting its budget", (got as { name?: string })?.name === "Cancelled" && attempts === 1, got);
    const settled = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: goalId });
    c("cancellation during retry still claims the armed timer", settled !== undefined, settled);
  } finally { restore(); }

  // The loop above withdrew this turn. A later attempt reads that in an arm its race has just cancelled.
  const withdrawnId = token("poll-always-readGoalResult");
  const lost = stepCtx(withdrawnId, { resume: { goalId: withdrawnId, deadlineAt: Date.now() + 300_000, noticeIds: [] } });
  const restoreLost = await inject(handler, "readGoalResult", withdrawnId, () => lost.cancel("a sibling branch won the race"));
  try {
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, lost.ctx)), 20_000, "the losing arm's withdrawn turn");
    c("a withdrawn turn unwinds as Cancelled in an arm its scope cancelled", (got as { name?: string })?.name === "Cancelled", got);
  } finally { restoreLost(); }

  const faultId = token("poll-genuine-fault");
  let faults = 0;
  const restoreFault = await inject(handler, "presenceDeath", faultId, () => { faults++; throw new Error("presence read refused"); });
  try {
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(faultId).ctx)), 20_000, "a non-timeout poll fault");
    c("a genuine poll fault is raised on its first attempt unchanged", faults === 1 && (got as { message?: string })?.message === "presence read refused", got);
    const timer = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: faultId });
    c("a genuine poll fault also claims the abandoned primary timer", timer?.settle === "resumed", timer);
  } finally { restoreFault(); }

  const starvedNotices: string[] = [];
  const starved = pollingHandler("tn-poll-starved", starvedNotices, {
    mark: () => ({ at: 0, wallAt: 0, lagMs: 0, ticks: 0 }),
    since: () => ({ elapsedMs: 9_000, lagMs: 8_500, ticksExpected: 36, ticksObserved: 1, wallSkewMs: 0 }),
  });
  const starvedSeat = await spawnSeat(starved, "poll-starved-spawn");
  if (starvedSeat === undefined) throw new Error("no seat for starvation polling regression");
  const starvedId = token("poll-starved");
  let starvations = 0;
  const restoreStarved = await inject(starved, "readGoalResult", starvedId, () => { if (starvations++ === 0) throw new TimeoutError(); });
  try {
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 1_500 });
    const got = await withDeadline(safe(starved.turn({ agent: starvedSeat, deadline: "5m" }, stepCtx(starvedId).ctx)), 20_000, "the starved turn poll");
    c("measured starvation re-enters the turn read and accepts the eventual yield",
      isTurnResult(got) && got.status === "done" && starvedNotices.some((n) => n.includes("readGoalResult") && n.includes("was not scheduling")), got);
  } finally { restoreStarved(); }

  const cleanup = handler as unknown as { withdrawCancelledRelay(...args: unknown[]): Promise<void> };
  const originalWithdraw = cleanup.withdrawCancelledRelay;
  cleanup.withdrawCancelledRelay = async () => { throw new Error("manager unavailable"); };
  const refusedId = token("poll-withdrawal-refused");
  const restoreRefused = await inject(handler, "presenceDeath", refusedId, () => { throw new Error("presence unavailable"); });
  try {
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(refusedId).ctx)), 20_000, "failed turn withdrawal");
    c("a failed withdrawal retains the poll failure and the cleanup failure",
      String((got as { message?: string })?.message).includes("presence unavailable")
      && String((got as { message?: string })?.message).includes("manager unavailable"), got);
  } finally { restoreRefused(); }

  // A dead manager must not be needed to authorize the run's own deadline verdict.
  const deadlineId = token("poll-independent-deadline");
  const deadlineSeam = handler as unknown as PollSeam;
  const originalExpired = deadlineSeam.expired;
  deadlineSeam.expired = async () => ({ settle: "expired" });
  try {
    const got = await withDeadline(safe(handler.turn({ agent: a, deadline: "5m" }, stepCtx(deadlineId).ctx)), 20_000, "independent turn deadline");
    c("the client's deadline remains L4003 without a manager withdrawal", (got as { code?: string })?.code === "L4003", got);
  } finally {
    deadlineSeam.expired = originalExpired;
    cleanup.withdrawCancelledRelay = originalWithdraw;
  }

  for (const [code, kind] of [["L4026", "pause-unanswered"], ["L4025", "host-starved"]] as const) {
    for (const failedCleanup of ["relay withdrawal", "primary timer claim"]) {
      const runId = `tn-cleanup-${code}-${failedCleanup.split(" ")[0]}`;
      const handler = pollingHandler(runId, []);
      const seam = handler as unknown as PollSeam & {
        withdrawCancelledRelay(...args: unknown[]): Promise<void>;
        cancelTimer(...args: unknown[]): Promise<void>;
      };
      const originalDeath = seam.presenceDeath;
      const originalWithdraw = seam.withdrawCancelledRelay;
      const originalTimer = seam.cancelTimer;
      let timerAttempted = false, withdrawalAttempted = false;
      const primary = new EffectError(code, kind, `${code} presenceDeath failed`, { attempts: 6 });
      seam.presenceDeath = async () => { throw primary; };
      seam.withdrawCancelledRelay = async (...args) => {
        withdrawalAttempted = true;
        if (failedCleanup === "relay withdrawal") throw new Error(`${failedCleanup} refused`);
        return originalWithdraw.apply(handler, args);
      };
      seam.cancelTimer = async (...args) => {
        timerAttempted = true;
        if (failedCleanup === "primary timer claim") throw new Error(`${failedCleanup} refused`);
        return originalTimer.apply(handler, args);
      };
      try {
        const out = await withDeadline(driven({
          space: SPACE, endpoint: EP, kv, runId, lease: lease(),
          source: `const worker = await spawn("builder"); await turn(worker, { name: "cleanup", deadline: "5m" });`,
          handler,
        }), 30_000, `journaled ${code} with failed ${failedCleanup}`);
        const entry = (await journalEntries(runId, "turn")).findLast((e) => e.state === "settled");
        c(`${code}: a failed ${failedCleanup} preserves the classified failure in the real run journal`,
          entry?.error?.code === code && entry.error.kind === kind
          && entry.error.message.includes("presenceDeath failed") && entry.error.message.includes(`${failedCleanup} refused`),
          { out, error: entry?.error });
        c(`${code}/${failedCleanup}: cleanup preserves the primary detail and attempts both resources`,
          entry?.error?.detail?.attempts === 6 && timerAttempted && withdrawalAttempted,
          { error: entry?.error, timerAttempted, withdrawalAttempted });
      } finally {
        seam.presenceDeath = originalDeath;
        seam.withdrawCancelledRelay = originalWithdraw;
        seam.cancelTimer = originalTimer;
      }
    }
  }
}

}

// ── 19) a placed seat's turn reaches its placed host, whatever the class rail reaches ─────────
// Deterministic, not a retry budget: the suite manager (the placed host) stops taking class-rail
// turns, and a second registered member that maps no seat becomes the only class-rail turn
// responder. A turn on the class rail can reach only that member, which refuses it as unmapped; a
// turn addressed to the placed host reaches the one manager that maps the seat. The decoy counts
// every handler entry, so "no other member ran it" is measured, not assumed.
{
  console.log("• 19 — a placed seat's turn is addressed to its placed host; the class rail reaches only a member that maps nothing");
  const handler = mk("tn-place");
  // `token` repeats its tag to 43 characters, so a tag is unique only if no earlier tag repeats to
  // the same string ("pp" and cell 9's "p" are one request id). A shared id is one goal: the
  // placed spawn would be served cell 9's recorded acceptance and allocate nothing.
  const unplaced = await spawnSeat(handler, "Q19u");
  const allocsBefore = allocations.length;
  const placedGot = await withDeadline(safe(handler.spawn({ persona: "builder", placement: { endpoint: EP, instanceId: MGR_IID } }, stepCtx(token("Q19p")).ctx)), 20_000, "the placed spawn");
  const placedSeat = typeof (placedGot as { agent?: unknown })?.agent === "string" ? placedGot as { agent: string; persona: string } : undefined;
  const placedAlloc = allocations.find((a) => a.uid === placedSeat?.agent.split("#")[1]);
  c("19 setup: the placed spawn is a fresh allocation by its placed host, not an earlier step's acceptance",
    placedSeat !== undefined && placedAlloc !== undefined && allocations.length === allocsBefore + 1 && allocations.at(-1) === placedAlloc
      && unplaced !== undefined && unplaced.agent !== placedSeat.agent,
    { placed: placedSeat?.agent, unplaced: unplaced?.agent, allocated: allocations.length - allocsBefore });

  const DECOY_IID = "d".repeat(26);
  await provisionEndpointGateOpen(authKv, { endpoint: EP, instanceId: DECOY_IID, principal: "local.mgr" });
  await registerServiceInstance(kv, {
    space: SPACE,
    spec: { endpoint: EP, owner: "local", clusterDigests: [CLOSURE_DIGEST], protocol: { v: 1 } },
    instanceId: DECOY_IID, registrant: { owner: "local" }, authority,
    barrier: endpointRegistrationBarrier(authKv, SPACE, { endpoint: EP, instanceId: DECOY_IID, opId: DECOY_IID }), readClusterArtifact,
  });
  const decoyEpoch = (await serveIssuanceGateKv(authKv, SPACE, { endpoint: EP, instanceId: DECOY_IID }).observe())!.processEpoch;
  const decoyGrant = await authorizeServeGrant(kv, {
    space: SPACE, endpoint: EP, instanceId: DECOY_IID, epoch: decoyEpoch,
    holder: { owner: "local" }, authority, readProcessEpoch: () => decoyEpoch, readClusterArtifact,
  });
  let decoyRuns = 0;
  const decoy = serveEndpoint(nc, SPACE, decoyGrant, defs.map((d) => ({ ...d, handler: () => {
    decoyRuns += 1;
    throw new EpEnvelopeError("internal", "the decoy member ran a command");
  } })), { public: true }, { resolveTarget: () => undefined });
  await serve.stop();
  const hostServe = serveEndpoint(nc, SPACE, grant, defs, { public: true }, {
    resolveTarget: (t) => mappings.get(`${t.owner}.${t.actor}`),
    omitClassCommands: ["turn"],
  });
  await nc.flush();
  try {
    const before = turnInvokes.length;
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
    const placedTurn = placedSeat === undefined ? undefined
      : await withDeadline(safe(handler.turn({ agent: placedSeat, deadline: "5m" }, stepCtx(token("Q19t")).ctx)), 30_000, "the placed turn");
    c("19 PLACED: a placed seat's turn is served by its placed host while the class rail reaches only a member that does not map it",
      isTurnResult(placedTurn) && placedTurn.status === "done" && turnInvokes.length === before + 1 && decoyRuns === 0,
      JSON.stringify({ placedTurn, invokes: turnInvokes.length - before, decoyRuns }));
    const unplacedTurn = unplaced === undefined ? undefined
      : await withDeadline(safe(handler.turn({ agent: unplaced, deadline: "5m" }, stepCtx(token("Q19v")).ctx)), 60_000, "the unplaced turn");
    c("19b UNPLACED keeps the class rail: the manager that started its live seat is silent there, so it comes back L4002 'unreachable', and no member ran it",
      (unplacedTurn as { code?: string })?.code === "L4002" && String((unplacedTurn as { message?: string })?.message).includes(`unreachable (the manager that started it, ${MGR_IID}, did not answer`)
        && turnInvokes.length === before + 1 && decoyRuns === 0,
      JSON.stringify({ unplacedTurn, decoyRuns }));
    // The placed seat itself leaves its host's map: the host is live and answers, and has no seat.
    const placedKey = placedAlloc === undefined ? undefined : `${placedAlloc.owner}.${placedAlloc.actor}`;
    const unmapped = placedKey !== undefined && mappings.delete(placedKey) && !mappings.has(placedKey);
    const absentTurn = placedSeat === undefined ? undefined
      : await withDeadline(safe(handler.turn({ agent: placedSeat, deadline: "5m" }, stepCtx(token("Q19w")).ctx)), 30_000, "the absent placed turn");
    c("19c ABSENT: a seat its placed host no longer maps is L4002 from that host itself, named as its placed host",
      unmapped && (absentTurn as { code?: string })?.code === "L4002" && String((absentTurn as { message?: string })?.message).includes(`down on its placed host ${MGR_IID}`)
        && turnInvokes.length === before + 1 && decoyRuns === 0,
      JSON.stringify({ unmapped, absentTurn, invokes: turnInvokes.length - before, decoyRuns }));
    // A real invoke has been accepted before its I/O reply is lost. Losing the
    // host now cannot be reclassified as a fresh not-run reachability failure.
    if (placedKey !== undefined && placedAlloc !== undefined)
      mappings.set(placedKey, { lifecycleUid: placedAlloc.uid, mappingRevision: 1 });
    const { readGoalStatus } = await import("@cotal-ai/core");
    const client = handler as unknown as { invokeManager(...args: unknown[]): Promise<unknown> };
    const realInvoke = client.invokeManager.bind(handler);
    const unknownId = token("Q19unknown");
    let acceptedThenLost = 0;
    client.invokeManager = async (...args) => {
      const reply = await realInvoke(...args);
      if (args[1] === "turn" && acceptedThenLost === 0) {
        acceptedThenLost++;
        await hostServe.stop(); await nc.flush();
        throw new EpEnvelopeError("deadline-exceeded", "fixture lost reply AFTER real accepted turn", undefined, "unknown");
      }
      return reply;
    };
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 200 });
    let ambiguous: unknown;
    try {
      ambiguous = placedSeat === undefined ? undefined : await withDeadline(safe(handler.turn({ agent: placedSeat, deadline: "5m" }, stepCtx(unknownId).ctx)), 30_000, "the post-submit host loss");
    } finally { client.invokeManager = realInvoke; }
    c("19u POST-SUBMIT UNKNOWN: accepted goal and lost host never become not-run L4002 or a duplicate effect",
      acceptedThenLost === 1 && (ambiguous as { name?: string })?.name === "EpEnvelopeError"
        && (ambiguous as { code?: string })?.code === "deadline-exceeded"
        && (await readGoalStatus(goalCtx, { endpoint: EP, caller: CALLER, goalId: unknownId })) !== undefined
        && turnInvokes.length === before + 2 && decoyRuns === 0,
      JSON.stringify({ ambiguous, acceptedThenLost, invokes: turnInvokes.length - before, decoyRuns }));
    // 19c removed a SEAT mapping. Restore it, then remove the HOST itself: the
    // class responder still maps nothing, and must never become a fallback.
    if (placedKey !== undefined && placedAlloc !== undefined)
      mappings.set(placedKey, { lifecycleUid: placedAlloc.uid, mappingRevision: 1 });
    if (acceptedThenLost === 0) await hostServe.stop();
    await nc.flush();
    c("19d setup: the placed host is stopped while its seat mapping remains",
      placedKey !== undefined && mappings.has(placedKey) && turnInvokes.length === before + 2 && decoyRuns === 0);
    const hostGone = placedSeat === undefined ? undefined
      : await withDeadline(safe(handler.turn({ agent: placedSeat, deadline: "5m" }, stepCtx(token("Q19d")).ctx)), 30_000, "the absent-host turn");
    c("19d HOST ABSENT: a pre-submit placed turn is catchable L4002 unreachable, never affirmative seat death or class fallback",
      (hostGone as { code?: string })?.code === "L4002"
        && String((hostGone as { message?: string })?.message).includes(`placed host ${MGR_IID} unreachable`)
        && !String((hostGone as { message?: string })?.message).includes("found the agent down")
        && (await readGoalStatus(goalCtx, { endpoint: EP, caller: CALLER, goalId: token("Q19d") })) === undefined
        && turnInvokes.length === before + 2 && decoyRuns === 0,
      JSON.stringify({ hostGone, invokes: turnInvokes.length - before, decoyRuns }));
    const askGone = placedSeat === undefined ? undefined
      : await withDeadline(safe(handler.ask({ agent: placedSeat, schema: { answer: "string" }, deadline: "5m" }, stepCtx(token("Q19e")).ctx)), 30_000, "the absent-host ask");
    c("19e ASK HOST ABSENT: the shipped ask relay reports L4002 placed-host unreachable without submission",
      (askGone as { code?: string; kind?: string })?.code === "L4002" && (askGone as { kind?: string })?.kind === "ask"
        && String((askGone as { message?: string })?.message).includes(`placed host ${MGR_IID} unreachable`)
        && turnInvokes.length === before + 2 && decoyRuns === 0,
      JSON.stringify({ askGone, invokes: turnInvokes.length - before, decoyRuns }));
    // Drive the actual shared checkpoint-relay method, not a copied classification rule.
    const relay = handler as unknown as { relayToSeat(seat: { name: string; uid: string; owner: string; actor: string; host: string }, goalId: string, payload: string, deadlineAt: number, kind: "checkpoint", step: string): Promise<void> };
    const checkpointGone = placedAlloc === undefined ? undefined : await withDeadline(safe(relay.relayToSeat({
      name: placedAlloc.name, uid: placedAlloc.uid, owner: placedAlloc.owner, actor: placedAlloc.actor, host: MGR_IID,
    }, token("Q19f"), "{}", Date.now() + 300_000, "checkpoint", "host-gone")), 30_000, "the absent-host checkpoint relay");
    c("19f CHECKPOINT HOST ABSENT: the shared shipped relay reports L4002 unreachable without inventing seat death",
      (checkpointGone as { code?: string; kind?: string })?.code === "L4002" && (checkpointGone as { kind?: string })?.kind === "checkpoint"
        && String((checkpointGone as { message?: string })?.message).includes(`placed host ${MGR_IID} unreachable`)
        && turnInvokes.length === before + 2 && decoyRuns === 0,
      JSON.stringify({ checkpointGone, invokes: turnInvokes.length - before, decoyRuns }));
    const outlasted = placedAlloc === undefined ? "no seat" : await withDeadline(safe(relay.relayToSeat({
      name: placedAlloc.name, uid: placedAlloc.uid, owner: placedAlloc.owner, actor: placedAlloc.actor, host: MGR_IID,
    }, token("Q19g"), "{}", Date.now() + 5_000, "checkpoint", "host-gone-past-due")), 30_000, "the absent-host relay past its deadline");
    c("19g one whose deadline came before anybody answered leaves the outcome to that deadline",
      outlasted === undefined && turnInvokes.length === before + 2 && decoyRuns === 0, JSON.stringify(outlasted));
    // These are attributed refusal controls at the resolver I/O seam, not silence.
    const resolver = handler as unknown as { manager(host?: string): Promise<never> };
    const originalManager = resolver.manager;
    try {
      for (const [code, tag] of [["permission-denied", "Q19deny"], ["failed-precondition", "Q19contract"]] as const) {
        const refusal = new EpEnvelopeError(code, `fixture ${code}`);
        resolver.manager = async () => { throw refusal; };
        const refused = placedSeat === undefined ? undefined : await safe(handler.turn({ agent: placedSeat, deadline: "5m" }, stepCtx(token(tag)).ctx));
        c(`19r ${code}: a real refusal retains its code and submits nothing`,
          (refused as { code?: string })?.code === code && turnInvokes.length === before + 2 && decoyRuns === 0,
          JSON.stringify(refused));
        const { name, uid, owner, actor } = placedAlloc!;
        const late = await safe(relay.relayToSeat({ name, uid, owner, actor, host: MGR_IID }, token(`${tag}late`), "{}", Date.now() - 1, "checkpoint", "refused-past-due"));
        c(`19r ${code}: so does the refusal of a relay whose deadline has passed`, (late as { code?: string })?.code === code, JSON.stringify(late));
      }
    } finally { resolver.manager = originalManager; }
  } finally {
    await decoy.stop().catch(() => { /* teardown */ });
    await hostServe.stop().catch(() => { /* teardown */ });
  }
}

// ── 20) a step whose Manager is not back yet waits for it ─────────────────────────────────────
// After a broker outage the run's connection can be back before its Manager's serving connection. The broker
// then answers that nobody received the request, so nothing ran.
if (!placedHostOnly) {
  console.log("• 20 — a step waits for its Manager to serve again");
  const open = () => serveEndpoint(nc, SPACE, grant, defs, { public: true }, { resolveTarget: (t) => mappings.get(`${t.owner}.${t.actor}`) });
  const settledIn = async (p: Promise<unknown>, ms: number) => await Promise.race([p.then(() => true), wait(ms).then(() => false)]);
  const handler = mk("tn-back");
  let serving = open();
  const seat = (await spawnSeat(handler, "Q20s"))!;
  const at = () => turnInvokes.length;
  /** One turn that starts while nobody serves. The Manager is back after `ms`. */
  const over = async (tag: string, ms: number) => {
    await serving.stop(); await nc.flush();
    const before = at();
    turnEndings.push({ state: "succeeded", status: "done", delayMs: 100 });
    const turn = safe(handler.turn({ agent: seat, deadline: "5m" }, stepCtx(token(tag)).ctx));
    const early = await settledIn(turn, ms), sent = at() - before;
    serving = open(); await nc.flush();
    return { early, sent, turn: await withDeadline(turn, 20_000, `the turn ${tag}`), invokes: at() - before };
  };
  // One describe is asked again for ten seconds by itself.
  for (const [tag, what, ms] of [["Q20a", "before the run knows its Manager's commands", 12_000], ["Q20b", "after an earlier turn", 2_500]] as const) {
    const got = await over(tag, ms);
    c(`20 a turn that starts ${what} waits while nobody serves, is submitted once and ends with its answer`,
      !got.early && got.sent === 0 && got.invokes === 1 && isTurnResult(got.turn) && got.turn.status === "done", JSON.stringify(got));
  }
  await serving.stop(); await nc.flush();
  const before = at(), step = stepCtx(token("Q20c"));
  const cut = safe(handler.turn({ agent: seat, deadline: "5m" }, step.ctx));
  await wait(1_500);
  step.cancel("the race was lost");
  const cancelled = await withDeadline(cut, 5_000, "the cancelled turn");
  c("20 a turn cancelled in that time ends as cancelled", (cancelled as { name?: string })?.name === "Cancelled", JSON.stringify(cancelled));
  const relay = handler as unknown as { relayToSeat(seat: Record<string, string>, goalId: string, payload: string, deadlineAt: number, kind: "checkpoint", step: string): Promise<void> };
  const [name, uid] = seat.agent.split("#"), alloc = allocations.find((a) => a.uid === uid)!;
  const address = { name: name!, uid: uid!, owner: alloc.owner, actor: alloc.actor };
  const started = Date.now();
  const past = await withDeadline(safe(relay.relayToSeat(address, token("Q20d"), "{}", started + 3_000, "checkpoint", "back")), 10_000, "the relay past its deadline");
  c("20 a checkpoint's relay waits no longer than the checkpoint's own deadline, and leaves the outcome to it",
    past === undefined && Date.now() - started <= 3_500, JSON.stringify({ past, ms: Date.now() - started }));
  const relayed = safe(relay.relayToSeat(address, token("Q20e"), "{}", Date.now() + 300_000, "checkpoint", "back"));
  const early = await settledIn(relayed, 1_500);
  serving = open(); await nc.flush();
  const told = await withDeadline(relayed.then((v) => v ?? "told"), 20_000, "the relay");
  await wait(1_500);
  c("20 a checkpoint's relay is submitted once when the Manager serves again, and the cancelled turn never",
    !early && told === "told" && at() - before === 1 && turnInvokes.at(-1)?.goalId === token("Q20e"), JSON.stringify({ early, told, invokes: at() - before }));
  // Three handlers that have never asked for the command, whose second describe is under way when their step is
  // cancelled or due.
  const cold = async (tag: string) => { const h = mk(`tn-${tag}`); return { h, seat: (await spawnSeat(h, tag))!, step: stepCtx(token(`${tag}t`)) }; };
  const [turned, told2, due] = [await cold("Q20f"), await cold("Q20g"), await cold("Q20h")];
  await serving.stop(); await nc.flush();
  const sentBefore = at(), begun = Date.now();
  const relayOf = ({ h, seat: { agent }, step: { ctx } }: typeof due) => {
    const [n, u] = agent.split("#"), a = allocations.find((x) => x.uid === u)!;
    return safe((h as unknown as { relayToSeat(...args: unknown[]): Promise<void> }).relayToSeat({ name: n, uid: u, owner: a.owner, actor: a.actor },
      (ctx as { requestId: string }).requestId, "{}", begun + 13_000, "checkpoint", "cold", (ctx as { signal: unknown }).signal)).then((v) => ({ v, ms: Date.now() - begun }));
  };
  const ends = Promise.all([safe(turned.h.turn({ agent: turned.seat, deadline: "5m" }, turned.step.ctx)), relayOf(told2), relayOf(due)]);
  await wait(11_800);
  turned.step.cancel("the race was lost");
  told2.step.cancel("the race was lost");
  await wait(1_900);
  serving = open(); await nc.flush();
  const [lost, lostRelay, dueRelay] = await withDeadline(ends, 20_000, "the cold steps") ?? [];
  c("20 a step cancelled while it looks for its Manager's commands sends nothing when the Manager answers, and ends as cancelled",
    (lost as { name?: string })?.name === "Cancelled" && at() === sentBefore, JSON.stringify({ lost, invokes: at() - sentBefore }));
  c("20 one cancelled during its last try ends as cancelled too", (lostRelay?.v as { name?: string })?.name === "Cancelled", JSON.stringify(lostRelay));
  c("20 a relay's second look for the commands ends with the checkpoint's own deadline",
    dueRelay !== undefined && dueRelay.v === undefined && dueRelay.ms >= 12_000 && dueRelay.ms <= 13_600, JSON.stringify(dueRelay));
  await serving.stop();
}

async function readGoalResultData(goalId: string): Promise<Record<string, unknown> | undefined> {
  const { readGoalResult } = await import("@cotal-ai/core");
  const fact = await readGoalResult(goalCtx, { endpoint: EP, caller: CALLER, goalId });
  return fact?.data as Record<string, unknown> | undefined;
}

// ── 21) a lapse is not counted across a presence bucket the broker lost ───────────────────────
// The registry is memory-backed, so a broker restart takes every heartbeat with it, one written
// after the last read included.
if (!placedHostOnly) {
  console.log("• 21 — the broker loses the presence bucket while a seat is quiet");
  const opened = Date.now();
  const watch: { lapsedSince?: number; lastReadAt?: number } = { lapsedSince: opened - 35_000, lastReadAt: opened - 500 };
  const deathWatch = mk("tn-wiped") as unknown as {
    presenceDeath(name: string, uid: string, watch: { lapsedSince?: number; lastReadAt?: number }, decided: () => Promise<boolean>): Promise<unknown>;
  };
  const read = () => deathWatch.presenceDeath("quiet", "q".repeat(26), watch, async () => false);
  await jsm.streams.delete(`KV_${presenceBucket(SPACE)}`);
  const missing = await read();
  await new Kvm(nc).create(presenceBucket(SPACE));
  const emptied = await read();
  c("a quiet seat gets its whole lapse window again after the bucket was lost", missing === undefined && emptied === undefined && (watch.lapsedSince ?? 0) >= opened, { missing, emptied, watch, opened });
  watch.lapsedSince = opened - 35_000;
  c("instrument: with its window passed, the same seat reads as lapsed", await read() === "lapsed");
}

// ── 22) a request the broker went away under is made again, and only that ─────────────────────
if (!placedHostOnly) {
  console.log("• 22 — a turn's request is lost with its connection");
  const open = () => serveEndpoint(nc, SPACE, grant, defs, { public: true }, { resolveTarget: (t) => mappings.get(`${t.owner}.${t.actor}`) });
  let serving = open();
  // A connection of its own, which the cells drop. The client's next one counts as another.
  const own = await connect({ servers: `nats://127.0.0.1:${PORT}`, reconnectTimeWait: 100 });
  const ownJsm = await jetstreamManager(own);
  const handler = new MeshHandler(own, await openRecordsBucket(own, SPACE), jetstream(own), ownJsm,
    { space: SPACE, endpoint: EP, runId: "tn-away", caller: CALLER, instanceId: "i".repeat(26), epoch: 1, holder: HOLDER, defaultCheckpointTimeout: "1h" },
    new EpfSettleWatcher(ownJsm, SPACE, 3_000), () => Date.now());
  const inner = handler as unknown as { invokeManager(service: unknown, command: string, args: { payload: string }, opts: unknown): Promise<unknown> };
  const { invokeManager } = inner;
  let losing: ((send: () => Promise<unknown>) => Promise<unknown>) | undefined;
  const sent: string[] = [];
  inner.invokeManager = function (service, command, args, opts) {
    const send = () => invokeManager.call(this, service, command, args, opts);
    if (command !== "turn") return send();
    sent.push(JSON.stringify(args));
    const lose = losing;
    losing = undefined;
    return lose === undefined ? send() : lose(send);
  };
  const drop = async () => {
    const before = own.info?.client_id;
    await own.reconnect();
    // Until the broker answers on the next connection. A flush that is under way when the old one ends is refused.
    while (!await own.flush().then(() => own.info?.client_id !== before, () => false)) await wait(20);
  };
  const noAnswer = () => new EpEnvelopeError("deadline-exceeded", "no reply", [{ kind: EP_UNANSWERED, endpoint: EP, command: "turn", rail: "versioned" }] as never, "unknown");
  const unable = () => { turnFaults.push({ where: "entry", err: new EpEnvelopeError("internal", "timeout") }); };
  const seat = (await spawnSeat(handler, "A22s"))!;
  /** One turn whose first request ends as `lose` says. */
  const over = async (tag: string, lose: NonNullable<typeof losing>, answered = true, of = seat, deadline = "5m") => {
    sent.length = 0;
    const invokes = turnInvokes.length, accepts = turnAccepts.size, endings = turnEndings.length;
    if (answered) turnEndings.push({ state: "succeeded", status: "done", delayMs: 50 });
    losing = lose;
    const out = await withDeadline(safe(handler.turn({ agent: of, deadline }, stepCtx(token(tag)).ctx)), 30_000, `the turn ${tag}`);
    turnEndings.length = endings;
    return { out, sent: sent.length, same: new Set(sent).size === 1, invokes: turnInvokes.length - invokes, accepts: turnAccepts.size - accepts };
  };
  const done22 = (got: { out: unknown }) => isTurnResult(got.out) && got.out.status === "done";
  // First on a connection that has held since it was made.
  const quiet = await over("A22a", async () => { throw noAnswer(); }, false);
  c("22 a turn that gets no answer on a connection that held is not sent again", (quiet.out as { code?: string })?.code === "deadline-exceeded" && quiet.sent === 1, JSON.stringify(quiet));
  unable();
  const refused = await over("A22b", (send) => send(), false);
  c("22 a Manager that could not do its own work then is not asked again either", String((refused.out as { message?: string })?.message).includes("was refused") && refused.sent === 1, JSON.stringify(refused));
  const gone = await over("A22c", async () => {
    await drop();
    await handler.notify({ agents: [seat], fact: { decision: "filed", outcome: "in between" } }, stepCtx(token("A22n")).ctx);
    throw noAnswer();
  });
  c("22 a turn whose request was lost with the connection is sent again with the same content, and ends with its answer",
    done22(gone) && gone.sent === 2 && gone.same && gone.accepts === 1, JSON.stringify(gone));
  // The Manager's serving connection is back three seconds after the run's own.
  const landed = await over("A22d", async (send) => {
    await send();
    await serving.stop(); await nc.flush();
    await drop();
    setTimeout(() => { serving = open(); }, 3_000);
    throw noAnswer();
  });
  c("22 one that the Manager had accepted stays one turn, also when the Manager serves again later than the run is back",
    done22(landed) && landed.same && landed.accepts === 1, JSON.stringify(landed));
  unable();
  const early = await over("A22e", async (send) => { await drop(); return await send(); });
  c("22 a Manager that is not at the broker again itself is asked again", done22(early) && early.sent === 2 && early.invokes === 2 && early.accepts === 1, JSON.stringify(early));
  const clocked = await withDeadline(safe(handler.spawn({ persona: "builder", permits: { wallClock: "30s" } }, stepCtx(token("A22p")).ctx)), 20_000, "the clocked spawn") as typeof seat;
  const spent = await over("A22f", async () => { await drop(); await wait(7_000); throw noAnswer(); }, false, clocked, "24s");
  c("22 a turn whose permit runs out in that time is not sent any more", (spent.out as { code?: string })?.code === "L4001" && spent.sent === 1 && spent.accepts === 0, JSON.stringify(spent));
  // The deadline passes before the turn's own pause is minted.
  const late = async (tag: string, answered: boolean) => {
    const step = stepCtx(token(tag)), ctx = step.ctx as { bind(facts: Record<string, unknown>): Promise<void> }, { bind } = ctx;
    ctx.bind = async (facts) => { await bind(facts); await wait(1_500); };
    if (answered) turnEndings.push({ state: "succeeded", status: "done", delayMs: 50 });
    return await withDeadline(safe(handler.turn({ agent: seat, deadline: "1s" }, step.ctx)), 20_000, `the turn ${tag}`);
  };
  const missed = await late("A22g", false), kept = await late("A22h", true);
  c("22 a turn that is due before its pause exists ends by its deadline, or with the answer it has",
    (missed as { code?: string })?.code === "L4003" && isTurnResult(kept) && kept.status === "done", JSON.stringify({ missed, kept }));
  await serving.stop();
  await own.close();
}

// A wait supplies an assertion's input; it must not manufacture another assertion.
{
  const before = ok + fail;
  const settled = await withDeadline(Promise.resolve("settled"), 1_000, "the settled accounting control");
  c("a settled wait leaves the assertion tally to its caller", settled === "settled" && ok + fail === before);
  const beforeTimeout = ok + fail;
  const timedOut = await withDeadline(new Promise<never>(() => {}), 1, "the deadline accounting probe");
  c("a timed-out wait leaves the assertion tally to its caller", timedOut === undefined && ok + fail === beforeTimeout);
}

await Promise.allSettled(terminals);
await serve.stop().catch(() => { /* teardown */ });
await nc.close();
const EXPECTED_CELLS = placedHostOnly ? 21 : 150;
const ran = ok + fail;
console.log(`mesh-turn.smoke: ${ok} passed, ${fail} failed`);
if (ran !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE — ran ${ran} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  done();
  process.exit(1);
}
done();
process.exit(fail === 0 ? 0 : 1);
