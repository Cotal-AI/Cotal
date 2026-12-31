/**
 * `ask` on the real planes: a schema-checked pause the addressed agent answers.
 *
 * Each attempt is one checkpoint-plane pause answered through the run driver's own
 * `resolveCheckpoint` — the door `cotal run answer` uses — so every driven block here answers
 * through the REAL answer path, stepKey in, current attempt's token out. The handler-side §6.5
 * contract is the load-bearing surface: the shorthand is enforced (L4022 for a schema it cannot
 * read), a non-conforming answer costs one attempt and its refusal reason is bound onto the entry
 * for the answerer to read, attempts default to ONE (spec, not the design's three), exhaustion is
 * the catchable L4006, and so is the one absolute deadline for the whole ask elapsing (its kind
 * is `ask-deadline`): no conforming record within the budget, whichever budget ran out.
 *
 * Recovery is the same derivation story as every other pause: attempt N's token derives from the
 * step's request id, the CURRENT attempt rides the entry's external state as `askToken`, a resume
 * re-enters the attempt in flight (re-judging a settle that landed just before the crash), and a
 * cancelled ask's armed attempt is the one the discharge ends.
 *
 * Run: pnpm smoke:runtime-mesh-ask   (needs nats-server on PATH)
 */
import { spawn as spawnProc } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  digestIdToken,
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
  readCheckpointSpec,
  readCheckpointStatus,
  readCheckpointSettle,
  recordCheckpointAnswer,
  checkpointAnswerId,
  resumeCheckpoint,
  replayRunJournal,
  newTakeoverId,
  presenceBucket,
  compileContract,
  TURN_INPUT_SCHEMA,
  SPAWN_INPUT_SCHEMA,
  SPAWN_OUTPUT_SCHEMA,
  GRACEFUL_INPUT_SCHEMA,
  STOP_OUTPUT_SCHEMA,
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
  goalRefOf,
  submissionFingerprint,
  EpEnvelopeError,
  type CheckpointRef,
  type EpCaller,
  type EpCommandDef,
  type EpServeContext,
  type Presence,
} from "@cotal-ai/core";
import { Cancelled, journalEntryKeyString, type JournalEntry } from "@cotal-ai/lang";
import { MeshHandler, EpfSettleWatcher, startRun, resolveCheckpoint, outstandingPauseTokens } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { withDeadline, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const SPACE = "meshask";
const EP = "manager";
const MGR_IID = "m".repeat(26);
const HOLDER = { id: "manager", lifecycleUid: "u_meshask" };
const CALLER: EpCaller = { owner: "local", actor: "wf_meshask", uid: "a".repeat(26) };

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── broker + planes ────────────────────────────────────────────────────────────────────────────
const PORT = await pickFreePort();
const sd = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}meshask-`));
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
// The liveness registry a spawn's readiness reads; a row lives until deleted.
const presenceKv = await new Kvm(nc).create(presenceBucket(SPACE));

const cc = (root: unknown) => compileContract({ root: root as Record<string, unknown> });
const COMPILED = {
  spawn: { input: cc(SPAWN_INPUT_SCHEMA), output: cc(SPAWN_OUTPUT_SCHEMA) },
  turn: { input: cc(TURN_INPUT_SCHEMA), output: cc(TURN_OUTPUT_SCHEMA) },
  despawn: { input: cc(GRACEFUL_INPUT_SCHEMA), output: cc(STOP_OUTPUT_SCHEMA) },
  cancel: { input: cc(CANCEL_INPUT_SCHEMA), output: cc(TURN_YIELD_OUTPUT_SCHEMA) },
};
for (const field of ["agent", "role", "model", "variant"]) {
  c(`served spawn refuses blank ${field}`, !COMPILED.spawn.input.validate({ name: "worker", [field]: " \t" }));
}
c("served spawn accepts omitted optional fields", COMPILED.spawn.input.validate({ name: "worker" }));
const DOCUMENT = {
  urn: "ai.cotal.test.askmgr", revision: 1, attributes: [], events: [],
  commands: [
    { name: "spawn", class: "ephemeral" as const, targeted: false, capability: "manager.spawn", inputDigest: COMPILED.spawn.input.closureDigest, outputDigest: COMPILED.spawn.output.closureDigest },
    { name: "turn", class: "ephemeral" as const, targeted: true, modes: ["owner", "any"], capability: "manager.lifecycle", inputDigest: COMPILED.turn.input.closureDigest, outputDigest: COMPILED.turn.output.closureDigest },
    { name: "despawn", class: "ephemeral" as const, targeted: true, modes: ["owner", "any"], capability: "manager.lifecycle", inputDigest: COMPILED.despawn.input.closureDigest, outputDigest: COMPILED.despawn.output.closureDigest },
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
  for (const source of [SPAWN_INPUT_SCHEMA, SPAWN_OUTPUT_SCHEMA, TURN_INPUT_SCHEMA, TURN_OUTPUT_SCHEMA, GRACEFUL_INPUT_SCHEMA, STOP_OUTPUT_SCHEMA, CANCEL_INPUT_SCHEMA, TURN_YIELD_OUTPUT_SCHEMA]) {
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

const goalCtx = await actionContext(nc, SPACE);
const spawnAccepts = new Map<string, Record<string, unknown>>();
const allocations: Array<{ goalId: string; name: string; owner: string; actor: string; uid: string; persona: string }> = [];
const mappings = new Map<string, { lifecycleUid: string; mappingRevision: number }>();
const putPresence = async (name: string, u: string, principal: string, sleep?: Presence["sleep"]): Promise<void> => {
  const row: Presence = { card: { id: principal, name, kind: "agent" }, lifecycleUid: u, status: sleep === undefined ? "idle" : "asleep", ts: Date.now(), ...(sleep === undefined ? {} : { sleep }) };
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

/** Every relay the endpoint was handed, as submitted: the ask's payload is what the seat reads. */
const turnInvokes: Array<{ goalId: string; payload: string; deadlineAt: number; target: { owner: string; actor: string; lifecycleUid: string } }> = [];
const turnAccepts = new Map<string, Record<string, unknown>>();
/** Cell knob: refuse the next relay at accept, the way the real manager refuses a gone seat. */
let refuseNextTurn: EpEnvelopeError | undefined;
/** Cell knob: refuse the next relay once its goal is on record. */
let refuseLandedTurn: EpEnvelopeError | undefined;

/** How long the stand-in Manager takes for the next turn, when a cell sets it. */
let nextTurnTakesMs = 0;
const turnHandler = async (ctx: EpServeContext): Promise<unknown> => {
  const args = (ctx.request.args ?? {}) as Record<string, unknown>;
  const goalId = ctx.request.id;
  const t = ctx.request.target as { owner: string; actor: string; lifecycleUid: string };
  turnInvokes.push({ goalId, payload: String(args.payload), deadlineAt: Number(args.deadlineAt), target: { owner: t.owner, actor: t.actor, lifecycleUid: t.lifecycleUid } });
  const { fingerprint } = submissionFingerprint(ctx.request as unknown, ctx.subject);
  const prior = turnAccepts.get(goalId);
  if (prior !== undefined) {
    if (prior.fingerprint !== fingerprint) throw new EpEnvelopeError("failed-precondition", `goal "${goalId}" was accepted under a different submission (SPEC 13.6)`);
    return prior;
  }
  if (refuseNextTurn !== undefined) {
    const refusal = refuseNextTurn;
    refuseNextTurn = undefined;
    throw refusal;
  }
  const alloc = allocations.find((a) => a.owner === t.owner && a.actor === t.actor && a.uid === t.lifecycleUid);
  const name = alloc?.name ?? `${t.owner}.${t.actor}`;
  const ref = goalRefOf(ctx.subject, goalId);
  const b = await bindGoal(goalCtx, ref, fingerprint);
  if (!b.bound) throw new EpEnvelopeError("failed-precondition", `goal "${goalId}" is already bound (SPEC 13.6)`);
  const deadlineAt = Number(args.deadlineAt);
  const acceptedAt = Date.now();
  await createGoal(goalCtx, ref, {
    fingerprint, command: "turn",
    caller: { id: `${ctx.subject.caller.owner}.${ctx.subject.caller.actor}`, lifecycleUid: ctx.subject.caller.uid },
    acceptedEpoch: EXEC_EPOCH, requestId: goalId, sourceSeq: 0, acceptedAt, readinessDeadlineMs: deadlineAt - acceptedAt,
    target: { owner: t.owner, actor: t.actor, lifecycleUid: t.lifecycleUid, mappingRevision: 1 },
  });
  if (refuseLandedTurn !== undefined) {
    const refusal = refuseLandedTurn;
    refuseLandedTurn = undefined;
    throw refusal;
  }
  const acceptance = {
    name, owner: t.owner, actor: t.actor, uid: t.lifecycleUid, goalId, fingerprint,
    deadlineAt, executor: { lifecycleUid: MGR_IID, epoch: EXEC_EPOCH },
  };
  turnAccepts.set(goalId, acceptance);
  const takes = nextTurnTakesMs;
  nextTurnTakesMs = 0;
  if (takes > 0) await wait(takes);
  return acceptance;
};

/** Every relay the stand-in Manager ended by a cancel, with the state it ended in. */
const withdrawn = new Map<string, string>();
const cancelHandler = async (ctx: EpServeContext): Promise<unknown> => {
  const { goalId, mode = "graceful" } = (ctx.request.args ?? {}) as { goalId: string; mode?: "graceful" | "terminate" };
  await requestGoalCancel(goalCtx, { request: ctx.subject, goalId, mode });
  const { fact } = await commitGoalResult(goalCtx, { ref: goalRefOf(ctx.subject, goalId), now: Date.now(), cause: "cancel", committer: { instanceId: MGR_IID, epoch: EXEC_EPOCH } });
  withdrawn.set(goalId, fact.state);
  return { goalId, state: fact.state };
};

const defs: EpCommandDef[] = [
  { command: "spawn", contract: COMPILED.spawn, handler: spawnHandler },
  { command: "turn", contract: COMPILED.turn, handler: turnHandler },
  { command: "despawn", contract: COMPILED.despawn, handler: (ctx: EpServeContext) => {
    const t = ctx.request.target as { owner: string; actor: string };
    return { name: `${t.owner}.${t.actor}`, stopped: true, graceful: ((ctx.request.args ?? {}) as { graceful?: unknown }).graceful !== false };
  } },
  { command: "cancel", contract: COMPILED.cancel, handler: cancelHandler },
];
const serve = serveEndpoint(nc, SPACE, grant, defs, { public: true }, {
  resolveTarget: (t) => mappings.get(`${t.owner}.${t.actor}`),
});

// The timer pump, for the expiry block (an ask attempt's deadline rides the mediated timer plane).
await jsm.consumers.add(eptReqStreamName(SPACE), timerWriterConsumerConfig(SPACE, { ackWaitMs: 5_000 }));
const writerC = await js.consumers.get(eptReqStreamName(SPACE), timerWriterDurable(SPACE));
const wctx = await timerWriterContext(nc, SPACE);
const armPending = async (expect = 4): Promise<void> => {
  for await (const m of await writerC.fetch({ max_messages: expect, expires: 1_200 })) {
    await armCheckpointTimer(wctx, { subject: m.subject, headers: m.headers, data: m.data });
    m.ack();
  }
};

const mk = (runId: string): MeshHandler => new MeshHandler(
  nc, kv, js, jsm,
  { space: SPACE, endpoint: EP, runId, caller: CALLER, instanceId: "i".repeat(26), epoch: 1, holder: HOLDER, defaultCheckpointTimeout: "1h" },
  new EpfSettleWatcher(jsm, SPACE, 3_000),
  () => Date.now(),
);
const stepCtx = (requestId: string, resume?: Record<string, unknown>, attempt = 0, kind = "ask") => {
  const listeners: ((reason: string) => void)[] = [];
  const signal = {
    cancelled: false, reason: undefined as string | undefined,
    onCancel(fn: (reason: string) => void) { listeners.push(fn); },
  };
  const bound: Record<string, unknown> = {};
  const ctx = {
    key: { scope: [], kind, name: "size", occurrence: 0 },
    requestId, attempt, signal,
    ...(resume !== undefined ? { resume } : {}),
    bind: async (facts: Record<string, unknown>) => {
      for (const k of Object.keys(bound)) delete bound[k];
      Object.assign(bound, facts);
    },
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

/** The run's ask entries, last record per key, in append order. */
const askEntries = async (runId: string): Promise<JournalEntry[]> => {
  const back = await replayRunJournal(js, jsm, SPACE, runId, newTakeoverId());
  const last = new Map<string, JournalEntry>();
  for (const r of back.records) {
    if (r.record.kind !== "step") continue;
    const e = (r.record as { entry: unknown }).entry as JournalEntry;
    if (e.kind === "ask") last.set(journalEntryKeyString(e), e);
  }
  return [...last.values()];
};

/** Wait until the run's ask entry is pending AT the given attempt, then return it. */
const openAskAt = async (runId: string, attempt: number, patienceMs = 15_000): Promise<JournalEntry | undefined> => {
  const until = Date.now() + patienceMs;
  for (;;) {
    for (const e of await askEntries(runId)) {
      const at = typeof e.external?.attempt === "number" ? e.external.attempt : 1;
      if (e.state === "pending" && at === attempt) return e;
    }
    if (Date.now() > until) return undefined;
    await wait(150);
  }
};

/** Answer the run's open ask through the run driver's OWN door, retrying the mint-in-flight
 *  window (the bind lands before the pause's record does). A failure is LOGGED, never thrown:
 *  an unanswerable ask must fail the block's named cells, not kill the process before they
 *  print (the bare-call trap). */
const answerRun = async (runId: string, attempt: number, value: unknown, by = "dev-1"): Promise<void> => {
  const entry = await openAskAt(runId, attempt);
  if (entry === undefined) {
    console.log(`  ! answer failed: run ${runId} has no open ask at attempt ${attempt}`);
    return;
  }
  const stepKey = journalEntryKeyString(entry);
  for (let i = 0; ; i += 1) {
    try {
      await resolveCheckpoint({ kv, js, jsm, space: SPACE, endpoint: EP }, { runId, stepKey, by, value, now: Date.now() });
      return;
    } catch (e) {
      if (i >= 40) {
        console.log(`  ! answer failed: ${(e as Error)?.message?.slice(0, 120)}`);
        return;
      }
      await wait(150);
    }
  }
};

/** Answer one attempt token directly — the handler-level door, same primitives the resolver uses.
 *  A failure is LOGGED, never thrown: the block's named cells are the verdict, and a mutant that
 *  never opens the pause must not kill the process before they print (the bare-call trap). */
const answerToken = async (tok: unknown, value: unknown, by = "dev-1"): Promise<void> => {
  if (typeof tok !== "string") {
    console.log(`  ! answer failed: no pause token to answer (${String(tok)})`);
    return;
  }
  const ref: CheckpointRef = { endpoint: EP, token: tok };
  for (let i = 0; ; i += 1) {
    const spec = await readCheckpointSpec(kv, ref);
    if (spec !== undefined) {
      const answerId = checkpointAnswerId({ token: tok, by, value });
      await recordCheckpointAnswer(kv, EP, { v: 1, token: tok, answerId, value, by, at: Date.now() });
      await resumeCheckpoint(kv, js, jsm, SPACE, { ref, presenter: spec.holder, now: Date.now(), answerId })
        .catch((e: unknown) => { console.log(`  ! answer failed: ${(e as Error)?.message?.slice(0, 120)}`); });
      return;
    }
    if (i >= 60) {
      console.log(`  ! answer failed: no pause record ever appeared for ${tok}`);
      return;
    }
    await wait(150);
  }
};

/** Grade a rejection as a value rather than a process kill (the bare-call trap). */
const safe = (p: Promise<unknown>): Promise<unknown> =>
  p.catch((e: unknown) => ({ threw: true, name: (e as Error)?.name, code: (e as { code?: string })?.code, kind: (e as { kind?: string })?.kind, message: (e as Error)?.message ?? String(e) }));
/** Spawn one seat through the handler under test, so the roster registration is the real path. */
const spawnSeat = async (handler: MeshHandler, tag: string, persona = "dev"): Promise<{ agent: string; persona: string }> => {
  const got = await withDeadline(safe(handler.spawn({ persona }, stepCtx(token(tag)).ctx)), 20_000, `the ${persona} spawn`);
  if (got !== undefined && typeof (got as { agent?: unknown }).agent === "string") return got as { agent: string; persona: string };
  console.log("  ! spawn did not yield a handle:", JSON.stringify(got));
  return { agent: `unspawned#${"z".repeat(26)}`, persona };
};
/** The settled spawn entry a recovering run would read for this handle: what `adopted` seeds. */
const spawnEntryFor = (runId: string, handle: { agent: string; persona: string }): JournalEntry => {
  const alloc = allocations.find((a) => `${a.name}#${a.uid}` === handle.agent);
  if (alloc === undefined) throw new Error(`no allocation for ${handle.agent}`);
  return {
    v: 1, seq: 1, run: runId, scope: "", kind: "spawn", name: alloc.persona, occurrence: 0,
    inputHash: "sha256:0", requestId: alloc.goalId, state: "settled", status: "ok",
    result: handle,
    external: { goalId: alloc.goalId, name: alloc.name, owner: alloc.owner, actor: alloc.actor, uid: alloc.uid },
  } as unknown as JournalEntry;
};
/** The relay the endpoint was handed for one attempt token, parsed. */
const relayOf = (tok: unknown): { invoke?: (typeof turnInvokes)[number]; ask?: Record<string, unknown>; run?: unknown; step?: unknown; count: number } => {
  const mine = turnInvokes.filter((i) => i.goalId === tok);
  const invoke = mine[0];
  if (invoke === undefined) return { count: 0 };
  const p = JSON.parse(invoke.payload) as { ask?: Record<string, unknown>; run?: unknown; step?: unknown };
  return { invoke, ask: p.ask, run: p.run, step: p.step, count: mine.length };
};

