import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  eptSubject,
  readCheckpointStatus,
  recordCheckpointAnswer,
  resumeCheckpoint,
  type RunAdmissionView,
  type RunHostDrive,
  type RunHostPlanes,
} from "@cotal-ai/core";
import type { CancelSignal, EffectContext, StepKey } from "../../packages/lang/src/index.js";
import { requestId } from "../../packages/lang/src/keys.js";
import { createRunEffectHost, type RunEffectHost } from "../../implementations/runtime/src/run-effect-host.js";
import { PauseToken } from "../../implementations/runtime/src/run-driver.js";
import { RunScopeAuthority } from "../../implementations/runtime/src/run-scope-authority.js";
import { RunHosting } from "../../implementations/manager/src/run-hosting.js";
import { Manager } from "../../implementations/manager/src/manager.js";
import { parentGenerationHandler } from "../../implementations/manager/src/parent-generation.js";
import { GenerationRefusalError, parseGenerationRefusalReason, type HostedGenerationWork } from "../daemon/manager-children.js";

const langEntry = pathToFileURL(realpathSync(new URL("../../packages/lang/dist/index.js", import.meta.url))).href;
export const { Journal, RunReleased, digest } = (await import(langEntry)) as typeof import("../../packages/lang/src/index.js");

/** Ref'd bounded wait so poll loops using unref'd timers stay alive to drain and never hang indefinitely. */
export function withBound<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout:${label}:${ms}ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export function boundTimeoutLabel(error: unknown): string | undefined {
  return error instanceof Error ? /^timeout:([^:]+):\d+ms$/.exec(error.message)?.[1] : undefined;
}

const RUN_ID = "run-11111111111111111111111111111111";
const SPACE = "demo";
const ENDPOINT = "manager";
const INSTANCE = "i".repeat(26);

interface Deferred {
  readonly promise: Promise<void>;
  readonly started: Promise<void>;
  release(): void;
  markStarted(): void;
}

function makeDeferred(): Deferred {
  let rel!: () => void;
  let start!: () => void;
  const promise = new Promise<void>((r) => { rel = r; });
  const started = new Promise<void>((r) => { start = r; });
  return { promise, started, release: () => rel(), markStarted: () => start() };
}

