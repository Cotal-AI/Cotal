/**
 * Live real-broker verification for Slice 3 active-workflow handover (`C6c4b`, `C6c6`, `C6c10`, `C6c14-live`, `C6c15-live`).
 *
 * Runs real `Manager.prototype` handover methods, `parentGenerationHandler`, `RunHosting`,
 * `WorkflowHandoverGate`, `createRunEffectHost`, `createRunScopeAuthority`, `RunJournalStore`,
 * and `PauseToken` against a real authenticated `nats-server` owned through `@cotal-ai/smoke-kit`.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, headers, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import {
  activateRun,
  admissionBucket,
  chatSubject,
  createRunAdmission,
  createSpaceAuth,
  eptStreamName,
  eptSubject,
  isReachable,
  mintCreds,
  newIdentity,
  newTakeoverId,
  openRecordsBucket,
  readCheckpointStatus,
  readRunAdmission,
  readRunNotice,
  readRunRecord,
  recordCheckpointAnswer,
  replayRunJournal,
  resumeCheckpoint,
  runDriverCaller,
  runNoticeId,
  serverConfig,
  setupSpaceStreams,
  standaloneConnectOpts,
  startTimerWriter,
  type IssuedSubjectPermissions,
  type RunAdmission,
  type RunHostDrive,
  type RunHostPlanes,
  type TimerWriterHandle,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { EffectContext, JournalEntry, StepKey } from "../../packages/lang/src/index.js";
import { requestId } from "../../packages/lang/src/keys.js";
import { createRunEffectHost } from "../../implementations/runtime/src/run-effect-host.js";
import { cotalLangRunHost } from "../../implementations/runtime/src/run-host.js";
import { PauseToken } from "../../implementations/runtime/src/run-driver.js";
import { RunJournalStore } from "../../implementations/runtime/src/journal-store.js";
import { createRunScopeAuthority } from "../../implementations/runtime/src/run-scope-authority.js";
import { RunHosting } from "../../implementations/manager/src/run-hosting.js";
import { Manager } from "../../implementations/manager/src/manager.js";
import { parentGenerationHandler } from "../../implementations/manager/src/parent-generation.js";
import { Journal, RunReleased, boundTimeoutLabel, digest, makeCancelSignal, withBound } from "./_custodied-workflow-harness.js";

if (process.platform !== "linux") skipSuite("daemon-manager-move-workflow-live: Linux only");

const SPACE = "wfmove";
const ENDPOINT = "manager";
const INSTANCE = "i".repeat(26);
const NOTIFY_REQ = {
  agents: [{ agent: "owner1.seatA", persona: "dev" }],
  fact: { decision: "ship", outcome: "ok" },
} as const;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (pred: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> => {
  const end = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error("timed out waiting for live broker state");
    await wait(25);
  }
};

const { check, finish } = createSuite();
let notReached = 0;
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}wfmove-`));
const auth = await createSpaceAuth(SPACE);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], {
  stdio: "ignore",
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
});
teardownOnSignal(broker);

const conns: NatsConnection[] = [];
let timerWriter: TimerWriterHandle | undefined;
const open = async (creds: string): Promise<NatsConnection> => {
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  conns.push(nc);
  return nc;
};

try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    up = await isReachable(servers, { creds: await mintCreds(auth, newIdentity(), "probe") }).catch(() => false);
    if (!up) await wait(100);
  }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  await setupSpaceStreams({ servers, space: SPACE, creds: await mintCreds(auth, newIdentity(), "provisioner") });

  // Real delivery timer writer so broker schedules arm and fire on `ept`.
  {
    const nc = await open(await mintCreds(auth, newIdentity(), "delivery"));
    timerWriter = await startTimerWriter(nc, SPACE, { ackWaitMs: 5_000, pollMs: 1_000 });
  }

  const admitRun = async (runId: string): Promise<void> => {
    const caller = runDriverCaller(runId);
    const ceiling: IssuedSubjectPermissions = {
      publish: { allow: { mode: "patterns", patterns: [chatSubject(SPACE, caller.owner, caller.actor, "build")] }, deny: [] },
      subscribe: { allow: { mode: "patterns", patterns: [chatSubject(SPACE, "*", "*", "build")] }, deny: [] },
    };
    const admission: RunAdmission = {
      version: 1, space: SPACE, endpoint: ENDPOINT, runId, instanceId: INSTANCE, caller, ceiling,
      provenance: { kind: "operator", by: "daemon-manager-move-workflow-live.smoke", reason: "live handover proof" },
      admittedAt: Date.now(),
    };
    const nc = await open(await mintCreds(auth, newIdentity(), "run-admitter", { runAdmitter: { endpoint: ENDPOINT, runId } }));
    try {
      const js = jetstream(nc);
      const createOnly = {
        create: async (key: string, data: Uint8Array) => {
          const h = headers();
          h.set("Nats-Expected-Last-Subject-Sequence", "0");
          return (await js.publish(`$KV.${admissionBucket(SPACE)}.${key}`, data, { headers: h })).seq;
        },
      } as unknown as Parameters<typeof createRunAdmission>[0];
      await createRunAdmission(createOnly, admission);
    } finally { await nc.drain(); }
  };

  const answerCheckpointLive = async (token: string, answerId: string, value: unknown, holder: { id: string; lifecycleUid: string }) => {
    const nc = await open(await mintCreds(auth, newIdentity(), "run-operator", {
      runOperator: { endpoint: ENDPOINT, takeoverId: newTakeoverId(), answers: { token } },
    }));
    try {
      const kv = await openRecordsBucket(nc, SPACE);
      const js = jetstream(nc);
      const jsm = await jetstreamManager(nc);
      const now = Date.now();
      await recordCheckpointAnswer(kv, ENDPOINT, { v: 1, token, answerId, value, by: "owner1.cli", at: now });
      return await resumeCheckpoint(kv, js, jsm, SPACE, { ref: { endpoint: ENDPOINT, token }, presenter: holder, now, answerId });
    } finally { await nc.drain(); }
  };

  const openGeneration = async (runId: string, holderId: string, epoch: number, expect: "new" | "existing") => {
    const takeoverId = newTakeoverId();
    const holder = { id: holderId, lifecycleUid: `u_wfmove_${epoch}` };
    const pin = { endpoint: ENDPOINT, runId, takeoverId, instanceId: INSTANCE, epoch };
    const drvNc = await open(await mintCreds(auth, newIdentity(), "run-driver", { runDriver: pin }));
    const medNc = await open(await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: pin }));
    const drvJs = jetstream(drvNc);
    const drvJsm = await jetstreamManager(drvNc);
    const appender = await activateRun(drvJs, drvJsm, {
      space: SPACE, runId, holder: holderId, fencingToken: epoch, epoch, takeoverId, at: Date.now(), expect,
    });
    const journal = new Journal({ run: runId, entries: appender.steps() as JournalEntry[], store: new RunJournalStore(appender) });
    const hostPlanes: RunHostPlanes = {
      space: SPACE, nc: medNc, js: jetstream(medNc), jsm: await jetstreamManager(medNc), kv: await openRecordsBucket(medNc, SPACE),
    };
    const authority = createRunScopeAuthority(hostPlanes, runId, { holder: holderId, epoch, fencingToken: epoch, takeoverId });
    const pause = new PauseToken();
    const effectHost = createRunEffectHost(
      hostPlanes,
      { space: SPACE, endpoint: ENDPOINT, runId, caller: runDriverCaller(runId), instanceId: INSTANCE, epoch, holder, defaultCheckpointTimeout: "1h" },
      authority,
      () => readRunAdmission(hostPlanes.jsm, SPACE, ENDPOINT, runId),
      undefined,
      pause,
    );
    const drive: RunHostDrive = {
      done: new Promise(() => {}),
      release: (reason: string) => { pause.pause(reason); effectHost.gateEffects(false); },
      releaseForHandover: (reason: string, attemptId: string) => {
        if (!effectHost.releaseForHandover(reason, attemptId)) return false;
        pause.handOver(reason);
        return true;
      },
      handoverArmedAttempt: () => effectHost.handoverArmedAttempt(),
      cancel: () => { effectHost.gateEffects(false); },
      effectInFlight: () => effectHost.effectInFlight(),
      gateEffects: (gated: boolean, attemptId?: string) => effectHost.gateEffects(gated, attemptId),
      onEffectsIdle: (fn: () => void) => effectHost.onEffectsIdle(fn),
    };
    const hosting = new RunHosting({ space: SPACE, servers, endpoint: ENDPOINT, instanceId: INSTANCE, holder, auth: undefined, log: () => {} });
    (hosting as unknown as { runs: Map<string, { runId: string; drive: RunHostDrive }> }).runs.set(runId, { runId, drive });
    const mgr = Object.create(Manager.prototype) as Manager & Record<string, unknown>;
    Object.assign(mgr, {
      runHosting: hosting, serviceAdmissionHeld: false, leaseStopping: false, maintenanceState: "active", resumeRequired: false,
      statusAndModelsComponent: { hostedSeatCount: () => 1 },
      preservationComponent: {
        releaseCustodiedSeats: async () => ({ ok: true, counts: { held: 1, notHeld: 0, noReply: 0 }, words: ["held"] as const }),
        adoptReleasedSeats: async () => {},
        preparePreservation: async (attemptId: string) => ({
          attemptId, ok: true, state: "prepared" as const,
          inventory: { version: "cotal-manager-resume/v2" as const, space: SPACE, createdAt: "2026-12-14T00:00:00.000Z", agents: [] },
          failures: [],
        }),
        abortPreservation: () => {},
      },
      awaitLifecycleDrain: async () => {},
    });
    type LiveReply = { ok?: boolean; effectInFlight?: boolean };
    const replyBox: { current?: LiveReply } = {};
    const handle = parentGenerationHandler(mgr, (raw) => {
      const frame = raw as { kind?: unknown; ok?: unknown; effectInFlight?: unknown };
      if (frame.kind === "machine-generation-result") {
        replyBox.current = { ok: typeof frame.ok === "boolean" ? frame.ok : undefined, effectInFlight: frame.effectInFlight === true };
      }
    });
    const send = async (attemptId: string, op: string): Promise<LiveReply> => {
      replyBox.current = undefined;
      await handle({ kind: "machine-generation", attemptId, op });
      return replyBox.current ?? {};
    };
    const beginStep = async (kind: StepKey["kind"], name: string, occurrence: number, input: unknown): Promise<{ ctx: EffectContext; key: StepKey }> => {
      const key: StepKey = { scope: [], kind, name, occurrence };
      const inputHash = digest(input);
      const reqId = requestId(runId, key, inputHash, 0);
      await journal.begin(key, inputHash, Date.now(), reqId);
      return {
        key,
        ctx: { key, signal: makeCancelSignal(), requestId: reqId, attempt: 0, bind: async (ext) => { await journal.bind(key, ext); } },
      };
    };
    const resumeStep = (key: StepKey): EffectContext => {
      const entry = journal.entries().find((e) => e.kind === key.kind && e.name === key.name && e.occurrence === key.occurrence)!;
      return {
        key, signal: makeCancelSignal(), requestId: entry.requestId!, attempt: entry.attempt ?? 0,
        ...(entry.external !== undefined ? { resume: entry.external } : {}),
        bind: async (ext) => { await journal.bind(key, ext); },
      };
    };
    return { holder, hostPlanes, pause, effectHost, hosting, mgr, send, beginStep, resumeStep };
  };

  // C6c4b (live nats-server): effect due between hold-service and release-custody never writes on old generation and writes once on new generation.
  {
    const runId = "run-c6c4b000000000000000000000000001";
    await admitRun(runId);
    const g1 = await openGeneration(runId, "mgr-1", 1, "new");
    try {
      const step = await g1.beginStep("notify", "c6c4b", 0, { step: "c6c4b" });
      const noticeId = runNoticeId(step.ctx.requestId, "owner1.seatA");
      const held = await g1.send("att-c6c4b", "hold-service");
      const late = g1.effectHost.notify(NOTIFY_REQ, step.ctx).then(() => undefined, (err) => err);
      await wait(50);
      const beforeRelease = await readRunNotice(g1.hostPlanes.kv, ENDPOINT, runId, "owner1.seatA", noticeId);
      const released = await g1.send("att-c6c4b", "release-custody");
      const lateErr = await late;
      const afterOldRelease = await readRunNotice(g1.hostPlanes.kv, ENDPOINT, runId, "owner1.seatA", noticeId);
      const g2 = await openGeneration(runId, "mgr-2", 2, "existing");
      try {
        await g2.effectHost.notify(NOTIFY_REQ, g2.resumeStep(step.key));
        const afterNew = await readRunNotice(g2.hostPlanes.kv, ENDPOINT, runId, "owner1.seatA", noticeId);
        check(
          "C6c4b-live effect-due-between-hold-and-release-runs-once-on-new",
          held.ok === true &&
            released.ok === true &&
            beforeRelease === undefined &&
            afterOldRelease === undefined &&
            lateErr instanceof RunReleased &&
            afterNew?.spec.fact.decision === "ship",
          { held, released, beforeRelease: !!beforeRelease, afterOldRelease: !!afterOldRelease, lateReleased: lateErr instanceof RunReleased, afterNew: afterNew?.spec.fact.decision },
        );
      } finally { g2.hosting.disarmWorkflowGate(); }
    } finally { g1.hosting.disarmWorkflowGate(); }
  }

  // C6c6 (live nats-server): effect due right after arm-workflow-gate parks before authority/handler and writes once on new generation.
  {
    const runId = "run-c6c60000000000000000000000000002";
    await admitRun(runId);
    const g1 = await openGeneration(runId, "mgr-1", 1, "new");
    try {
      const step = await g1.beginStep("notify", "c6c6", 0, { step: "c6c6" });
      const noticeId = runNoticeId(step.ctx.requestId, "owner1.seatA");
      const armed = await g1.send("att-c6c6", "arm-workflow-gate");
      const gated = g1.effectHost.notify(NOTIFY_REQ, step.ctx).then(() => undefined, (err) => err);
      await wait(50);
      const whileGated = await readRunNotice(g1.hostPlanes.kv, ENDPOINT, runId, "owner1.seatA", noticeId);
      const inFlightWhileGated = g1.mgr.hostedWorkflowEffectInFlight();
      const held = await g1.send("att-c6c6", "hold-service");
      const released = await g1.send("att-c6c6", "release-custody");
      const gatedErr = await gated;
      const beforeGen2 = await readRunNotice(g1.hostPlanes.kv, ENDPOINT, runId, "owner1.seatA", noticeId);
      const g2 = await openGeneration(runId, "mgr-2", 2, "existing");
      try {
        await g2.effectHost.notify(NOTIFY_REQ, g2.resumeStep(step.key));
        const afterGen2 = await readRunNotice(g2.hostPlanes.kv, ENDPOINT, runId, "owner1.seatA", noticeId);
        check(
          "C6c6-live effect-due-after-gate-parked-runs-once-on-new",
          armed.ok === true &&
            held.ok === true &&
            released.ok === true &&
            whileGated === undefined &&
            !inFlightWhileGated &&
            gatedErr instanceof RunReleased &&
            beforeGen2 === undefined &&
            afterGen2?.spec.fact.decision === "ship",
          { armed, held, released, inFlightWhileGated, gatedReleased: gatedErr instanceof RunReleased, beforeGen2: !!beforeGen2, afterGen2: afterGen2?.spec.fact.decision },
        );
      } finally { g2.hosting.disarmWorkflowGate(); }
    } finally { g1.hosting.disarmWorkflowGate(); }
  }

  // C6c10 (live nats-server): post-release answer, cancel claim, and broker timer fire refused on old generation and claimed/consumed once on new generation.
  {
    const runId = "run-c6c10000000000000000000000000003";
    await admitRun(runId);
    const g1 = await openGeneration(runId, "mgr-1", 1, "new");
    try {
      const cpAns = await g1.beginStep("checkpoint", "c6c10-ans", 0, { q: "ans" });
      const cpClaim = await g1.beginStep("checkpoint", "c6c10-claim", 0, { q: "claim" });
      const claimSignal = makeCancelSignal();
      const slFire = await g1.beginStep("sleep", "c6c10-sleep", 0, { d: "1s" });

      const cpAns1 = g1.effectHost.checkpoint({ prompt: "approve?", timeout: "1h" }, cpAns.ctx).then(() => undefined, (err) => err);
      const cpClaim1 = g1.effectHost.checkpoint({ prompt: "claim?", timeout: "1h" }, { ...cpClaim.ctx, signal: claimSignal }).catch(() => "cancelled");
      const slFire1 = g1.effectHost.sleep({ duration: "1s" }, slFire.ctx).then(() => undefined, (err) => err);

      const cpState = async (token: string) => (await readCheckpointStatus(g1.hostPlanes.kv, { endpoint: ENDPOINT, token }))?.value.state;
      await waitUntil(async () =>
        !g1.mgr.hostedWorkflowEffectInFlight() &&
        (await cpState(cpAns.ctx.requestId)) === "waiting" &&
        (await cpState(cpClaim.ctx.requestId)) === "waiting" &&
        (await cpState(slFire.ctx.requestId)) === "waiting",
      );

      const armed = await g1.send("att-c6c10", "arm-workflow-gate");
      await waitUntil(() => !g1.mgr.hostedWorkflowEffectInFlight());
      const held = await g1.send("att-c6c10", "hold-service");
      const released = await g1.send("att-c6c10", "release-custody");
      if (armed.ok !== true || held.ok !== true || released.ok !== true || g1.pause.reason === undefined) {
        notReached++;
        console.log(`NOT REACHED C6c10-live reason=precondition-failed armed=${armed.ok} held=${held.ok} released=${released.ok}`);
      } else {
        claimSignal.cancel("late-cancel");
        await withBound(cpClaim1, 15_000, "cpClaim1");
        await wait(100);
        const claimStillWaiting = (await cpState(cpClaim.ctx.requestId)) === "waiting";

        await answerCheckpointLive(cpAns.ctx.requestId, "ans-live-1", "approved", g1.holder);
        await answerCheckpointLive(cpClaim.ctx.requestId, "ans-live-2", "approved-2", g1.holder);

        const cpAns1Err = await withBound(cpAns1, 15_000, "cpAns1");
        const slFire1Err = await withBound(slFire1, 15_000, "slFire1");
        const sleepStillWaitingAfterOld = (await cpState(slFire.ctx.requestId)) === "waiting";

        const g2 = await openGeneration(runId, "mgr-2", 2, "existing");
        try {
          const ans2 = await withBound(g2.effectHost.checkpoint({ prompt: "approve?", timeout: "1h" }, g2.resumeStep(cpAns.key)), 15_000, "g2.ans");
          const claim2 = await withBound(g2.effectHost.checkpoint({ prompt: "claim?", timeout: "1h" }, g2.resumeStep(cpClaim.key)), 15_000, "g2.claim");
          let sleepPhaseDone = false;
          const sleep2Promise = g2.effectHost.sleep({ duration: "1s" }, g2.resumeStep(slFire.key));
          void sleep2Promise.catch(() => {});
          const armedSubject = eptSubject(SPACE, ENDPOINT, INSTANCE, 2, slFire.ctx.requestId, "armed");
          const writerFailed = timerWriter!.done.then(
            () => { if (!sleepPhaseDone) throw new Error("timer-writer-stopped"); },
            (err) => { if (!sleepPhaseDone) throw err; },
          );
          void writerFailed.catch(() => {});
          let sleep2: null | undefined;
          try {
            await Promise.race([
              waitUntil(async () =>
                g2.hostPlanes.jsm.streams.getMessage(eptStreamName(SPACE), { last_by_subj: armedSubject }).then(() => true, () => false),
              5_000),
              writerFailed,
            ]);
            sleep2 = await withBound(Promise.race([sleep2Promise, writerFailed]), 15_000, "g2.sleep") as null;
          } finally {
            sleepPhaseDone = true;
          }
          const sleepExpiredOnNew = (await cpState(slFire.ctx.requestId)) === "expired";
          check(
            "C6c10-live post-release-answer-claim-fire-not-consumed-by-old-once-by-new",
            held.ok === true &&
              released.ok === true &&
              claimStillWaiting &&
              cpAns1Err instanceof RunReleased && cpAns1Err.pending === true &&
              slFire1Err instanceof RunReleased && slFire1Err.pending === true &&
              sleepStillWaitingAfterOld &&
              ans2.outcome === "resolved" && ans2.value === "approved" && ans2.answerId === "ans-live-1" &&
              claim2.outcome === "resolved" && claim2.value === "approved-2" && claim2.answerId === "ans-live-2" &&
              sleep2 === null &&
              sleepExpiredOnNew,
            {
              held, released, claimStillWaiting,
              oldAnsPending: cpAns1Err instanceof RunReleased && cpAns1Err.pending,
              oldFirePending: slFire1Err instanceof RunReleased && slFire1Err.pending,
              sleepStillWaitingAfterOld,
              ans2Outcome: ans2.outcome, claim2Outcome: claim2.outcome, sleepExpiredOnNew,
            },
          );
        } finally { g2.hosting.disarmWorkflowGate(); }
      }
    } catch (err) {
      const timedOut = boundTimeoutLabel(err);
      if (timedOut !== undefined) {
        check("C6c10-live post-release-answer-claim-fire-not-consumed-by-old-once-by-new", false, { timeout: timedOut });
      } else {
        notReached++;
        console.log(`NOT REACHED C6c10-live reason=${err instanceof Error ? err.message : String(err)}`);
      }
    } finally { g1.hosting.disarmWorkflowGate(); }
  }

  const openDrivenGeneration = async (
    runId: string,
    holderId: string,
    epoch: number,
    mode: "new" | "existing",
    source: string,
    gateImmediately = false,
  ) => {
    const takeoverId = newTakeoverId();
    const holder = { id: holderId, lifecycleUid: `u_wfdrive_${epoch}` };
    const pin = { endpoint: ENDPOINT, runId, takeoverId, instanceId: INSTANCE, epoch };
    const drvNc = await open(await mintCreds(auth, newIdentity(), "run-driver", { runDriver: pin }));
    const medNc = await open(await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: pin }));
    const driverPlanes: RunHostPlanes = {
      space: SPACE, nc: drvNc, js: jetstream(drvNc), jsm: await jetstreamManager(drvNc), kv: await openRecordsBucket(drvNc, SPACE),
    };
    const mediatorPlanes: RunHostPlanes = {
      space: SPACE, nc: medNc, js: jetstream(medNc), jsm: await jetstreamManager(medNc), kv: await openRecordsBucket(medNc, SPACE),
    };
    const admission = await readRunAdmission(mediatorPlanes.jsm, SPACE, ENDPOINT, runId);
    const logs: string[] = [];
    const drive = cotalLangRunHost.drive(driverPlanes, {
      mode, endpoint: ENDPOINT, runId, source,
      lease: { holder: holderId, epoch, fencingToken: epoch, takeoverId },
      holder, instanceId: INSTANCE, epoch, defaultCheckpointTimeout: "1h", admission,
      onLog: (line) => { logs.push(line); },
    }, mediatorPlanes);
    if (gateImmediately) drive.gateEffects?.(true);
    const hosting = new RunHosting({ space: SPACE, servers, endpoint: ENDPOINT, instanceId: INSTANCE, holder, auth: undefined, log: () => {} });
    (hosting as unknown as { runs: Map<string, { runId: string; drive: RunHostDrive }> }).runs.set(runId, { runId, drive });
    const mgr = Object.create(Manager.prototype) as Manager & Record<string, unknown>;
    Object.assign(mgr, {
      runHosting: hosting, serviceAdmissionHeld: false, leaseStopping: false, maintenanceState: "active", resumeRequired: false,
      statusAndModelsComponent: { hostedSeatCount: () => 1 },
      preservationComponent: {
        releaseCustodiedSeats: async () => ({ ok: true, counts: { held: 1, notHeld: 0, noReply: 0 }, words: ["held"] as const }),
        adoptReleasedSeats: async () => {},
        preparePreservation: async (attemptId: string) => ({
          attemptId, ok: true, state: "prepared" as const,
          inventory: { version: "cotal-manager-resume/v2" as const, space: SPACE, createdAt: "2026-12-14T00:00:00.000Z", agents: [] },
          failures: [],
        }),
        abortPreservation: () => {},
      },
      awaitLifecycleDrain: async () => {},
    });
    type LiveReply = { ok?: boolean; effectInFlight?: boolean };
    const replyBox: { current?: LiveReply } = {};
    const handle = parentGenerationHandler(mgr, (raw) => {
      const frame = raw as { kind?: unknown; ok?: unknown; effectInFlight?: unknown };
      if (frame.kind === "machine-generation-result") {
        replyBox.current = { ok: typeof frame.ok === "boolean" ? frame.ok : undefined, effectInFlight: frame.effectInFlight === true };
      }
    });
    const send = async (attemptId: string, op: string): Promise<LiveReply> => {
      replyBox.current = undefined;
      await handle({ kind: "machine-generation", attemptId, op });
      return replyBox.current ?? {};
    };
    const readSteps = async () => (await replayRunJournal(mediatorPlanes.js, mediatorPlanes.jsm, SPACE, runId, takeoverId))
      .records.flatMap(({ record }) => record.kind === "step" ? [record.entry as JournalEntry] : []);
    return { holder, takeoverId, mediatorPlanes, drive, hosting, mgr, send, readSteps, logs };
  };

  // C6c14-live (real v2 worker + engine/bridge.ts): parked checkpoint released by release-custody ends released with pending entry and running status, then resumes and completes on generation 2.
  {
    const runId = "run-c6c14000000000000000000000000004";
    const source = 'const a = await checkpoint("approve", "Ship it?", { timeout: "1h" });\nlog("resolved", a.value);\n';
    await admitRun(runId);
    const g1 = await openDrivenGeneration(runId, "mgr-1", 1, "new", source);
    try {
      let token: string | undefined;
      await waitUntil(async () => {
        const rec = await readRunRecord(g1.mediatorPlanes.kv, ENDPOINT, runId);
        if (rec?.status?.value.state === "failed") throw new Error("drive-failed");
        if (rec?.status?.value.state !== "running") return false;
        const steps = await g1.readSteps();
        const cp = steps.find((e) => e.kind === "checkpoint" && e.state === "pending" && e.requestId !== undefined);
        if (!cp?.requestId) return false;
        const st = await readCheckpointStatus(g1.mediatorPlanes.kv, { endpoint: ENDPOINT, token: cp.requestId });
        if (st?.value.state !== "waiting" || g1.mgr.hostedWorkflowEffectInFlight()) return false;
        token = cp.requestId;
        return true;
      });
      const armed = await g1.send("att-c6c14", "arm-workflow-gate");
      await waitUntil(() => !g1.mgr.hostedWorkflowEffectInFlight());
      const held = await g1.send("att-c6c14", "hold-service");
      const released = await g1.send("att-c6c14", "release-custody");
      if (armed.ok !== true || held.ok !== true || released.ok !== true || token === undefined) {
        notReached++;
        console.log(`NOT REACHED C6c14-live reason=precondition-failed armed=${armed.ok} held=${held.ok} released=${released.ok}`);
      } else {
        const out1 = await withBound(g1.drive.done, 15_000, "c6c14.g1.done");
        const recAfter1 = await readRunRecord(g1.mediatorPlanes.kv, ENDPOINT, runId);
        const stepsAfter1 = await g1.readSteps();
        const lastCp = stepsAfter1.findLast((e) => e.kind === "checkpoint");
        const g1Clean =
          out1.status === "released" &&
          recAfter1?.status?.value.state === "running" &&
          lastCp?.state === "pending";
        let completedOk = false;
        let out2Status: string | undefined;
        let logMatched = false;
        if (g1Clean) {
          const g2 = await openDrivenGeneration(runId, "mgr-2", 2, "existing", source);
          try {
            await answerCheckpointLive(token, "ans-c6c14", "shipped-v2", g1.holder);
            const res2 = await withBound(g2.drive.done, 15_000, "c6c14.g2.done");
            out2Status = res2.status;
            logMatched = g2.logs.some((line) => line.includes("shipped-v2"));
            completedOk = res2.status === "completed" && logMatched;
          } finally { g2.hosting.disarmWorkflowGate(); }
        }
        check(
          "C6c14-live v2-worker-parked-checkpoint-released-pending-resumes-on-gen2",
          g1Clean && completedOk,
          { out1Status: out1.status, recState: recAfter1?.status?.value.state, lastCpState: lastCp?.state, lastCpStatus: lastCp?.status, out2Status, logMatched },
        );
      }
    } catch (err) {
      const timedOut = boundTimeoutLabel(err);
      if (timedOut !== undefined) {
        check("C6c14-live v2-worker-parked-checkpoint-released-pending-resumes-on-gen2", false, { timeout: timedOut });
      } else {
        notReached++;
        console.log(`NOT REACHED C6c14-live reason=${err instanceof Error ? err.message : String(err)}`);
      }
    } finally { g1.hosting.disarmWorkflowGate(); }
  }

  // C6c15-live (real v2 worker + engine/bridge.ts): effect parked at dispatch gate (awaitGate) released by release-custody settles refused (never L5012 failed), stays running, and completes on generation 2.
  {
    const runId = "run-c6c15000000000000000000000000005";
    const source = 'const a = await checkpoint("gated", "Proceed?", { timeout: "1h" });\nlog("resolved", a.value);\n';
    await admitRun(runId);
    const g1 = await openDrivenGeneration(runId, "mgr-1", 1, "new", source, true);
    try {
      let token: string | undefined;
      await waitUntil(async () => {
        const rec = await readRunRecord(g1.mediatorPlanes.kv, ENDPOINT, runId);
        if (rec?.status?.value.state === "failed") throw new Error("drive-failed");
        if (rec?.status?.value.state !== "running") return false;
        const steps = await g1.readSteps();
        const cp = steps.find((e) => e.kind === "checkpoint" && e.state === "pending" && e.requestId !== undefined);
        if (!cp?.requestId) return false;
        token = cp.requestId;
        return true;
      });
      await wait(200);
      const mintedWhileGated = (await readCheckpointStatus(g1.mediatorPlanes.kv, { endpoint: ENDPOINT, token: token! })) !== undefined;
      const armed = await g1.send("att-c6c15", "arm-workflow-gate");
      const held = await g1.send("att-c6c15", "hold-service");
      const released = await g1.send("att-c6c15", "release-custody");
      if (armed.ok !== true || held.ok !== true || released.ok !== true || token === undefined) {
        notReached++;
        console.log(`NOT REACHED C6c15-live reason=precondition-failed armed=${armed.ok} held=${held.ok} released=${released.ok}`);
      } else {
        const out1 = await withBound(g1.drive.done, 15_000, "c6c15.g1.done");
        const recAfter1 = await readRunRecord(g1.mediatorPlanes.kv, ENDPOINT, runId);
        const stepsAfter1 = await g1.readSteps();
        const lastCp = stepsAfter1.findLast((e) => e.kind === "checkpoint");
        const g1Clean =
          !mintedWhileGated &&
          out1.status === "released" &&
          recAfter1?.status?.value.state === "running" &&
          lastCp?.state === "settled" &&
          lastCp?.status === "refused";
        let completedOk = false;
        let out2Status: string | undefined;
        let logMatched = false;
        if (g1Clean) {
          const g2 = await openDrivenGeneration(runId, "mgr-2", 2, "existing", source);
          try {
            await waitUntil(async () => (await readCheckpointStatus(g2.mediatorPlanes.kv, { endpoint: ENDPOINT, token: token! }))?.value.state === "waiting");
            await answerCheckpointLive(token, "ans-c6c15", "proceeded-v2", g2.holder);
            const res2 = await withBound(g2.drive.done, 15_000, "c6c15.g2.done");
            out2Status = res2.status;
            logMatched = g2.logs.some((line) => line.includes("proceeded-v2"));
            completedOk = res2.status === "completed" && logMatched;
          } finally { g2.hosting.disarmWorkflowGate(); }
        }
        check(
          "C6c15-live v2-worker-await-gate-released-refused-resumes-on-gen2",
          g1Clean && completedOk,
          { mintedWhileGated, out1Status: out1.status, recState: recAfter1?.status?.value.state, lastCpState: lastCp?.state, lastCpStatus: lastCp?.status, out2Status, logMatched },
        );
      }
    } catch (err) {
      const timedOut = boundTimeoutLabel(err);
      if (timedOut !== undefined) {
        check("C6c15-live v2-worker-await-gate-released-refused-resumes-on-gen2", false, { timeout: timedOut });
      } else {
        notReached++;
        console.log(`NOT REACHED C6c15-live reason=${err instanceof Error ? err.message : String(err)}`);
      }
    } finally { g1.hosting.disarmWorkflowGate(); }
  }
} finally {
  await timerWriter?.stop().catch(() => {});
  for (const nc of conns) { try { await nc.close(); } catch { /* closing */ } }
  await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true });
}

finish();
if (notReached > 0) process.exitCode = 1;