// ── 1) a driven ask end to end, answered through the run driver's door ─────────────────────────
{
  console.log("• 1 — a driven ask is answered through resolveCheckpoint and returns the record");
  const drv = driven({
    space: SPACE, endpoint: EP, kv, runId: "ak-1", lease: lease(),
    source: `const a = await spawn("dev");\nconst v = await ask(a, { name: "size", schema: { estimate: "number" } });\nlog("got", v.estimate);`,
    handler: mk("ak-1"),
  });
  await answerRun("ak-1", 1, { estimate: 3, note: "t-shirt" });
  const out = await withDeadline(drv, 30_000, "the asking run");
  c("the run completes", (out as { status?: string } | undefined)?.status === "completed", JSON.stringify(out));
  const entry = (await askEntries("ak-1")).find((e) => e.state === "settled");
  const value = entry?.result as { estimate?: unknown; note?: unknown } | undefined;
  c("the settled entry records the whole answered record, extra fields included",
    entry?.status === "ok" && value?.estimate === 3 && value?.note === "t-shirt", JSON.stringify(entry?.result));
  const pending = (await (async () => {
    const back = await replayRunJournal(js, jsm, SPACE, "ak-1", newTakeoverId());
    return back.records.filter((r) => r.record.kind === "step")
      .map((r) => (r.record as { entry: unknown }).entry as JournalEntry)
      .filter((e) => e.kind === "ask" && e.state === "pending");
  })()).at(-1);
  c("attempt 1 is bound with its own request id as the pause token, and the one absolute deadline",
    pending?.external?.attempt === 1 && pending?.external?.askToken === pending?.requestId
      && typeof pending?.external?.deadlineAt === "number",
    JSON.stringify(pending?.external));
  const spawned = allocations.map((a) => `${a.name}#${a.uid}`);
  c("and with the agent it asks, as the handle the run spawned",
    typeof pending?.external?.agent === "string" && spawned.filter((h) => h === pending.external!.agent).length === 1,
    JSON.stringify({ bound: pending?.external?.agent, spawned }));
  const relay = relayOf(pending?.external?.askToken);
  c("the agent was TOLD: the attempt rode the turn relay under its own token, pinned to the spawned seat's incarnation",
    relay.count === 1 && relay.invoke?.target.lifecycleUid === allocations[0]?.uid && relay.run === "ak-1" && String(relay.step).includes("ask:size"),
    JSON.stringify({ count: relay.count, target: relay.invoke?.target, run: relay.run, step: relay.step }));
  c("the relayed payload carries the ask itself: token, schema, attempt 1 of 1 and the one absolute deadline",
    relay.ask?.token === pending?.external?.askToken && JSON.stringify(relay.ask?.schema) === JSON.stringify({ estimate: "number" })
      && relay.ask?.attempt === 1 && relay.ask?.attempts === 1 && relay.ask?.deadlineAt === pending?.external?.deadlineAt && relay.ask?.refused === undefined,
    JSON.stringify(relay.ask));
}