export function createMemoryBroker() {
  const kvStore = new Map<string, { value: Uint8Array; revision: number }>();
  const streamBySubj = new Map<string, { subject: string; data: Uint8Array; seq: number; header?: unknown }>();
  let seq = 0;
  let noticeWrites = 0;
  let settleWrites = 0;
  let pendingNoticeBlock: Deferred | undefined;
  let pendingFireBlock: Deferred | undefined;

  const toBytes = (v: unknown): Uint8Array =>
    v instanceof Uint8Array ? v : new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));

  const kv = {
    async get(key: string) {
      const row = kvStore.get(key);
      return row ? { key, value: row.value, revision: row.revision, operation: "PUT" as const } : null;
    },
    async put(key: string, value: Uint8Array | string, opts?: { previousSeq?: number }) {
      if (key.startsWith("notice.") && pendingNoticeBlock) {
        const block = pendingNoticeBlock;
        pendingNoticeBlock = undefined;
        block.markStarted();
        await block.promise;
      }
      const existing = kvStore.get(key);
      if (opts?.previousSeq === 0 && existing) {
        throw Object.assign(new Error("wrong last sequence: 0"), { code: 10071 });
      }
      const revision = (existing?.revision ?? 0) + 1;
      kvStore.set(key, { value: toBytes(value), revision });
      if (key.startsWith("notice.")) noticeWrites++;
      return revision;
    },
    async update(key: string, value: Uint8Array | string, expectedRevision: number) {
      const existing = kvStore.get(key);
      if (!existing || existing.revision !== expectedRevision) {
        throw Object.assign(new Error("wrong last sequence"), { code: 10071 });
      }
      const revision = existing.revision + 1;
      kvStore.set(key, { value: toBytes(value), revision });
      return revision;
    },
    async delete(key: string) {
      kvStore.delete(key);
    },
  };

  const js = {
    async publish(subject: string, data: Uint8Array | string, opts?: { headers?: { get?(k: string): string | undefined } }) {
      const expected = opts?.headers?.get?.("Nats-Expected-Last-Subject-Sequence");
      if (expected === "0" && streamBySubj.has(subject)) {
        throw Object.assign(new Error("wrong last sequence: 0"), { code: 10071 });
      }
      const next = ++seq;
      streamBySubj.set(subject, { subject, data: toBytes(data), seq: next, header: opts?.headers });
      if (subject.includes(".cp.") && subject.endsWith(".settle")) settleWrites++;
      return { seq: next, stream: "test", duplicate: false };
    },
  };

  const jsm = {
    streams: {
      async getMessage(_stream: string, opts: { last_by_subj: string }) {
        if (opts.last_by_subj.endsWith(".fire") && pendingFireBlock) {
          const block = pendingFireBlock;
          pendingFireBlock = undefined;
          block.markStarted();
          await block.promise;
        }
        const msg = streamBySubj.get(opts.last_by_subj);
        if (!msg) throw Object.assign(new Error("no message found"), { code: 10037 });
        return msg;
      },
    },
  };

  const nc = {
    publish() {},
    subscribe() { return (async function* () {})(); },
    isClosed() { return false; },
  };

  const planes = { space: SPACE, nc, kv, js, jsm } as unknown as RunHostPlanes;

  return {
    planes,
    get noticeWrites() { return noticeWrites; },
    get settleWrites() { return settleWrites; },
    blockNextNoticeWrite(): Deferred {
      const d = makeDeferred();
      pendingNoticeBlock = d;
      return d;
    },
    blockNextFireRead(): Deferred & { cancel(): void } {
      const d = makeDeferred();
      pendingFireBlock = d;
      return {
        ...d,
        cancel() {
          if (pendingFireBlock === d) pendingFireBlock = undefined;
          d.release();
        },
      };
    },
    async answerCheckpoint(token: string, answerId: string, value: unknown, holder: { id: string; lifecycleUid: string }) {
      const now = Date.now();
      await recordCheckpointAnswer(planes.kv, ENDPOINT, { v: 1, token, answerId, value, by: "owner1.cli", at: now });
      return await resumeCheckpoint(planes.kv, planes.js, planes.jsm, SPACE, {
        ref: { endpoint: ENDPOINT, token },
        presenter: holder,
        now,
        answerId,
      });
    },
    async checkpointState(token: string) {
      return (await readCheckpointStatus(planes.kv, { endpoint: ENDPOINT, token }))?.value.state;
    },
    async publishFire(token: string, epoch: number) {
      const subject = eptSubject(SPACE, ENDPOINT, INSTANCE, epoch, token, "fire");
      const armed = eptSubject(SPACE, ENDPOINT, INSTANCE, epoch, token, "armed");
      await js.publish(subject, JSON.stringify({ v: 1, timerId: token, generation: 1, deadline: Date.now() - 1_000 }), {
        headers: { get: (k: string) => (k === "Nats-Scheduler" ? armed : undefined) },
      });
    },
  };
}

export function makeCancelSignal(): CancelSignal & { cancel(reason: string): void } {
  let cancelled = false;
  let reason: string | undefined;
  const listeners: Array<(r: string) => void> = [];
  return {
    get cancelled() { return cancelled; },
    get reason() { return reason; },
    onCancel(fn) {
      if (cancelled) fn(reason!);
      else listeners.push(fn);
    },
    cancel(r: string) {
      if (cancelled) return;
      cancelled = true;
      reason = r;
      for (const fn of listeners.splice(0)) fn(r);
    },
  };
}

export interface RealWorkflowGen {
  readonly runId: string;
  readonly holder: { readonly id: string; readonly lifecycleUid: string };
  readonly pause: PauseToken;
  readonly effectHost: RunEffectHost;
  readonly drive: RunHostDrive;
  readonly hosting: RunHosting;
  readonly mgr: Manager;
  readonly events: Array<{ event: string; attemptId: string }>;
  readonly authorityReads: () => number;
  readonly serviceAdmissionHeld: () => boolean;
  readonly sendFrame: (frame: { kind: string; attemptId?: string; op?: string }) => Promise<{ ok?: boolean; seats?: number; runId?: string; effectInFlight?: boolean; reason?: string }>;
  readonly generationCall: (attemptId: string, op: string) => Promise<HostedGenerationWork | undefined>;
  readonly attachRun: () => void;
}