// ── 2) a non-conforming answer costs one attempt, and the refusal is bound for the answerer ────
{
  console.log("• 2 — a refused answer re-asks with the validation error on the entry");
  const drv = driven({
    space: SPACE, endpoint: EP, kv, runId: "ak-2", lease: lease(),
    source: `const a = await spawn("dev");\nconst v = await ask(a, { name: "size", schema: { estimate: "number", tags: "array" }, attempts: 2 });\nlog("got", v.estimate);`,
    handler: mk("ak-2"),
  });
  await answerRun("ak-2", 1, { estimate: "big", tags: [] });
  const second = await openAskAt("ak-2", 2);
  c("a second attempt opens under a DERIVED token, not the request id",
    typeof second?.external?.askToken === "string" && second.external.askToken !== second.requestId,
    JSON.stringify(second?.external));
  c("the refusal names the field and the kind it wants, judged by the same check that refused it",
    typeof second?.external?.refused === "string" && second.external.refused.includes('"estimate" wants number'),
    second?.external?.refused);
  if (typeof second?.external?.askToken === "string") {
    for (let i = 0; i < 100 && relayOf(second.external.askToken).count === 0; i += 1) await wait(100);
  }
  const relay2 = relayOf(second?.external?.askToken);
  if (relay2.count === 0) console.log("  NOT REACHED: attempt 2 relay did not arrive within 10s");
  c("attempt 2 is relayed under its derived token, and the seat is told why its last answer was refused",
    relay2.count === 1 && relay2.ask?.attempt === 2 && relay2.ask?.attempts === 2
      && typeof relay2.ask?.refused === "string" && String(relay2.ask?.refused).includes('"estimate" wants number'),
    relay2.count === 0 ? "NOT REACHED" : JSON.stringify(relay2.ask));
  await answerRun("ak-2", 2, { estimate: 7, tags: ["s"] });
  const out = await withDeadline(drv, 30_000, "the re-asked run");
  c("the conforming second answer completes the run", (out as { status?: string } | undefined)?.status === "completed", JSON.stringify(out));
  const entry = (await askEntries("ak-2")).find((e) => e.state === "settled");
  c("the entry settles ok on the second attempt's answer",
    entry?.status === "ok" && (entry?.result as { estimate?: unknown } | undefined)?.estimate === 7,
    JSON.stringify(entry?.result));
}

// ── 3) attempts default to ONE (spec), and exhaustion is the catchable L4006 ───────────────────
{
  console.log("• 3 — the default is one attempt, and exhaustion is L4006");
  const drv = driven({
    space: SPACE, endpoint: EP, kv, runId: "ak-3", lease: lease(),
    source: `const a = await spawn("dev");\ntry {\n  await ask(a, { name: "size", schema: { estimate: "number" } });\n  log("reached", true);\n} catch (e) {\n  log("caught", e.code);\n}`,
    handler: mk("ak-3"),
  });
  await answerRun("ak-3", 1, { estimate: "big" });
  const out = await withDeadline(drv, 15_000, "the exhausted ask run");
  const entries = await askEntries("ak-3");
  const attempts = entries.map((e) => (typeof e.external?.attempt === "number" ? e.external.attempt : 1));
  c("the default is one attempt: no second pause was opened",
    (out as { status?: string } | undefined)?.status === "completed" && Math.max(...attempts, 1) === 1,
    { out: JSON.stringify(out), attempts });
  let drained = true;
  if ((out as { status?: string } | undefined)?.status !== "completed") {
    // A mutant that widened the default leaves the run parked on attempt 2 — drain it so nothing
    // floats past this block, then let the cells above stand as the verdict.
    await answerRun("ak-3", 2, { estimate: 1 }).catch(() => undefined);
    await answerRun("ak-3", 3, { estimate: 1 }).catch(() => undefined);
    drained = await withDeadline(drv.then(() => true), 30_000, "the drained mutant run") === true;
  }
  const settled = entries.find((e) => e.state === "settled");
  c("the entry settles as the ask effect's own catchable L4006",
    drained && settled?.status === "failed" && settled?.error?.code === "L4006" && settled?.error?.kind === "ask-nonconforming",
    JSON.stringify(settled?.error)?.slice(0, 120));
  c("and the failure carries the last refusal, so the record says WHY nothing conformed",
    settled?.error?.message?.includes('"estimate" wants number') === true, settled?.error?.message?.slice(0, 160));
}

// ── 4) a schema the shorthand cannot read is refused loudly, before any pause exists ───────────
{
  console.log("• 4 — an unreadable schema is L4022, with nothing armed");
  const out = await withDeadline(driven({
    space: SPACE, endpoint: EP, kv, runId: "ak-4", lease: lease(),
    source: `const a = await spawn("dev");\ntry {\n  await ask(a, { name: "size", schema: { estimate: "float" } });\n  log("reached", true);\n} catch (e) {\n  log("caught", e.code);\n}`,
    handler: mk("ak-4"),
  }), 30_000, "the unreadable-schema run");
  c("the program catches the refusal and the run completes", (out as { status?: string } | undefined)?.status === "completed", JSON.stringify(out));
  const settled = (await askEntries("ak-4")).find((e) => e.state === "settled");
  c("the entry settles as L4022 before anything was bound or armed",
    settled?.status === "failed" && settled?.error?.code === "L4022" && settled?.external === undefined,
    JSON.stringify({ error: settled?.error?.code, external: settled?.external }));
  c("and nothing was relayed: the seat is never asked for a record no schema can judge",
    relayOf(settled?.requestId).count === 0, turnInvokes.filter((i) => i.goalId === settled?.requestId).length);
}

// ── 5) the one absolute deadline elapsing is L4006 ─────────────────────────────────────────────
{
  console.log("• 5 — an unanswered ask expires at its deadline as L4006 (kind ask-deadline)");
  const drv = driven({
    space: SPACE, endpoint: EP, kv, runId: "ak-5", lease: lease(),
    source: `const a = await spawn("dev");\ntry {\n  await ask(a, { name: "size", schema: { estimate: "number" }, deadline: "2s" });\n  log("reached", true);\n} catch (e) {\n  log("caught", e.code);\n}`,
    handler: mk("ak-5"),
  });
  // Every earlier block's answered pause also queued a schedule request; drain the backlog so
  // THIS mint is armed too, then sweep once more for a mint that landed after the first window.
  await armPending(10);
  await armPending(2);
  const out = await withDeadline(drv, 30_000, "the expiring run");
  c("the run completes with the deadline caught", (out as { status?: string } | undefined)?.status === "completed", JSON.stringify(out));
  const settled = (await askEntries("ak-5")).find((e) => e.state === "settled");
  c("the entry settles as the deadline-elapsed L4006, kind ask-deadline",
    settled?.status === "failed" && settled?.error?.code === "L4006" && settled?.error?.kind === "ask-deadline",
    JSON.stringify(settled?.error)?.slice(0, 120));
}