export function createRealWorkflowSystem(opts: {
  seatCount: () => number;
  onReleaseSeats?: () => Promise<{ ok: boolean; counts: { held: number; notHeld: number; noReply: number }; words: readonly ("held" | "not held" | "no reply")[] }>;
  onReclaimSeats?: () => Promise<void>;
  onBeforeHoldService?: () => Promise<void>;
  onBeforeReleaseCustody?: () => Promise<void>;
}) {
  const broker = createMemoryBroker();
  const journal = new Journal({ run: RUN_ID });
  let activeEpoch = 1;
  let activeHolder = "mgr-1";

  const admission = async (): Promise<RunAdmissionView> => ({
    admission: {
      v: 1,
      space: SPACE,
      endpoint: ENDPOINT,
      runId: RUN_ID,
      caller: { owner: "owner1", actor: "cli", uid: "uid-cli" },
      admittedAt: Date.now(),
      channels: ["*"],
    },
    revoked: undefined,
  } as unknown as RunAdmissionView);

  const beginStep = async (kind: StepKey["kind"], name: string, occurrence: number, input: unknown): Promise<{ ctx: EffectContext; key: StepKey }> => {
    const key: StepKey = { scope: [], kind, name, occurrence };
    const inputHash = digest(input);
    const reqId = requestId(RUN_ID, key, inputHash, 0);
    await journal.begin(key, inputHash, Date.now(), reqId);
    const signal = makeCancelSignal();
    const ctx: EffectContext = {
      key,
      signal,
      requestId: reqId,
      attempt: 0,
      bind: async (external) => { await journal.bind(key, external); },
    };
    return { ctx, key };
  };

  const resumeStep = (key: StepKey): EffectContext => {
    const entry = journal.entries().find((e) => e.kind === key.kind && e.name === key.name && e.occurrence === key.occurrence)!;
    return {
      key,
      signal: makeCancelSignal(),
      requestId: entry.requestId!,
      attempt: entry.attempt ?? 0,
      ...(entry.external !== undefined ? { resume: entry.external } : {}),
      bind: async (external) => { await journal.bind(key, external); },
    };
  };

  const makeGeneration = (holderId: string, epoch: number, genOpts?: { startEmpty?: boolean }): RealWorkflowGen => {
    activeHolder = holderId;
    activeEpoch = epoch;
    const holder = { id: holderId, lifecycleUid: `life-${epoch}` };
    let reads = 0;
    const authority = new RunScopeAuthority(
      RUN_ID,
      async () => {
        reads++;
        return {
          entries: journal.entries(),
          activation: {
            v: 1,
            kind: "activation",
            run: RUN_ID,
            n: epoch - 1,
            holder: activeHolder,
            epoch: activeEpoch,
            fencingToken: activeEpoch,
            at: 1_700_000_000_000,
            replayedTo: 0,
          },
        };
      },
      { holder: holderId, epoch, fencingToken: epoch },
    );
    const pause = new PauseToken();
    const effectHost = createRunEffectHost(
      broker.planes,
      { space: SPACE, endpoint: ENDPOINT, runId: RUN_ID, caller: { owner: "owner1", actor: "cli", uid: "uid-cli" }, instanceId: INSTANCE, epoch, holder, defaultCheckpointTimeout: "1h" },
      authority,
      admission,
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
    const hosting = new RunHosting({
      space: SPACE,
      servers: "nats://127.0.0.1:1",
      endpoint: ENDPOINT,
      instanceId: INSTANCE,
      holder,
      auth: undefined,
      log: () => {},
    });
    const attachRun = () => {
      (hosting as unknown as { runs: Map<string, { runId: string; drive: RunHostDrive }> }).runs.set(RUN_ID, { runId: RUN_ID, drive });
    };
    if (!genOpts?.startEmpty) attachRun();

    const mgr = Object.create(Manager.prototype) as Manager & Record<string, unknown>;
    Object.assign(mgr, {
      runHosting: hosting,
      serviceAdmissionHeld: false,
      leaseStopping: false,
      maintenanceState: "active",
      resumeRequired: false,
      statusAndModelsComponent: { hostedSeatCount: () => opts.seatCount() },
      preservationComponent: {
        releaseCustodiedSeats: async () =>
          opts.onReleaseSeats ? opts.onReleaseSeats() : { ok: true, counts: { held: opts.seatCount(), notHeld: 0, noReply: 0 }, words: [] },
        adoptReleasedSeats: async () => { await opts.onReclaimSeats?.(); },
        preparePreservation: async (attemptId: string) => ({
          attemptId,
          ok: true,
          state: "prepared" as const,
          inventory: { version: "cotal-manager-resume/v2" as const, space: SPACE, createdAt: "2026-12-14T00:00:00.000Z", agents: [] },
          failures: [],
        }),
        abortPreservation: () => {},
      },
      awaitLifecycleDrain: async () => {},
    });

    type GenReply = { ok?: boolean; seats?: number; runId?: string; effectInFlight?: boolean; reason?: string };
    const events: Array<{ event: string; attemptId: string }> = [];
    const replyBox: { current?: GenReply } = {};
    const handle = parentGenerationHandler(mgr, (raw) => {
      const frame = raw as { kind?: unknown; event?: unknown; attemptId?: unknown; ok?: unknown; seats?: unknown; runId?: unknown; effectInFlight?: unknown; reason?: unknown };
      if (frame.kind === "machine-generation-event" && typeof frame.event === "string" && typeof frame.attemptId === "string") {
        events.push({ event: frame.event, attemptId: frame.attemptId });
      } else if (frame.kind === "machine-generation-result") {
        replyBox.current = {
          ok: typeof frame.ok === "boolean" ? frame.ok : undefined,
          seats: typeof frame.seats === "number" ? frame.seats : undefined,
          runId: typeof frame.runId === "string" ? frame.runId : undefined,
          effectInFlight: typeof frame.effectInFlight === "boolean" ? frame.effectInFlight : undefined,
          reason: typeof frame.reason === "string" ? frame.reason : undefined,
        };
      }
    });

    const sendFrame = async (frame: { kind: string; attemptId?: string; op?: string }): Promise<GenReply> => {
      replyBox.current = undefined;
      await handle(frame);
      return replyBox.current ?? {};
    };

    const generationCall = async (attemptId: string, op: string): Promise<HostedGenerationWork | undefined> => {
      if (op === "hold-service") await opts.onBeforeHoldService?.();
      if (op === "release-custody") await opts.onBeforeReleaseCustody?.();
      const reply = await sendFrame({ kind: "machine-generation", attemptId, op });
      if (op === "inspect") {
        return {
          seats: reply.seats ?? 0,
          workflowsActive: !reply.ok,
          ...(reply.effectInFlight ? { workflowEffectInFlight: true } : {}),
          ...(reply.effectInFlight !== undefined ? { knowsGate: true as const } : {}),
          ...(reply.runId ? { runId: reply.runId } : {}),
        };
      }
      if (!reply.ok) {
        if (op === "hold-service" || op === "release-custody") {
          throw new GenerationRefusalError(op, parseGenerationRefusalReason(reply.reason));
        }
        throw new Error(`${op} refused`);
      }
      return undefined;
    };

    return {
      runId: RUN_ID,
      holder,
      pause,
      effectHost,
      drive,
      hosting,
      mgr,
      events,
      authorityReads: () => reads,
      serviceAdmissionHeld: () => Boolean((mgr as unknown as { serviceAdmissionHeld?: boolean }).serviceAdmissionHeld),
      sendFrame,
      generationCall,
      attachRun,
    };
  };

  return {
    broker,
    journal,
    beginStep,
    resumeStep,
    makeGeneration,
    isRunReleased: (err: unknown) => err instanceof RunReleased,
    isPendingRunReleased: (err: unknown) => err instanceof RunReleased && err.pending === true,
  };
}