// ── 6) recovery: a resume re-enters the attempt in flight ──────────────────────────────────────
{
  console.log("• 6 — a resume re-attaches, and a settle from before the crash is re-judged");
  // (a) parked attempt 1, crash, resume, answer: the resumed handler returns the record.
  const T = token("c");
  const h1 = mk("ak-6");
  const a6 = await spawnSeat(h1, "6a");
  const s1 = stepCtx(T);
  const first = h1.ask({ agent: a6, schema: { estimate: "number" } } as never, s1.ctx);
  first.catch(() => undefined);
  for (let i = 0; i < 100 && s1.bound.askToken === undefined; i += 1) await wait(100);
  c("attempt 1 is bound before its pause is armed", s1.bound.attempt === 1 && s1.bound.askToken === T, JSON.stringify(s1.bound));
  for (let i = 0; i < 100 && relayOf(T).count === 0; i += 1) await wait(100);
  // The rebuilt handler reads its roster from the journal, as a recovering run does.
  const h2 = mk("ak-6");
  await h2.adopted([spawnEntryFor("ak-6", a6)]);
  const s2 = stepCtx(T, { ...s1.bound });
  const resumed = h2.ask({ agent: a6, schema: { estimate: "number" } } as never, s2.ctx);
  resumed.catch(() => undefined);
  await answerToken(T, { estimate: 11 });
  const got = await withDeadline(resumed.then((v) => v, () => undefined), 20_000, "the resumed ask");
  c("the resumed ask reads the answer and returns the record",
    (got as { estimate?: unknown } | undefined)?.estimate === 11, JSON.stringify(got));
  c("the resumed attempt did not re-bind: the recorded attempt is the input",
    Object.keys(s2.bound).length === 0, JSON.stringify(s2.bound));
  c("the resume re-told the seat nothing: the relay is idempotent by the attempt's own goal id",
    relayOf(T).count === 1, relayOf(T).count);

  // (b) the crash landed AFTER a non-conforming settle, BEFORE the next attempt was bound: the
  // resume re-reads the durable settle, judges it identically, and opens attempt 2.
  const T2 = token("d");
  const h3 = mk("ak-6b");
  const a6b = await spawnSeat(h3, "6b");
  const s3 = stepCtx(T2);
  const parked = h3.ask({ agent: a6b, schema: { estimate: "number" }, attempts: 2 } as never, s3.ctx);
  parked.catch(() => undefined);
  for (let i = 0; i < 100 && s3.bound.askToken === undefined; i += 1) await wait(100);
  await answerToken(T2, { estimate: "big" });
  for (let i = 0; i < 100 && s3.bound.attempt !== 2; i += 1) await wait(100);
  c("the live path re-asked on the refused answer", s3.bound.attempt === 2, JSON.stringify(s3.bound));
  for (let i = 0; i < 100 && relayOf(s3.bound.askToken).count === 0; i += 1) await wait(100);
  // The crash: resume from the RECORDED FIRST attempt (the bind of attempt 2 never landed).
  const h4 = mk("ak-6b");
  await h4.adopted([spawnEntryFor("ak-6b", a6b)]);
  const s4 = stepCtx(T2, { attempt: 1, askToken: T2, deadlineAt: s3.bound.deadlineAt as number });
  const rejudged = h4.ask({ agent: a6b, schema: { estimate: "number" }, attempts: 2 } as never, s4.ctx);
  rejudged.catch(() => undefined);
  for (let i = 0; i < 100 && s4.bound.attempt !== 2; i += 1) await wait(100);
  c("the resume re-judges the recorded settle and opens attempt 2 under the same derived token",
    s4.bound.attempt === 2 && s4.bound.askToken === s3.bound.askToken
      && typeof s4.bound.refused === "string" && (s4.bound.refused as string).includes('"estimate" wants number'),
    JSON.stringify(s4.bound));
  c("attempt 2 was relayed exactly once, by the live path: the re-judging resume found its goal and told the seat nothing twice",
    relayOf(s3.bound.askToken).count === 1, relayOf(s3.bound.askToken).count);
  await answerToken(s4.bound.askToken, { estimate: 21 });
  const v2 = await withDeadline(rejudged.then((v) => v, () => undefined), 20_000, "the re-judged ask");
  c("the re-judged ask completes on attempt 2's conforming answer",
    (v2 as { estimate?: unknown } | undefined)?.estimate === 21, JSON.stringify(v2));

  // (c) the crash landed AFTER attempt 2 was bound, BEFORE its relay. The bind is where the refusal
  // is written down, so a resume that read the attempt and the deadline off the entry but not the
  // refusal re-asked the seat with no reason its last answer failed, which is the only thing the
  // re-ask has to say.
  const T3 = token("d3");
  const h5 = mk("ak-6c");
  const a6c = await spawnSeat(h5, "6c");
  const attempt2 = digestIdToken(`${T3}:ask-attempt-2`);
  const s5 = stepCtx(T3, {
    attempt: 2, askToken: attempt2, deadlineAt: Date.now() + 600_000,
    refused: 'the reply\'s "estimate" wants number',
  });
  const h6 = mk("ak-6c");
  await h6.adopted([spawnEntryFor("ak-6c", a6c)]);
  const rerelayed = h6.ask({ agent: a6c, schema: { estimate: "number" }, attempts: 2 } as never, s5.ctx);
  rerelayed.catch(() => undefined);
  for (let i = 0; i < 100 && relayOf(attempt2).count === 0; i += 1) await wait(100);
  const relay5 = relayOf(attempt2);
  c("a resume whose relay never landed re-tells the seat WITH the refusal the entry recorded",
    relay5.ask?.attempt === 2 && typeof relay5.ask?.refused === "string"
      && String(relay5.ask?.refused).includes('"estimate" wants number'),
    JSON.stringify(relay5.ask));
  await answerToken(attempt2, { estimate: 31 });
  const v3 = await withDeadline(rerelayed.then((v) => v, () => undefined), 20_000, "the re-relayed ask");
  c("and it completes on that attempt's conforming answer",
    (v3 as { estimate?: unknown } | undefined)?.estimate === 31, JSON.stringify(v3));
  // BOUNDED, and the bound is load-bearing for the GATE. Green, the re-judge's conforming answer
  // lands on the same derived token the live path armed, so this settles within a poll. Under a
  // broken re-judge nothing ever answers that pause and its deadline is the un-pumped mediated
  // hour, so a bare await here parked the whole suite behind the mutant's own wreckage: red cells
  // printed, then no summary line, and the proof graded an unfinished run as unknown.
  c("the live ask settling on the re-judge's shared answer ended within its deadline",
    await withDeadline(parked.then(() => undefined, () => undefined).then(() => true), 15_000, "the live ask settling on the re-judge's shared answer") === true);
}

// ── 7) a cancelled ask's CURRENT attempt is the pause the discharge ends ───────────────────────
{
  console.log("• 7 — the discharge ends the attempt that is actually armed");
  /** Cancel an ask in its second attempt, at that attempt's bind or once its pause is armed, and discharge it. */
  const cancelledOnce = async (when: "bound" | "armed", tag: string, T: string) => {
    const h = mk(`ak-${tag}`);
    const agent = await spawnSeat(h, tag);
    const s = stepCtx(T);
    const ctx: { bind(facts: Record<string, unknown>): Promise<void> } = s.ctx, bind = ctx.bind;
    if (when === "bound") ctx.bind = async (facts) => { await bind(facts); if (facts.attempt === 2) s.cancel("race lost"); };
    const asked = h.ask({ agent, schema: { estimate: "number" }, attempts: 2, deadline: "10m" } as never, s.ctx);
    asked.catch(() => undefined);
    for (let i = 0; i < 100 && s.bound.askToken === undefined; i += 1) await wait(100);
    await answerToken(T, { estimate: "big" }); // attempt 1 settles non-conforming; attempt 2 opens
    for (let i = 0; i < 100 && s.bound.attempt !== 2; i += 1) await wait(100);
    const second = { endpoint: EP, token: s.bound.askToken as string };
    // An attempt is bound, then relayed, then armed.
    const armed = async () => (await readCheckpointStatus(kv, second))?.value.state === "waiting";
    for (let i = 0; when === "armed" && i < 100 && !(await armed()); i += 1) await wait(100);
    const wasArmed = await armed();
    if (when === "armed") s.cancel("race lost");
    const e = await withDeadline(asked.then(() => null, (x: unknown) => x as Error), 15_000, "the cancelled ask");
    const entry = {
      kind: "ask", requestId: T, state: "pending",
      external: { attempt: 2, askToken: second.token, deadlineAt: s.bound.deadlineAt },
    } as unknown as JournalEntry;
    const discharged = await withDeadline(h.discharge([entry], "discharge").then(() => true), 20_000, "the discharge") === true;
    return {
      ended: e === null ? "resolved" : e?.name, cancelled: e instanceof Cancelled, discharged, wasArmed,
      pause: await readCheckpointSpec(kv, second), settled: await readCheckpointSettle(jsm, SPACE, second),
    };
  };
  const armed = await cancelledOnce("armed", "7", token("e")), bound = await cancelledOnce("bound", "7b", token("eBound"));
  c("the cancelled await ends Cancelled within one poll, and the discharge ends within its deadline",
    [armed, bound].every((x) => x.cancelled && x.discharged), JSON.stringify({ armed, bound }));
  c("the discharge settled the CURRENT attempt's pause, so its timer cannot fire into the run",
    armed.wasArmed && armed.settled !== undefined, armed.wasArmed ? armed.settled : "attempt 2's pause was not armed within ten seconds");
  c("an attempt cancelled between its bind and its arm has no pause, so no timer either",
    !bound.wasArmed && bound.pause === undefined && bound.settled === undefined, JSON.stringify(bound));
}

// ── 8) the adoption re-arm inventory addresses the attempt in flight ───────────────────────────
{
  console.log("• 8 — outstandingPauseTokens reads the current attempt off the entry");
  const bare = { kind: "ask", requestId: token("f"), state: "pending" } as unknown as JournalEntry;
  const attempt2 = digestIdToken(`${token("f")}:ask-attempt-2`);
  const bound = {
    kind: "ask", requestId: token("f"), state: "pending",
    external: { attempt: 2, askToken: attempt2, deadlineAt: 1 },
  } as unknown as JournalEntry;
  c("a crash before the first bind re-arms attempt 1, the request id itself",
    outstandingPauseTokens([bare]).join() === token("f"), outstandingPauseTokens([bare]));
  c("a bound entry re-arms the CURRENT attempt's derived token",
    outstandingPauseTokens([bound]).join() === attempt2, outstandingPauseTokens([bound]));
}

// ── 9) an ask addresses an agent this run spawned: anything else refuses before a pause exists ─
{
  console.log("• 9 — an ask outside the run's roster refuses loudly, with nothing bound, armed or relayed");
  const h = mk("ak-9");
  const s = stepCtx(token("g"));
  const before = turnInvokes.length;
  const got = await withDeadline(safe(h.ask({ agent: { agent: `ghost#${"g".repeat(26)}`, persona: "dev" }, schema: { estimate: "number" } } as never, s.ctx)), 10_000, "the roster refusal");
  c("the refusal names the roster and reaches no endpoint",
    (got as { threw?: boolean })?.threw === true && String((got as { message?: string })?.message).includes("roster") && turnInvokes.length === before,
    JSON.stringify(got));
  c("nothing was bound: no attempt opened for an agent the run cannot tell", Object.keys(s.bound).length === 0, JSON.stringify(s.bound));
}

// ── 10) a seat the endpoint reports gone at the relay's accept is the agent-down L4002 ────────
{
  console.log("• 10 — the relay refused as expired: the agent is down, L4002");
  const h = mk("ak-10");
  const a10 = await spawnSeat(h, "10");
  refuseNextTurn = new EpEnvelopeError("expired", `the target incarnation ${a10.agent} is gone from presence`);
  const got = await withDeadline(safe(h.ask({ agent: a10, schema: { estimate: "number" } } as never, stepCtx(token("h")).ctx)), 15_000, "the gone-seat ask");
  c("the ask fails as the catchable agent-down L4002, carrying the endpoint's reason",
    (got as { code?: string })?.code === "L4002" && String((got as { message?: string })?.message).includes("gone from presence"),
    JSON.stringify(got));
}

// ── 11) an escalated checkpoint is addressed, and an addressee that is a seat is TOLD ─────────
//
// The reference says `escalate` "mints exactly one further checkpoint addressed to `to`". The
// handler dropped `to` and `prompt` on the floor: the second mint was a pause identical to the
// first, the addressee learned nothing, and everything durable held the input HASH, so whoever
// was expected to answer had a token and no question. The relay is the ask's, because it is the
// same act — one turn on the seat, carrying what is asked and the token to answer under.
{
  console.log("• 11 — an escalation addressed to a seat is relayed with its question");
  const h = mk("ak-11");
  const seat11 = await spawnSeat(h, "11");
  const name11 = seat11.agent.split("#")[0] as string;
  const before = turnInvokes.length;
  const k = stepCtx(token("i"), undefined, 1, "checkpoint");
  const parked = h.checkpoint({ prompt: "Ship it?", timeout: "1h", onExpiry: "proceed", to: name11 } as never, k.ctx)
    .then(() => "settled", (e: unknown) => `threw: ${(e as Error).message}`);
  let relayed: { goalId: string; payload: string } | undefined;
  for (let i = 0; i < 100 && relayed === undefined; i += 1) {
    relayed = turnInvokes.slice(before)[0];
    if (relayed === undefined) await wait(100);
  }
  const body = relayed === undefined ? undefined : JSON.parse(relayed.payload) as {
    step?: string; checkpoint?: { token?: string; prompt?: string; escalatedTo?: string; deadlineAt?: number };
  };
  c("the escalation reaches the seat as a turn under the pause's own token",
    relayed?.goalId === token("i") && body?.checkpoint?.token === token("i"), JSON.stringify(body)?.slice(0, 200));
  c("carrying the question, the addressee and the step to answer at",
    body?.checkpoint?.prompt === "Ship it?" && body?.checkpoint?.escalatedTo === name11
      && body?.step === "/checkpoint:size#0", JSON.stringify(body)?.slice(0, 200));
  c("and the entry itself records what it asks, so the operator surface can show it",
    k.bound.asks === "Ship it?" && k.bound.addressee === name11, JSON.stringify(k.bound));
  k.cancel("the cell has what it came for");
  c("the escalated pause ended within its deadline",
    await withDeadline(parked.then(() => true), 15_000, "the escalated pause") === true);

  // THE PAUSE OUTLIVES ITS ADDRESSEE. A seat the endpoint reports gone at the relay's accept is the
  // same case as a person: nobody is told, and the pause stands answerable from anywhere. The
  // relay used to raise L4002 out of the checkpoint, failing a step the reference gives no failure
  // for, and it did so AFTER arming the pause, so the timer fired into a failed step.
  const before3 = turnInvokes.length;
  refuseNextTurn = new EpEnvelopeError("expired", `the target incarnation ${seat11.agent} is gone from presence`);
  const said: string[] = [];
  const realErr = console.error;
  console.error = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
  const k3 = stepCtx(token("i3"), undefined, 1, "checkpoint");
  const parked3 = h.checkpoint({ prompt: "Still ship it?", timeout: "1h", onExpiry: "proceed", to: name11 } as never, k3.ctx)
    .then(() => "settled", (e: unknown) => `threw: ${(e as Error).message}`);
  await wait(1_000);
  console.error = realErr;
  const early3 = await Promise.race([parked3, Promise.resolve("parked")]);
  const armed3 = await readCheckpointStatus(kv, { endpoint: EP, token: token("i3") });
  c("an escalation whose seat is gone at the relay is TOLD to nobody and the pause stands, armed and answerable from anywhere",
    early3 === "parked" && turnInvokes.length === before3 + 1 && armed3?.value.state === "waiting"
      && said.some((l) => l.includes("could not be told") && l.includes(name11)),
    JSON.stringify({ early3, relays: turnInvokes.length - before3, state: armed3?.value.state, said: said.join(" | ").slice(0, 160) }));
  k3.cancel("the cell has what it came for");
  c("the unreachable-addressee pause ended within its deadline",
    await withDeadline(parked3.then(() => true), 15_000, "the unreachable-addressee pause") === true);

  // TOLD BEFORE ARMED. A refusal that is not "the seat is gone" is this endpoint's and is not
  // tolerated: the step fails. Relayed after the arm, that failure left a waiting pause the
  // discharge never walks (it only walks cancelled losers), so its timer fired into a failed step.
  refuseNextTurn = new EpEnvelopeError("permission-denied", "this caller may not address that seat");
  const k4 = stepCtx(token("i4"), undefined, 1, "checkpoint");
  const refused4 = await withDeadline(safe(h.checkpoint({ prompt: "Ship it?", timeout: "1h", onExpiry: "proceed", to: name11 } as never, k4.ctx)), 15_000, "the refused escalation");
  const armed4 = await readCheckpointStatus(kv, { endpoint: EP, token: token("i4") });
  c("a relay the endpoint refuses outright fails the step with NOTHING armed behind it",
    (refused4 as { threw?: boolean })?.threw === true && String((refused4 as { message?: string })?.message).includes("refused") && armed4 === undefined,
    JSON.stringify({ refused4, state: armed4?.value.state }));

  // ONE DEADLINE PER ATTEMPT. A resumed attempt is handed the deadline it bound and a clock that
  // has moved on; `arm` attaches to the recorded pause either way, so the place a recomputed
  // instant showed was the relay: the seat's hold denied at now+timeout, the pause at the record.
  const recordedAt = Date.now() + 120_000;
  const k5 = stepCtx(token("i5"), { attempt: 1, asks: "Ship it?", addressee: name11, deadlineAt: recordedAt }, 1, "checkpoint");
  const before5 = turnInvokes.length;
  const parked5 = h.checkpoint({ prompt: "Ship it?", timeout: "1h", onExpiry: "proceed", to: name11 } as never, k5.ctx)
    .then(() => "settled", (e: unknown) => `threw: ${(e as Error).message}`);
  for (let i = 0; i < 100 && turnInvokes.length === before5; i += 1) await wait(100);
  const relay5 = turnInvokes[before5];
  c("a resumed escalation relays the RECORDED deadline, so the seat's hold and the pause deny at one instant",
    relay5 !== undefined && relay5.deadlineAt === recordedAt && Object.keys(k5.bound).length === 0,
    JSON.stringify({ deadlineAt: relay5?.deadlineAt, expected: recordedAt, rebound: k5.bound }));
  k5.cancel("the cell has what it came for");
  c("the resumed escalation ended within its deadline",
    await withDeadline(parked5.then(() => true), 15_000, "the resumed escalation") === true);

  // A `to` that is not a seat of this run is a PERSON. The reference allows it (`to` is a name,
  // not a handle), the pause is answerable from anywhere by design, and its addressee is on the
  // entry: what must not happen is a relay to a seat nobody spawned.
  const before2 = turnInvokes.length;
  const k2 = stepCtx(token("j"), undefined, 1, "checkpoint");
  const parked2 = h.checkpoint({ prompt: "Sign off?", timeout: "1h", onExpiry: "proceed", to: "david" } as never, k2.ctx)
    .then(() => "settled", (e: unknown) => `threw: ${(e as Error).message}`);
  await wait(1_000);
  // STILL PARKED is half the claim. Skipping the relay by throwing on the missing coordinates also
  // leaves `turnInvokes` untouched — but it ends the pause as a crash instead of leaving it the
  // durable, answerable-from-anywhere checkpoint it is, so the cell reads the promise's state at
  // the one-second mark too: an escalation to a person parks; it does not throw.
  const early = await Promise.race([parked2, Promise.resolve("parked")]);
  c("an escalation addressed to someone who is not a seat relays to nobody, stays parked, and still records who it names",
    early === "parked" && turnInvokes.length === before2 && k2.bound.asks === "Sign off?" && k2.bound.addressee === "david",
    JSON.stringify({ early, relays: turnInvokes.length - before2, bound: k2.bound }));
  k2.cancel("the cell has what it came for");
  c("the unaddressed pause ended within its deadline",
    await withDeadline(parked2.then(() => true), 15_000, "the unaddressed pause") === true);
}

{
  console.log("• 12 — fresh relays refuse a sleeping addressee without submitting a turn");
  const h = mk("ak-12");
  const seat = await spawnSeat(h, "12");
  const alloc = allocations.find((a) => `${a.name}#${a.uid}` === seat.agent);
  if (alloc === undefined) throw new Error(`no allocation for ${seat.agent}`);
  const sleepAt = new Date("2026-11-29T10:00:00.000Z");
  const sleep = () => putPresence(alloc.name, alloc.uid, `${alloc.owner}.${alloc.actor}`, { at: sleepAt.getTime() });
  const notice = `${alloc.name} is asleep since ${sleepAt.toISOString()}. Ask the Manager that holds it to wake it.`;

  await sleep();
  const ask = stepCtx(token("sleepAsk"));
  const asked = safe(h.ask({ agent: seat, schema: { estimate: "number" }, deadline: "1m" } as never, ask.ctx));
  const refused = await withDeadline(asked, 3_000, "the fresh ask to a sleeper") as { code?: string; kind?: string; message?: string } | undefined;
  const askPause = await readCheckpointStatus(kv, { endpoint: EP, token: token("sleepAsk") });
  c("the fresh ask refuses sleep before its deadline without submitting a goal or arming a pause",
    refused?.code === "L4030" && refused.kind === "ask" && refused.message === notice && askPause === undefined
      && !turnInvokes.some(({ goalId }) => goalId === token("sleepAsk")), JSON.stringify(refused));
  ask.cancel("the cell has what it came for");
  await withDeadline(asked, 15_000, "ask cleanup");

  await sleep();
  const checkpoint = stepCtx(token("sleepEscalation"), undefined, 1, "checkpoint");
  const said: string[] = [];
  const realErr = console.error;
  console.error = (...args: unknown[]) => { said.push(args.map(String).join(" ")); };
  const escalation = safe(h.checkpoint({ prompt: "Ship it?", timeout: "1h", onExpiry: "proceed", to: alloc.name } as never, checkpoint.ctx));
  const ref = { endpoint: EP, token: token("sleepEscalation") };
  try {
    for (let i = 0; i < 30 && (await readCheckpointStatus(kv, ref))?.value.state !== "waiting"; i += 1) await wait(100);
    const armed = await readCheckpointStatus(kv, ref);
    c("a sleeping escalation addressee receives no goal and the warning leaves the durable pause answerable",
      armed?.value.state === "waiting" && said.some((line) => line.includes(notice) && line.includes("answerable from anywhere"))
        && !turnInvokes.some(({ goalId }) => goalId === ref.token), JSON.stringify({ state: armed?.value.state, said }));
  } finally {
    console.error = realErr;
    checkpoint.cancel("the cell has what it came for");
    await withDeadline(escalation, 15_000, "escalation cleanup");
  }
}

{
  console.log("• 13 — an ask that is cancelled and falls due while it is told to its agent ends as cancelled");
  const h = mk("ak-13");
  const seat = await spawnSeat(h, "13");
  const step = stepCtx(token("dueAndCancelled"));
  nextTurnTakesMs = 1_800;
  const asked = safe(h.ask({ agent: seat, schema: { estimate: "number" }, deadline: "1s" } as never, step.ctx));
  await wait(500);
  step.cancel("a race decided against this branch");
  const got = await withDeadline(asked, 15_000, "the cancelled ask") as { name?: string; code?: string } | undefined;
  c("the ask unwinds as Cancelled, not as its own deadline",
    got?.name === "Cancelled" && turnInvokes.some(({ goalId }) => goalId === token("dueAndCancelled")), JSON.stringify(got));
  c("and the agent is no longer asked: its relay is withdrawn before the ask ends", withdrawn.get(token("dueAndCancelled")) === "cancelled", [...withdrawn]);
}

{
  console.log("• 14 — a relay on record stands, also when the Manager says that the agent is asleep");
  const h = mk("ak-14");
  const seat = await spawnSeat(h, "14");
  refuseLandedTurn = new EpEnvelopeError("failed-precondition", "the agent is asleep", [{ kind: AGENT_ASLEEP_DETAIL, code: AGENT_ASLEEP_CODE }], "not-executed");
  const ask = stepCtx(token("landedAsk"));
  const asked = safe(h.ask({ agent: seat, schema: { estimate: "number" }, deadline: "1m" } as never, ask.ctx));
  const ref = { endpoint: EP, token: token("landedAsk") };
  const armed = async () => (await readCheckpointStatus(kv, ref))?.value.state === "waiting";
  for (let i = 0; i < 30 && !(await armed()); i += 1) await wait(100);
  c("the ask goes on waiting for its answer", refuseLandedTurn === undefined && await armed(),
    JSON.stringify(await Promise.race([asked, wait(100)])));
  ask.cancel("the cell has what it came for");
  await withDeadline(asked, 15_000, "ask cleanup");
}

{
  console.log("• 15 — a question reaches its agent in a space with four Managers, three of which do not run it");
  const h = mk("ak-15");
  const seat = await spawnSeat(h, "15");
  let siblingRuns = 0;
  const siblings: Array<{ stop: () => Promise<unknown> }> = [];
  // One after the other: two registrations of one endpoint at the same moment refuse each other.
  for (const tag of ["x", "y", "w"]) {
    const at = { endpoint: EP, instanceId: tag.repeat(26) };
    await provisionEndpointGateOpen(authKv, { ...at, principal: "local.mgr" });
    await registerServiceInstance(kv, {
      space: SPACE, spec: { endpoint: EP, owner: "local", clusterDigests: [CLOSURE_DIGEST], protocol: { v: 1 } },
      instanceId: at.instanceId, registrant: { owner: "local" }, authority, readClusterArtifact,
      barrier: endpointRegistrationBarrier(authKv, SPACE, { ...at, opId: at.instanceId }),
    });
    const epoch = (await serveIssuanceGateKv(authKv, SPACE, at).observe())!.processEpoch;
    const siblingGrant = await authorizeServeGrant(kv, {
      space: SPACE, ...at, epoch, holder: { owner: "local" }, authority, readProcessEpoch: () => epoch, readClusterArtifact,
    });
    siblings.push(serveEndpoint(nc, SPACE, siblingGrant, defs.map((d) => ({ ...d, handler: () => {
      siblingRuns += 1;
      throw new EpEnvelopeError("internal", "a Manager without the agent ran a command");
    } })), { public: true }, { resolveTarget: () => undefined }));
  }
  await nc.flush();
  const ask = (tok: string, deadline = "1m") => safe(h.ask({ agent: seat, schema: { estimate: "number" }, deadline } as never, stepCtx(tok).ctx));

  const QUESTIONS = 24;
  const failed: string[] = [];
  for (let i = 0; i < QUESTIONS; i += 1) {
    const tok = token(`q15n${String(i).padStart(2, "0")}`);
    const asked = ask(tok);
    let settled = false;
    void asked.then(() => { settled = true; });
    while (!settled && !turnInvokes.some(({ goalId }) => goalId === tok)) await wait(20);
    if (!settled) await answerToken(tok, { estimate: i });
    const got = await withDeadline(asked, 30_000, `question ${i}`) as { estimate?: unknown; code?: string; message?: string } | undefined;
    if (got?.estimate !== i) failed.push(`${i}: ${got?.code ?? ""} ${got?.message?.slice(0, 90) ?? JSON.stringify(got)}`);
  }
  c(`all ${QUESTIONS} questions reach the agent and get their answer`, failed.length === 0, { failed: failed.length, first: failed[0] });
  c("and no other Manager runs anything", siblingRuns === 0, siblingRuns);

  const alloc = allocations.find((a) => `${a.name}#${a.uid}` === seat.agent);
  const key = `local.${alloc?.actor}`;
  const mapping = mappings.get(key);
  mappings.delete(key);
  const gone = await withDeadline(ask(token("q15gone")), 60_000, "the question to an agent that is gone") as { code?: string; message?: string } | undefined;
  c("an agent its own Manager no longer runs is L4002, and the error names that Manager's answer",
    gone?.code === "L4002" && gone.message?.includes(`down on the manager that started it, ${MGR_IID}`) === true, JSON.stringify(gone));

  if (mapping !== undefined) mappings.set(key, mapping);
  await serve.stop();
  await nc.flush();
  const before = Date.now();
  const away = await withDeadline(ask(token("q15away")), 60_000, "the question while the Manager is away") as { code?: string; message?: string } | undefined;
  c("an agent whose Manager does not answer is L4002, and the error names the Manager that is silent",
    away?.code === "L4002" && away.message?.includes(`the manager that started it, ${MGR_IID}, did not answer`) === true, JSON.stringify(away));
  c("and that takes less than half a minute", Date.now() - before < 30_000, Date.now() - before);
  await Promise.allSettled(siblings.map((s) => s.stop()));
}

await Promise.allSettled(terminals);
await serve.stop().catch(() => { /* teardown */ });
const EXPECTED_CELLS = 64;
const ran = ok + fail;
console.log(`mesh-ask.smoke: ${ok} passed, ${fail} failed`);
if (ran !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE — ran ${ran} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  await nc.close();
  done();
  process.exit(1);
}
await nc.close();
done();
process.exit(fail === 0 ? 0 : 1);
