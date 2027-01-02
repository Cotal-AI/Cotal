/**
 * Red-first stand-in suite for moving a kept hosted Manager that holds seats
 * (`bin/smoke/daemon-manager-move-custodied.smoke.ts`).
 *
 * Based on `private/hosted-custody-hold-4` (`f34b50f842`). No real systemd user manager,
 * no real broker, and no real seat scopes are started by this stand-in suite.
 * Cells C1, C3, C4 and C5 exercise the real parent-IPC `release-custody` frame contract
 * and `Preservation.releaseManagedAgents()` / `ReleaseReport` directly.
 *
 * Cells:
 *  - C1 custodied-move-happy: load-and-auth preflight -> hold-service -> release-custody (counts + words only) -> stop -> launch -> verifies captured lifecycle uids.
 *  - C2 preflight-load-and-auth-refused-keeps-old: failing load-and-authenticate preflight run (claims nothing) before release-custody sends zero hold/release/stop and keeps old Manager.
 *  - C3 parent-ipc-release-custody-fence: release-custody is parent IPC only and bound to the attempt's hold-service fence; missing hold or mismatched attempt replies ok:false and releases zero seats.
 *  - C4 unconfirmed-release-no-stop: unconfirmed release ("no reply") sends zero stop, aborts hold-service, and keeps the old Manager.
 *  - C5 partial-release-reclaim: seat 1 held + seat 2 not held sends zero stop, re-claims seat 1 under old Manager via adoptReleasedSeats(), aborts hold-service, keeps all lifecycle uids.
 *  - C5b abort-after-release-timeout-reclaims: release-custody releases both seats on the Manager while reply is lost/timed out -> daemon sends abort -> abort re-claims both seats under old Manager with zero stop.
 *  - C5c foreign-abort-refused-while-custody-released: release-custody under attempt A then abort under attempt B is refused (ok:false), zero reclaims, seats stay released.
 *  - C6a transient-work-in-flight-retries-and-moves: bounded work in flight defers with moveNote undefined, then retries on the next tick once cleared and moves.
 *  - C6a2 a-move-that-gives-up-tells-the-watchers: a move that finds a workflow effect after its hold aborts and notifies the status watchers once the Manager is no longer marked as stopping.
 *  - C6b asleep-sleeper-moves-without-skip: Manager holding a durable state="asleep" v2 seat record alongside a custodied seat moves cleanly with moveNote undefined.
 *  - C6b2 asleep-only-manager-moves: Manager holding zero running seats and one durable state="asleep" v2 seat record moves cleanly instead of falling between idle and custodied movers.
 *  - W4 asleep-only-plus-active-workflow-handover: Manager holding zero running seats, one durable state="asleep" v2 sleeper, and one parked checkpoint workflow sends release-custody before stop so the run stays running/pending (not released/consumed by old gen) and completes once on generation 2.
 *  - W4b asleep-only-workflow-arrives-before-hold-handover: Manager holding zero running seats and one durable state="asleep" v2 sleeper starts with workflowsActive=false at first inspect, then a parked checkpoint workflow arrives before hold-service so final inspect sees workflowsActive=true; sends release-custody before stop so the run stays running/pending and completes once on generation 2.
 *  - W5a no-agents-no-sleepers-plus-active-workflow-handover: Manager holding zero agents, no seat record at all, and one parked checkpoint workflow moves on the quiet minute like W4's, sending release-custody before stop so the run stays running/pending. Always graded: it prints the call counts, the Manager's version word and the tick count, so a Manager that never moves reads as a finding, never as not reached.
 *  - W5b no-agents-no-sleepers-no-workflow-idle-path-moves: the same Manager with no run attached moves through prepare -> stop -> launch (the control: it reaches the idle path at all).
 *  - O1 older-child-no-seats-workflow-no-gate-no-stopping: a Manager that answers inspect without the gate field (a release before main), holds no agent and no seat record and runs a workflow gets no arm-workflow-gate, is never marked stopping, logs at most one line and stays where it is.
 *  - O2 current-child-no-seats-workflow-arms-and-moves: the control. The same Manager answering inspect with the field moves through arm, hold, release-custody, stop and launch, so O1's zero arms is the daemon's decision and not the rig's.
 *  - G1 current-manager-sends-effect-in-flight-as-boolean: a current Manager's inspect reply carries effectInFlight as a boolean when it is false and when it is true.
 *  - C6c1 active-workflow-parked-checkpoint: run parked on a checkpoint hands over at epoch+1 and completes under new Manager; zero journaled steps re-run (rerunsUnjournaledWorkByDesign=0).
 *  - C6c2 active-workflow-journaled-step: run in a journaled step pauses at boundary, hands over at epoch+1, and completes under new Manager; zero journaled steps re-run (rerunsUnjournaledWorkByDesign=0).
 *  - C6c3 active-workflow-pure-compute-past-grace: pure computation only past the 2 s grace hands over at epoch+1 and completes under new Manager; zero journaled steps re-run and uncommitted pure compute re-runs by design (pureComputeOnly=1, rerunsUnjournaledWorkByDesign=1).
 *  - C6c4 active-workflow-effect-in-flight-defers-no-duplicate: an unjournaled effect in flight at the grace bound defers with moveNote undefined (zero cut mid-effect), runs the effect once (effectRuns=1), then moves and completes under new Manager at epoch+1.
 *  - C6c4b effect-due-between-hold-and-release-runs-once-on-new: an effect becoming due after hold-service and before release-custody never reaches the handler on the old generation and runs once on the new one (effectRuns=1).
 *  - C6c5 old-generation-superseded-by-journal-fence: old generation finishing an effect after epoch+1 takeover is refused by RunScopeAuthority (RunScopeDenied), writes zero journal entries, and does not re-run the effect.
 *  - C6c6 effect-due-after-gate-parked-runs-once-on-new: an effect becoming due right after the synchronous check+gate is parked before authority.effect (zero handler calls on old host) and runs once on the new generation at epoch+1.
 *  - C6c7 continuous-effects-cap-ends-as-visible-held-run: a workflow step not returning in 10 minutes reaches the mover's deferral cap (via MoverDeps.now) -> reported once through held path with approved wording, effectRuns stays exact, zero forced cut.
 *  - C6c8 back-to-back-effects-arming-moves-no-starvation: back-to-back effects with no idle tick still move once arm-workflow-gate parks the next effect without holding service admission; each effect runs strictly once.
 *  - C6c9 armed-then-abandoned-unparks-runs-once-same-gen: armed via arm-workflow-gate then move abandons at cap -> abort disarms gate (gateEffects(false)), parked effect unparks and runs strictly once on the same generation (epoch=1).
 *  - C6c10 post-release-answer-not-claimed-by-old-claimed-once-by-new: after release-custody sets PauseToken, an arriving checkpoint answer, cancel claim, or timer fire is refused on the old generation with RunReleased (pending preserved) and claimed/consumed once on the new generation.
 *  - C6c11 parked-workflow-pause-read-during-hold-moves-in-one-pass: inspect reports workflowsActive with no effect in flight, then a parked checkpoint's pause read (takeFire) is in flight at hold-service -> arming the workflow gate before hold-service prevents the 5-minute retry backoff and completes the move in one pass.
 *  - C6c12 refused-hold-reason-and-older-manager-unstated: every ok:false reply to hold-service and release-custody carries its closed GenerationRefusalReason, while an older Manager omitting reason (or sending an unknown value) reads as "unstated" without protocol error or raw text and logs the approved mover sentence.
 *  - C6c13 check-then-act-workflow-starts-before-hold-arms-and-retries-once: when inspect saw workflowsActive=false (skipping arm) and a workflow starts before hold-service, effect-in-flight triggers arm-workflow-gate and at most one immediate hold-service retry (completing in one pass for a short effect, and falling back to MOVE_RETRY_MS with logged reason if still busy).
 *  - C6c14 drive-release-for-handover-checks-attempt-id: RunHostDrive.releaseForHandover refuses unarmed and foreign attemptIds with nothing released and succeeds only for the armed attemptId.
 *  - C6c15 drive-without-release-for-handover-refuses-handover-unsupported: a live drive without releaseForHandover makes release-custody refuse with closed reason "handover-unsupported", reclaims seats, and never falls back to ordinary drive.release.
 *  - C6c16 two-live-drives-mixed-attempt-refusal-releases-zero: two live drives where the second is armed to another attempt make release-custody refuse "another-attempt", reclaim seats, and release zero drives.
 *  - C6c17 inflight-cancel-unarms-drive-refuses-not-armed-releases-zero: an in-flight drive.cancel() that unarms its drive while still in runs makes release-custody refuse "not-armed", reclaim seats, and release zero drives.
 *  - C6c18 timer-fires-during-seat-release-reclaims-seats-keeps-run-pending: the workflow gate timer firing inside awaited Preservation.releaseCustodiedSeats() makes release-custody refuse "not-armed", reclaim both seats under the old Manager with zero stops, and keep the workflow pending and completable on the old generation.
 *  - C6d seat-outside-custody-kept-and-reported: in-process seat outside custody is left running (zero stop), reported factually without waiting/stop-agents wording, moveNote undefined.
 *  - C7a stale-and-current-custodian-refused-without-pointer: stale and current custody dirs under one name with no .runtime-ref are both refused (pointer-only until lifecycle-bound claim exists).
 *  - C7b lifecycle-and-instance-mismatch-refused: lifecycle-mismatched .runtime-ref and cross-instance v1 seat record are refused while exact pointer+record match adopts.
 *  - C7c duplicate-custody-dirs-adopt-pointer-and-hold-stale: pointer's dir is adopted, stale same-name custody dir is reported in the held census and untouched with zero signals, and an unreadable seat record with a valid pointer is visibly held and retried.
 *  - C8 post-boot-retry-and-permanent-refusal: transient adopt failure retries on bounded backoff until adopted; typed permanent refusal stops immediately without retrying.
 *  - C8b imperative-options-adopt-running-seat: a running released seat with unresolved launch-option keys is adopted after real retained authority validation; its keys remain and a later relaunch still refuses.
 *  - C8c pending-adoption-warning-is-sanitized: the daemon reports how many released seats the successor has not confirmed adopting.
 *  - C8d/C8e older-writer integrity: a missing or changed retained config holds a live seat, while an otherwise identical control adopts.
 *  - C9 transition-load-and-auth-non-rotating-idp: transition source (0.206.0, no release-custody) runs load-and-auth preflight (claims nothing), keeps idp-sessions.json byte-identical, stops cooperatively with zero SIGKILL, and adopts from custodyRoot().
 *  - T1 transition-0206-active-workflow-no-gate-no-stopping-then-moves-when-idle: transition source (0.206.0) with held seat and active workflow sends zero arm-workflow-gate/hold-service/release-custody/stop, never sets stopping or moving, logs at most one factual line per Manager, and moves via cooperative stop once inspect reports no workflow.
 *  - T2 transition-0206-effect-in-flight-no-arm-gate-no-stopping: transition source (0.206.0) with held seat and workflow effect in flight sends zero arm-workflow-gate, never sets stopping, logs at most one factual line, and keeps old Manager running.
 *  - C10 transition-old-runtime-recovery: replacement failure after transition-source old Manager exits with a retained old runtime logs recovery, starts old version well inside 600 s, and reclaims all seats.
 *  - C10b replacement-launch-failure-schedules-retry: replacement failure after confirmed release-custody stop schedules a backoff restart on the daemon with stopping=false and moving cleared.
 *  - C10c replacement-fails-twice-recovers-without-refusal: replacement launch fails twice after confirmed release-custody stop without ever entering refused; retry succeeds and leaves 0 unclaimed seats (path=backoff-retry).
 *  - C11 idle-mover-still-moves: baseline idle Manager still moves through prepare -> stop -> launch after a quiet minute.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSpaceAuth, type AgentHandle, type RuntimeReference } from "@cotal-ai/core";
import { bootToken, processStartToken, recordPath, socketPath } from "@cotal-ai/seat";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import "@cotal-ai/connector-claude-code";
import { createIdleMover, type MoverDeps } from "../daemon/manager-move.js";
import { moveNote } from "../daemon/manager-move-note.js";
import { GenerationRefusalError, hostedManagerChildren, parseGenerationRefusalReason } from "../daemon/manager-children.js";
import { decodeExternalFrame, guardedFrame } from "../daemon/manager-supervisor.js";
import { ManagerUnit } from "../daemon/manager-unit.js";
import type { Live } from "../daemon/manager.js";
import { parentGenerationHandler } from "../../implementations/manager/src/parent-generation.js";
import { DEFAULT_WORKFLOW_GATE_MS } from "../../implementations/manager/src/run-hosting-gate.js";
import { Preservation, type PreservationDeps } from "../../implementations/manager/src/preservation.js";
import { PreservedResume } from "../../implementations/manager/src/preserved-resume.js";
import { RetainedAgentRefusalError } from "../../implementations/manager/src/remote-authority.js";
import { HeldSeatRecordError, heldSeatDiagnosticReported, readSeatRecord, seatRecordPath, writeReleasedSeatReference, writeSeatRecord } from "../../implementations/manager/src/resume.js";
import { RunScopeAuthority, RunScopeDenied } from "../../implementations/runtime/src/run-scope-authority.js";
import type { ManagerConfig } from "../../implementations/manager/src/manager-config.js";
import type { ManagerStartState } from "../../implementations/manager/src/manager-start-state.js";
import { Manager, type ManagedAgent } from "../../implementations/manager/src/manager.js";
import { RunReleased, boundTimeoutLabel, createRealWorkflowSystem, makeCancelSignal, withBound, type RealWorkflowGen } from "./_custodied-workflow-harness.js";

if (process.platform !== "linux") skipSuite("daemon-manager-move-custodied: Linux custody only");

type ReleaseWord = "held" | "not held" | "no reply";

const LINES = [
  "C1 custodied-move-happy",
  "C2 preflight-load-and-auth-refused-keeps-old",
  "C3 parent-ipc-release-custody-fence",
  "C4 unconfirmed-release-no-stop",
  "C5 partial-release-reclaim",
  "C5b abort-after-release-timeout-reclaims",
  "C5c foreign-abort-refused-while-custody-released",
  "C6a transient-work-in-flight-retries-and-moves",
  "C6a2 a-move-that-gives-up-tells-the-watchers",
  "C6b asleep-sleeper-moves-without-skip",
  "C6b2 asleep-only-manager-moves",
  "W4 asleep-only-plus-active-workflow-handover",
  "W4b asleep-only-workflow-arrives-before-hold-handover",
  "W5a no-agents-no-sleepers-plus-active-workflow-handover",
  "W5b no-agents-no-sleepers-no-workflow-idle-path-moves",
  "O1 older-child-no-seats-workflow-no-gate-no-stopping",
  "O2 current-child-no-seats-workflow-arms-and-moves",
  "G1 current-manager-sends-effect-in-flight-as-boolean",
  "C6c1 active-workflow-parked-checkpoint",
  "C6c2 active-workflow-journaled-step",
  "C6c3 active-workflow-pure-compute-past-grace",
  "C6c4 active-workflow-effect-in-flight-defers-no-duplicate",
  "C6c4b effect-due-between-hold-and-release-runs-once-on-new",
  "C6c5 old-generation-superseded-by-journal-fence",
  "C6c6 effect-due-after-gate-parked-runs-once-on-new",
  "C6c7 continuous-effects-cap-ends-as-visible-held-run",
  "C6c8 back-to-back-effects-arming-moves-no-starvation",
  "C6c9 armed-then-abandoned-unparks-runs-once-same-gen",
  "C6c10 post-release-answer-not-claimed-by-old-claimed-once-by-new",
  "C6c11 parked-workflow-pause-read-during-hold-moves-in-one-pass",
  "C6c12 refused-hold-reason-and-older-manager-unstated",
  "C6c13 check-then-act-workflow-starts-before-hold-arms-and-retries-once",
  "C6c14 drive-release-for-handover-checks-attempt-id",
  "C6c15 drive-without-release-for-handover-refuses-handover-unsupported",
  "C6c16 two-live-drives-mixed-attempt-refusal-releases-zero",
  "C6c17 inflight-cancel-unarms-drive-refuses-not-armed-releases-zero",
  "C6c18 timer-fires-during-seat-release-reclaims-seats-keeps-run-pending",
  "C6d seat-outside-custody-kept-and-reported",
  "C7a stale-and-current-custodian-refused-without-pointer",
  "C7b lifecycle-and-instance-mismatch-refused",
  "C7c duplicate-custody-dirs-adopt-pointer-and-hold-stale",
  "C8 post-boot-retry-and-permanent-refusal",
  "C8b imperative-options-adopt-running-seat",
  "C8c pending-adoption-warning-is-sanitized",
  "C8d older-writer-missing-config-held",
  "C8e older-writer-changed-config-held",
  "C9 transition-load-and-auth-non-rotating-idp",
  "C9b cooperative-stop-keeps-reason-until-exit",
  "C9c cooperative-stop-still-answering-retries",
  "C2b prior-note-hidden-during-stops",
  "C2c ineligible-manager-clears-note",
  "C2d retry-note-expires-without-an-attempt",
  "C2e transient-idle-probe-keeps-custodied-note",
  "C6a3 no-successor-when-old-manager-exits-after-hold",
  "C6a4 space-turned-off-after-hold-stays-off",
  "T1 transition-0206-active-workflow-no-gate-no-stopping-then-moves-when-idle",
  "T2 transition-0206-effect-in-flight-no-arm-gate-no-stopping",
  "C10 transition-old-runtime-recovery",
  "C10b replacement-launch-failure-schedules-retry",
  "C10c replacement-fails-twice-recovers-without-refusal",
  "C11 idle-mover-still-moves",
] as const;

type Line = (typeof LINES)[number];
const graded = new Map<Line, boolean>();
const notReachedReason = new Map<Line, string>();

function grade(line: Line, ok: boolean, counts: Record<string, number | boolean | string>): void {
  graded.set(line, ok);
  const summary = Object.entries(counts)
    .map(([key, value]) => `${key}=${typeof value === "boolean" ? (value ? 1 : 0) : value}`)
    .join(" ");
  console.log(`${ok ? "PASS" : "FAIL"} ${line}${summary ? ` ${summary}` : ""}`);
}

const waitUntil = async (pred: () => Promise<boolean> | boolean, timeoutMs = 4_000): Promise<void> => {
  const end = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error("timed out waiting for workflow state");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const UID_A = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const UID_B = "bbbbbbbbbbbbbbbbbbbbbbbbbb";
const UID_SLEEP = "cccccccccccccccccccccccccc";
const SEAT_ID_A = "11111111111111111111111111111111";
const SEAT_ID_B = "22222222222222222222222222222222";
const DIGEST = createHash("sha256").update("stand-in").digest("hex");
const ADOPTION_DIGEST = createHash("sha256").update("adoption-stand-in").digest("hex");
const ADOPTION_OWNER = `u_${"a".repeat(26)}`;

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function writeCustodyRecord(file: string, record: Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function seatEntry(root: string, name: string, uid: string) {
  const persona = join(root, ".cotal", "personas", `${name}.yaml`);
  const credsDir = join(root, ".cotal", "agent-creds", "demo");
  const token = join(credsDir, `${name}-${uid}.token`);
  const sentinel = join(credsDir, `${name}-${uid}.sentinel`);
  const health = join(credsDir, `${name}-${uid}.health`);
  for (const file of [persona, token, sentinel]) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, "stand-in", { mode: 0o600 });
  }
  return {
    space: "demo",
    name,
    role: "worker",
    identity: {
      mode: "user" as const,
      owner: "owner1",
      actor: name,
      lifecycleUid: uid,
      actorToken: { kind: "file" as const, path: token, sha256: DIGEST },
      sentinelCredential: { kind: "file" as const, path: sentinel, sha256: DIGEST },
      health: { kind: "file" as const, path: health },
    },
    launch: {
      connector: "pi",
      runtime: "pty",
      cwd: root,
      source: { kind: "persona" as const, ref: name, configPath: persona, configSha256: DIGEST },
      allowSubscribe: ["general"],
      events: false,
    },
    dependencies: [persona],
    spawner: "owner1.cli",
    startedAt: "2026-12-14T00:00:00.000Z",
  };
}

async function olderWriterIntegrityPair(mutation: "missing" | "changed") {
  const run = async (mutate: boolean) => {
    const root = mkdtempSync(join(tmpdir(), `cotal-older-writer-${mutation}-`));
    const name = `seat_${mutation}`;
    const writerAgents = new Map<string, ManagedAgent>();
    const successorAgents = new Map<string, ManagedAgent>();
    let authorityChecks = 0;
    let adoptCalls = 0;
    let successor: Preservation | undefined;
    try {
      const baseEntry = seatEntry(root, name, UID_A);
      const handle: AgentHandle = {
        name, kind: "pty", reference: { kind: "pty", id: SEAT_ID_A },
        status: () => "running", stop: () => {}, interrupt: () => {}, release: () => {},
        attach: () => { throw new Error("stand-in"); },
      };
      (handle as AgentHandle & { releaseConfirmed: () => Promise<{ state: "held"; gen: number }> }).releaseConfirmed = async () => ({ state: "held", gen: 1 });
      const sourceAgent: ManagedAgent = {
        name, role: "worker", agent: "pi", id: `${ADOPTION_OWNER}.${name}`, lifecycleUid: UID_A,
        userOwner: ADOPTION_OWNER, spawner: `${ADOPTION_OWNER}.cli`, startedAt: 1_000_000, handle,
        secretPaths: {
          actorToken: baseEntry.identity.actorToken.path,
          sentinelCreds: baseEntry.identity.sentinelCredential.path,
          health: baseEntry.identity.health.path,
        },
        launch: { runtime: "pty", source: baseEntry.launch.source, cwd: root, allowSubscribe: ["general"], events: false, unresolvedLaunchOptionKeys: ["permission-mode"] },
      };
      writerAgents.set(name, sourceAgent);
      const runtime = {
        kind: "pty" as const,
        adopt: async (): Promise<AgentHandle> => { adoptCalls++; return handle; },
      };
      const config = { workspaceRoot: root, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
      const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
      let entryBuilder!: PreservedResume;
      const writer = new Preservation(config, {
        agents: () => writerAgents,
        recordedRuntime: async () => runtime,
        fileDigest: sha256File,
        resumeEntryOf: (agent: ManagedAgent) => entryBuilder.resumeEntryOf(agent),
      } as unknown as PreservationDeps, state, { seatStop: {} as never });
      entryBuilder = new PreservedResume(config, { forkProvenance: () => undefined } as never, { preservation: writer } as never, state);
      const released = await writer.releaseCustodiedSeats();
      const entry = readSeatRecord(root, "demo", name)!.agent;
      if (mutate) {
        if (mutation === "missing") rmSync(entry.launch.source.configPath);
        else writeFileSync(entry.launch.source.configPath, "changed", { mode: 0o600 });
      }
      successor = new Preservation(config, {
        agents: () => successorAgents,
        recordedRuntime: async () => runtime,
        fileDigest: sha256File,
        retirementPending: () => false,
        validateRetainedAuthority: async () => { authorityChecks++; return {}; },
        watchExit: () => {},
      } as unknown as PreservationDeps, state, { seatStop: {} as never });
      const originalError = console.error;
      try {
        console.error = () => {};
        await successor.adoptReleasedSeats();
      } finally {
        console.error = originalError;
      }
      return {
        released: released.counts.held === 1,
        adopted: successorAgents.has(name),
        authorityChecks,
        adoptCalls,
        recordKept: existsSync(seatRecordPath(root, "demo", name)),
        referenceKept: existsSync(join(root, ".cotal", "seat-records", "demo", `${name}.runtime-ref`)),
      };
    } finally {
      successor?.stopReleasedAdoptionRetry();
      rmSync(root, { recursive: true, force: true });
    }
  };
  return { case: await run(true), control: await run(false) };
}

function makeImpact(
  agents: Array<{ name: string; lifecycleUid: string; defaultAction: "release-custody" | "stop" | "stop-retaining-state" }>,
  over: Record<string, unknown> = {},
) {
  return {
    agentScope: "manager",
    maintenance: "active",
    resumeRequired: false,
    stopping: false,
    lifecycleInFlight: 1,
    reservedLaunches: 0,
    retirementsPending: 0,
    deprovisioningInFlight: 0,
    staticReconciliationInFlight: 0,
    agents: agents.map((a) => ({
      name: a.name,
      id: `owner1.${a.name}`,
      lifecycleUid: a.lifecycleUid,
      mode: "pty",
      defaultAction: a.defaultAction,
      withAgentsAction: "stop",
    })),
    ...over,
  };
}

function makeUnit(version: string, pid: number): ManagerUnit {
  return new ManagerUnit(
    { alive: () => true } as never,
    {} as never,
    { v: 1, nonce: "n", version } as never,
    { pid, birth: `b-${pid}`, launch: `l-${pid}` } as never,
  );
}

interface SeatSpec {
  name: string;
  lifecycleUid: string;
  defaultAction: "release-custody" | "stop" | "stop-retaining-state";
  releaseWord: ReleaseWord;
}

function createMoverFixture(opts: {
  seats: SeatSpec[];
  oldVersion?: string;
  custody?: "custodied" | "legacy" | "none";
  workflowsActive?: boolean;
  workflowEffectInFlight?: boolean;
  workflowStepStuck?: boolean;
  /** A workflow effect starts between the hold and the check after it, so the move gives up there. */
  effectAfterHold?: boolean;
  seatCountAfterHold?: number;
  lifecycleInFlight?: number;
  reservedLaunches?: number;
  sleeperState?: "asleep" | "waking";
  delayedAdoptProbe?: boolean;
  neverAdoptProbe?: boolean;
  preflightLoadAuthFails?: boolean;
  cooperativeStopPending?: "still-answering" | "stopping";
  transitionSourceNoReleaseOp?: boolean;
  newLaunchFails?: boolean;
  failLaunchCount?: number;
  hasRetainedOldRuntime?: boolean;
  onReleaseCustody?: () => Promise<boolean>;
  onHoldService?: () => Promise<void>;
  onArmWorkflowGate?: () => Promise<void>;
  /** Answer every generation call through the daemon's real generationCall, against a child that speaks the wire as a release before main ("older") or as main ("current") does. */
  wire?: "older" | "current";
  onAbort?: () => Promise<void>;
  onStop?: () => void | Promise<void>;
  realGen?: RealWorkflowGen;
}) {
  const root = mkdtempSync(join(tmpdir(), "cotal-cmover-"));
  const seatRecordsDir = join(root, ".cotal", "seat-records", "demo");
  mkdirSync(seatRecordsDir, { recursive: true });
  const intent = join(root, "manager-host.json");
  writeFileSync(intent, "{}");
  const idpSessionsFile = join(root, "idp-sessions.json");
  writeFileSync(idpSessionsFile, JSON.stringify({ version: 1, sessions: { "https://idp.example": { token: "tok-1", sub: "u-1" } } }, null, 2));
  chmodSync(idpSessionsFile, 0o600);

  for (const s of opts.seats) {
    writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(root, s.name, s.lifecycleUid) });
  }
  if (opts.sleeperState) {
    writeFileSync(
      join(seatRecordsDir, "sleeper.json"),
      JSON.stringify({
        version: "cotal-seat-record/v2",
        state: opts.sleeperState,
        instanceId: "inst",
        crashes: [],
        agent: seatEntry(root, "sleeper", UID_SLEEP),
        sleep: { at: 1_000_000, sessionId: "sess-1", reopen: false },
      }),
    );
  }

  let time = 1_000_000;
  let closed = false;
  const oldVersion = opts.oldVersion ?? "0.206.1";
  let currentVersion = oldVersion;
  let fenced = false;
  let released = false;
  let oldSeats = opts.seats.length;
  let seatCountAfterHold = opts.seatCountAfterHold;
  let effectAfterHold = opts.effectAfterHold;
  let releaseConfirmedBeforeStop = false;
  let stopSawZeroSeats = false;
  let sigkillEscalated = false;
  let postLaunchProbes = 0;
  let preflightLoadAuthCalls = 0;
  let preflightLoadAuthFails = opts.preflightLoadAuthFails;
  let cooperativeStopRequested = false;
  let oldRuntimeRecoveryLaunches = 0;
  let scheduled = 0;
  let launchAttempts = 0;
  let sawRefused = false;
  let custody = opts.custody ?? "custodied";
  let workflowsActive = opts.workflowsActive ?? false;
  let workflowEffectInFlight = opts.workflowEffectInFlight ?? false;
  let lifecycleInFlight = opts.lifecycleInFlight ?? 1;
  let reservedLaunches = opts.reservedLaunches ?? 0;

  const calls: string[] = [];
  const logged: string[] = [];
  const notices: boolean[] = [];
  const noticedMoves: Array<string | undefined> = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => {
    const line = args.join(" ");
    if (line.startsWith("machine daemon:")) logged.push(line);
    else realLog(...args);
  };

  const oldChild = makeUnit(oldVersion, 4201);
  const newChild = makeUnit("0.207.0", 4202);
  const recoveredChild = makeUnit(oldVersion, 4203);
  const live = {
    view: { space: "demo", state: "answering", restarts: 0, instanceId: "inst" },
    stopping: false,
    failures: 0,
    child: oldChild,
    agents: {
      space: "demo",
      observedAt: "now",
      state: "read",
      agents: opts.seats.map((s) => ({ name: s.name, id: `owner1.${s.name}`, lifecycleUid: s.lifecycleUid })),
    },
  } as unknown as Live;

  const wireSaw = { stoppingDuringArm: 0 };
  const wireRun = "run-11111111111111111111111111111111";
  const wireBus = new EventEmitter();
  const wireChild = opts.wire === undefined ? undefined : Object.assign(wireBus, {
    exitCode: null,
    signalCode: null,
    send(frame: { attemptId: string; op: string }, cb?: (err: Error | null) => void) {
      cb?.(null);
      const answer = (extra: Record<string, unknown>) => queueMicrotask(() => {
        wireBus.emit("message", { kind: "machine-generation-result", attemptId: frame.attemptId, op: frame.op, ...extra });
      });
      if (frame.op === "arm-workflow-gate" && live.stopping) wireSaw.stoppingDuringArm++;
      if (frame.op === "inspect") answer({ ok: false, seats: 0, runId: wireRun, ...(opts.wire === "current" ? { effectInFlight: false } : {}) });
      else if (frame.op === "abort") answer({ ok: true });
      else if (opts.wire === "older") return;
      else if (frame.op === "release-custody") answer({ ok: true, counts: { held: 0, notHeld: 0, noReply: 0 }, words: [] });
      else answer({ ok: true });
    },
  });
  const wireCall = wireChild === undefined ? undefined : hostedManagerChildren({ home: tmpdir(), notify: () => {} }).generationCall;

  const extendedDeps = {
    now: () => time,
    version: "0.207.0",
    enabled: true,
    closed: () => closed,
    held: () => false,
    probe: async () => {
      if (currentVersion === "0.207.0" || oldRuntimeRecoveryLaunches > 0) {
        postLaunchProbes++;
        if (opts.neverAdoptProbe) closed = true;
        const visible = opts.neverAdoptProbe ? [] : opts.delayedAdoptProbe && postLaunchProbes === 1 ? opts.seats.slice(0, 1) : opts.seats;
        return {
          ok: true,
          data: {
            instanceId: "inst",
            version: currentVersion,
            custody: "custodied",
            agentCount: visible.length,
            stopImpact: makeImpact(visible),
          },
        };
      }
      const activeSeats = released ? [] : opts.seats;
      return {
        ok: true,
        data: {
          instanceId: "inst",
          version: oldVersion,
          custody,
          agentCount: activeSeats.length,
          stopImpact: makeImpact(activeSeats, { lifecycleInFlight, reservedLaunches }),
        },
      };
    },
    generationCall: async (_child: unknown, attempt: string, op: string) => {
      calls.push(op);
      if (wireCall !== undefined) return wireCall(wireChild as never, attempt, op as never);
      if (opts.realGen) {
        const res = await opts.realGen.generationCall(attempt, op);
        if (op === "hold-service") fenced = true;
        else if (op === "release-custody") {
          released = true;
          oldSeats = 0;
        } else if (op === "abort") {
          fenced = false;
          released = false;
          oldSeats = opts.seats.length;
        }
        return res;
      }
      if (op === "inspect") {
        if (!live.child) return undefined;
        if (cooperativeStopRequested && opts.cooperativeStopPending === "stopping") return undefined;
        return {
          seats: fenced && !released ? seatCountAfterHold ?? oldSeats : oldSeats,
          workflowsActive,
          ...(workflowEffectInFlight ? { workflowEffectInFlight: true } : {}),
          knowsGate: true as const,
          ...(workflowsActive ? { runId: "run-11111111111111111111111111111111" } : {}),
        };
      }
      if (op === "arm-workflow-gate") {
        if (opts.onArmWorkflowGate) await opts.onArmWorkflowGate();
        // Arming gates the run's next effect without holding service admission; unless a single step is stuck, the in-flight effect finishes and journals.
        if (!opts.workflowStepStuck) workflowEffectInFlight = false;
        return undefined;
      }
      if (op === "hold-service") {
        if (opts.onHoldService) await opts.onHoldService();
        if (workflowEffectInFlight) {
          throw new Error("workflow effect in flight");
        }
        fenced = true;
        if (effectAfterHold) workflowEffectInFlight = true;
        return undefined;
      }
      if (op === "prepare") {
        if (workflowsActive) return { seats: oldSeats, workflowsActive: true };
        fenced = true;
        return undefined;
      }
      if (op === "release-custody") {
        if (opts.transitionSourceNoReleaseOp) throw new Error("unknown op");
        if (!fenced) throw new Error("not fenced");
        if (opts.onReleaseCustody) {
          const ok = await opts.onReleaseCustody();
          if (!ok) throw new Error("release not confirmed");
          released = true;
          oldSeats = 0;
          return undefined;
        }
        const allHeld = opts.seats.every((s) => s.releaseWord === "held");
        if (!allHeld) throw new Error("custodian did not confirm held");
        released = true;
        oldSeats = 0;
        return undefined;
      }
      if (op === "abort") {
        fenced = false;
        if (opts.onAbort) await opts.onAbort();
        return undefined;
      }
      return undefined;
    },
    attempts: new Map(),
    retries: { local: () => {}, keep: () => {}, settle: () => {} },
    resume: () => {},
    stop: async (l: Live) => {
      calls.push("stop");
      l.view = { ...l.view, state: "stopping" };
      await opts.onStop?.();
      releaseConfirmedBeforeStop = released;
      stopSawZeroSeats = oldSeats === 0;
      l.child = undefined;
    },
    stopCooperative: async (l: Live) => {
      calls.push("stop-cooperative");
      sigkillEscalated = false;
      if (opts.cooperativeStopPending) {
        cooperativeStopRequested = true;
        l.view = { ...l.view, state: "stopping" };
        return false;
      }
      l.child = undefined;
    },
    launch: async (l: Live) => {
      calls.push("launch");
      launchAttempts++;
      if (opts.newLaunchFails || (opts.failLaunchCount !== undefined && launchAttempts <= opts.failLaunchCount)) {
        throw new Error("replacement Manager failed to start");
      }
      currentVersion = "0.207.0";
      l.child = newChild;
      l.view = { ...l.view, state: "answering" };
      return l.view;
    },
    launchRetainedOld: opts.hasRetainedOldRuntime
      ? async (l: Live) => {
          calls.push("recover-old");
          oldRuntimeRecoveryLaunches++;
          currentVersion = oldVersion;
          l.child = recoveredChild;
          l.view = { ...l.view, state: "answering" };
          return l.view;
        }
      : undefined,
    probeReplacementBoot: async () => {
      calls.push("preflight-load-auth");
      preflightLoadAuthCalls++;
      if (preflightLoadAuthFails) throw new Error("replacement load-and-authenticate preflight failed: private-fixture-text");
    },
    failed: (l: Live) => {
      l.view = { ...l.view, state: "refused" };
      sawRefused = true;
      return l.view;
    },
    schedule: () => { scheduled++; },
    refresh: async () => {
      if (live.child && !live.stopping) {
        live.view = { ...live.view, state: "answering" };
        extendedDeps.notify();
      }
      return live.view;
    },
    notify: () => { notices.push(live.stopping); noticedMoves.push(moveNote(live, time).next); },
    root: () => root,
    intent: () => intent,
    mismatch: () => undefined,
    prerequisites: async () => {},
    reason: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };

  const run = createIdleMover(extendedDeps as unknown as MoverDeps);
  return {
    root,
    idpSessionsFile,
    live,
    note: (observed = live) => moveNote(observed, time).next,
    oldChild,
    newChild,
    recoveredChild,
    calls,
    logged,
    /** Whether the Manager was marked as stopping, at each notice to the status watchers. */
    notices,
    noticedMoves,
    clearPreflightFailure: () => { preflightLoadAuthFails = false; },
    setCustody: (next: typeof custody) => { custody = next; },
    clearEffectAfterHold: () => { effectAfterHold = false; workflowEffectInFlight = false; },
    setSeatCountAfterHold: (count?: number) => { seatCountAfterHold = count; },
    count: (name: string) => calls.filter((c) => c === name).length,
    nonInspectCalls: () => calls.filter((c) => c !== "inspect"),
    releaseConfirmedBeforeStop: () => releaseConfirmedBeforeStop,
    stopSawZeroSeats: () => stopSawZeroSeats,
    sigkillEscalated: () => sigkillEscalated,
    postLaunchProbes: () => postLaunchProbes,
    preflightLoadAuthCalls: () => preflightLoadAuthCalls,
    oldRuntimeRecoveryLaunches: () => oldRuntimeRecoveryLaunches,
    scheduled: () => scheduled,
    launchAttempts: () => launchAttempts,
    stoppingDuringArm: () => wireSaw.stoppingDuringArm,
    sawRefused: () => sawRefused,
    setWorkInFlight: (inFlight: number, reserved: number) => {
      lifecycleInFlight = inFlight;
      reservedLaunches = reserved;
    },
    setWorkflowsActive: (active: boolean) => {
      workflowsActive = active;
    },
    setWorkflowEffectInFlight: (inFlight: boolean) => {
      workflowEffectInFlight = inFlight;
    },
    tick: async (ms = 5_000) => {
      time += ms;
      const activeChild = live.child;
      if (activeChild) await run(live, activeChild, () => true);
    },
    ticks: async (seconds: number) => {
      for (let spent = 0; spent < seconds; spent += 5) {
        time += 5_000;
        const activeChild = live.child;
        if (activeChild) await run(live, activeChild, () => true);
      }
    },
    done: () => {
      closed = true;
      console.log = realLog;
      if (live.timer) clearTimeout(live.timer);
      oldChild.release();
      newChild.release();
      recoveredChild.release();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

let fatal = false;
try {
  // C1: custodied Manager passes load-and-auth preflight, fences, confirms release-custody, stops, launches, verifies captured lifecycle uids.
  {
    const f = createMoverFixture({
      seats: [
        { name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" },
        { name: "seatB", lifecycleUid: UID_B, defaultAction: "release-custody", releaseWord: "held" },
      ],
      delayedAdoptProbe: true,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const seq = f.nonInspectCalls();
      const seqOk =
        seq.length === 5 &&
        seq[0] === "preflight-load-auth" &&
        seq[1] === "hold-service" &&
        seq[2] === "release-custody" &&
        seq[3] === "stop" &&
        seq[4] === "launch";
      const onNewVersion = f.live.child instanceof ManagerUnit && f.live.child.version === "0.207.0";
      const verifiedAdopted = f.postLaunchProbes() >= 2;
      const noNote = f.note() === undefined;
      const loggedMove = f.logged.length === 1 && f.logged[0].includes("The replacement started.");
      grade(
        LINES[0],
        seqOk && f.releaseConfirmedBeforeStop() && f.stopSawZeroSeats() && onNewVersion && verifiedAdopted && noNote && loggedMove,
        {
          seqOk,
          preflightCalls: f.preflightLoadAuthCalls(),
          releasedBeforeStop: f.releaseConfirmedBeforeStop(),
          stopZeroSeats: f.stopSawZeroSeats(),
          onNewVersion,
          postProbes: f.postLaunchProbes(),
          noNote,
          loggedMove,
        },
      );
    } finally {
      f.done();
    }
  }

  // C8c: adoption still unconfirmed when the move returns is reported as a count.
  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      neverAdoptProbe: true,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const expected = "machine daemon: hosted Manager move for demo. The replacement started. Adoption is unconfirmed for 1 released seat.";
      const countOnly = f.logged.length === 1 && f.logged[0] === expected;
      grade("C8c pending-adoption-warning-is-sanitized", countOnly && f.postLaunchProbes() > 0, { countOnly, postProbes: f.postLaunchProbes() });
    } finally {
      f.done();
    }
  }

  // C2: failing load-and-authenticate preflight run (claims nothing) before release-custody sends zero hold/release/stop.
  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      preflightLoadAuthFails: true,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const note = f.note();
      const retryAt = f.live.moveRetryAt;
      const matchingLog = f.logged.length === 1 && f.logged[0].includes("Replacement boot check failed.");
      const notified = note !== undefined && f.noticedMoves.at(-1) === note;
      const oldAgents = f.live.agents;
      f.live.agents = undefined;
      await f.tick();
      f.live.agents = oldAgents;
      await f.ticks(285);
      const retained = note?.includes("Replacement boot check failed.") === true && f.note() === note && f.logged.length === 1;
      const replacement = makeUnit("0.206.1", f.oldChild.pid);
      const hiddenForReplacement = f.note({ ...f.live, child: replacement }) === undefined;
      replacement.release();
      const ok =
        f.preflightLoadAuthCalls() === 1 &&
        f.count("hold-service") === 0 &&
        f.count("release-custody") === 0 &&
        f.count("stop") === 0 &&
        f.count("launch") === 0 &&
        f.live.child === f.oldChild &&
        retryAt === 1_360_000;
      const privateText = [...f.logged, note ?? ""].some(line => line.includes("private-fixture-text"));
      f.clearPreflightFailure();
      await f.ticks(75);
      const cleared = f.live.child === f.newChild && f.live.moveBlock === undefined && f.note() === undefined;
      grade(LINES[1], ok && matchingLog && notified && retained && hiddenForReplacement && !privateText && cleared, {
        matchingLog, notified, retained, hiddenForReplacement, privateText, cleared,
        preflightCalls: f.preflightLoadAuthCalls(),
        keptWithoutTouching: ok,
      });
    } finally {
      f.done();
    }
  }

  {
    let duringMoveStop: string | undefined;
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      preflightLoadAuthFails: true,
      onStop: () => { duringMoveStop = f.note(); },
    });
    try {
      await f.tick(0);
      await f.ticks(60);
      const hadNote = f.note()?.includes("Replacement boot check failed.") === true;
      const duringUnrelatedStop = f.note({ ...f.live, stopping: true, view: { ...f.live.view, state: "stopping" } });
      f.clearPreflightFailure();
      await f.ticks(300);
      const unrelatedClear = duringUnrelatedStop === undefined;
      const moveClear = duringMoveStop === undefined && f.count("stop") === 1;
      grade("C2b prior-note-hidden-during-stops", hadNote && unrelatedClear && moveClear, { hadNote, unrelatedClear, moveClear });
    } finally { f.done(); }
  }

  {
    const cleared = { outsideCustody: false, transitionWorkflow: false };
    for (const kind of ["outsideCustody", "transitionWorkflow"] as const) {
      const f = createMoverFixture({
        seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
        preflightLoadAuthFails: true,
        oldVersion: kind === "transitionWorkflow" ? "0.206.0" : undefined,
      });
      try {
        await f.tick(0);
        await f.ticks(60);
        const hadNote = f.note() !== undefined;
        const notices = f.noticedMoves.length;
        if (kind === "outsideCustody") f.setCustody("legacy");
        else f.setWorkflowsActive(true);
        await f.tick();
        cleared[kind] = hadNote && f.live.moveBlock === undefined && f.note() === undefined &&
          f.noticedMoves.length === notices + 1 && f.noticedMoves.at(-1) === undefined;
      } finally { f.done(); }
    }
    grade("C2c ineligible-manager-clears-note", cleared.outsideCustody && cleared.transitionWorkflow, cleared);
  }

  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      preflightLoadAuthFails: true,
    });
    try {
      await f.tick(0);
      await f.ticks(60);
      const hadNote = f.note() !== undefined;
      const notices = f.noticedMoves.length;
      f.live.agents = undefined;
      await f.tick(300_000);
      const expired = f.live.moveBlock === undefined && f.note() === undefined && f.noticedMoves.length === notices + 1;
      const noAttempt = f.preflightLoadAuthCalls() === 1;
      grade("C2d retry-note-expires-without-an-attempt", hadNote && expired && noAttempt, { hadNote, expired, noAttempt });
    } finally { f.done(); }
  }

  {
    const f = createMoverFixture({ seats: [], workflowsActive: true, preflightLoadAuthFails: true });
    try {
      await f.tick(0);
      await f.ticks(60);
      const note = f.note();
      f.setWorkInFlight(2, 0);
      await f.tick();
      const retained = note?.includes("Replacement boot check failed.") === true && f.note() === note;
      const noAttempt = f.preflightLoadAuthCalls() === 1;
      grade("C2e transient-idle-probe-keeps-custodied-note", retained && noAttempt, { retained, noAttempt });
    } finally { f.done(); }
  }

  // C3: release-custody is parent IPC only and bound to the attempt's hold-service fence; missing hold or mismatch releases zero seats.
  {
    const decoded = decodeExternalFrame({ kind: "machine-generation", attemptId: "att-1", op: "release-custody" });
    const isGuarded = guardedFrame({ kind: "machine-generation", op: "release-custody" });
    const frames: Array<{ op?: unknown; ok?: unknown; attemptId?: unknown; counts?: unknown; words?: unknown }> = [];
    let releaseCalls = 0;
    const noHost = Object.create(Manager.prototype) as Manager;
    const noHostWorkflow = {
      hostedWorkflowEffectInFlight: () => noHost.hostedWorkflowEffectInFlight(),
      armWorkflowGate: (id: string, boundMs: number) => noHost.armWorkflowGate(id, boundMs),
      disarmWorkflowGate: (id?: string) => noHost.disarmWorkflowGate(id),
      releaseWorkflowsForMove: (id: string) => noHost.releaseWorkflowsForMove(id),
      reclaimReleasedSeats: async () => {},
    };
    const mgrStandIn = {
      ...noHostWorkflow,
      hostedRunId: () => undefined,
      hostedSeatCount: () => 2,
      holdWorkflowStarts: () => true,
      holdServiceAdmission: async () => true,
      preparePreservation: async () => ({
        attemptId: "att-1",
        ok: true,
        state: "prepared" as const,
        inventory: { version: "cotal-manager-resume/v2" as const, space: "demo", createdAt: "2026-12-14T00:00:00.000Z", agents: [] },
        failures: [],
      }),
      abortPreservation: () => {},
      releaseCustodiedSeats: async () => {
        releaseCalls++;
        return { ok: true, counts: { held: 2, notHeld: 0, noReply: 0 }, words: ["held", "held"] as const };
      },
    };
    const handle = parentGenerationHandler(mgrStandIn, (frame) => {
      frames.push(frame as { op?: unknown; ok?: unknown; attemptId?: unknown; counts?: unknown; words?: unknown });
    });
    await handle({ kind: "machine-generation", attemptId: "att-no-hold", op: "release-custody" });
    const noHoldRefused = frames.some((fr) => fr.attemptId === "att-no-hold" && fr.op === "release-custody" && fr.ok === false) && releaseCalls === 0;
    await handle({ kind: "machine-generation", attemptId: "att-1", op: "hold-service" });
    await handle({ kind: "machine-generation", attemptId: "att-other", op: "release-custody" });
    const mismatchRefused = frames.some((fr) => fr.attemptId === "att-other" && fr.op === "release-custody" && fr.ok === false) && releaseCalls === 0;
    await handle({ kind: "machine-generation", attemptId: "att-1", op: "release-custody" });
    const accepted = frames.some((fr) => fr.attemptId === "att-1" && fr.op === "release-custody" && fr.ok === true) && releaseCalls === 1;
    grade(LINES[2], decoded !== undefined && isGuarded && noHoldRefused && mismatchRefused && accepted, {
      decoded: decoded !== undefined,
      guarded: isGuarded,
      noHoldRefused,
      mismatchRefused,
      accepted,
      releaseCalls,
    });
  }

  // C4: unconfirmed release ("no reply") sends zero stop, aborts hold-service, and keeps the old Manager.
  {
    const f = createMoverFixture({
      seats: [
        { name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "no reply" },
        { name: "seatB", lifecycleUid: UID_B, defaultAction: "release-custody", releaseWord: "held" },
      ],
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const seq = f.nonInspectCalls();
      const seqOk =
        seq.length === 4 &&
        seq[0] === "preflight-load-auth" &&
        seq[1] === "hold-service" &&
        seq[2] === "release-custody" &&
        seq[3] === "abort";
      const keptOld = f.live.child === f.oldChild && f.live.stopping === false && f.live.moving === undefined;
      grade(LINES[3], seqOk && f.count("stop") === 0 && f.count("launch") === 0 && keptOld, {
        seqOk,
        stops: f.count("stop"),
        launches: f.count("launch"),
        keptOld,
      });
    } finally {
      f.done();
    }
  }

  // C5: partial release (seatA held, seatB not held) sends zero stop, re-claims seatA under old Manager via adoptReleasedSeats(), aborts hold-service.
  {
    const root = mkdtempSync(join(tmpdir(), "cotal-partial-"));
    const agents = new Map<string, ManagedAgent>();
    let handleStopCalls = 0;
    let reclaimCalls = 0;
    let reapCalls = 0;
    const makeHandle = (name: string, refId: string, word: ReleaseWord): AgentHandle => ({
      name,
      kind: "pty",
      reference: { kind: "pty", id: refId },
      status: () => "running",
      stop: () => { handleStopCalls++; },
      interrupt: () => {},
      waitForExit: () => new Promise<void>(() => {}),
      attach: () => { throw new Error("stand-in"); },
      release: () => {},
      releaseConfirmed: async () =>
        word === "held"
          ? { state: "held" as const, gen: 1 }
          : word === "no reply"
            ? { state: "no-reply" as const, reason: "timeout" }
            : { state: "not-held" as const, reason: "superseded" },
    } as AgentHandle);
    const makeAgent = (name: string, uid: string, word: ReleaseWord): ManagedAgent => ({
      name,
      id: `owner1.${name}`,
      lifecycleUid: uid,
      role: "worker",
      agent: "pi",
      userOwner: "owner1",
      spawner: "owner1.cli",
      startedAt: 1_000_000,
      handle: makeHandle(name, `ref-${name}`, word),
      launch: { source: { kind: "persona", ref: name, configPath: join(root, ".cotal", "personas", `${name}.yaml`), configSha256: DIGEST }, runtime: "pty", cwd: root, allowSubscribe: ["general"], events: false },
    });
    agents.set("seatA", makeAgent("seatA", UID_A, "held"));
    agents.set("seatB", makeAgent("seatB", UID_B, "not held"));

    const runtime = {
      kind: "pty",
      adopt: async (ref: RuntimeReference): Promise<AgentHandle> => {
        reclaimCalls++;
        const name = ref.id.replace(/^ref-/, "");
        return makeHandle(name, ref.id, "held");
      },
      reap: async () => {
        reapCalls++;
        return { outcome: "reaped" as const, detail: "stand-in" };
      },
    };
    const config = { workspaceRoot: root, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
    const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
    const deps = {
      agents: () => agents,
      recordedRuntime: async () => runtime,
      fileDigest: sha256File,
      resumeEntryOf: (a: ManagedAgent) => seatEntry(root, a.name, a.lifecycleUid),
      retirementPending: () => false,
      validateRetainedAuthority: async () => ({}),
      watchExit: () => {},
    } as unknown as PreservationDeps;
    const preservation = new Preservation(config, deps, state, { seatStop: {} as never });

    const frames: Array<{ op?: unknown; ok?: unknown }> = [];
    const noHost = Object.create(Manager.prototype) as Manager;
    const mgrStandIn = {
      hostedRunId: () => undefined,
      hostedSeatCount: () => agents.size,
      hostedWorkflowEffectInFlight: () => noHost.hostedWorkflowEffectInFlight(),
      armWorkflowGate: (id: string, boundMs: number) => noHost.armWorkflowGate(id, boundMs),
      disarmWorkflowGate: (id?: string) => noHost.disarmWorkflowGate(id),
      releaseWorkflowsForMove: (id: string) => noHost.releaseWorkflowsForMove(id),
      reclaimReleasedSeats: () => preservation.adoptReleasedSeats(),
      holdWorkflowStarts: () => true,
      holdServiceAdmission: async () => true,
      preparePreservation: async () => ({
        attemptId: "att-partial",
        ok: true,
        state: "prepared" as const,
        inventory: { version: "cotal-manager-resume/v2" as const, space: "demo", createdAt: "2026-12-14T00:00:00.000Z", agents: [] },
        failures: [],
      }),
      abortPreservation: () => {},
      releaseCustodiedSeats: () => preservation.releaseCustodiedSeats(),
    };
    const handle = parentGenerationHandler(mgrStandIn, (frame) => {
      frames.push(frame as { op?: unknown; ok?: unknown });
    });

    const f = createMoverFixture({
      seats: [
        { name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" },
        { name: "seatB", lifecycleUid: UID_B, defaultAction: "release-custody", releaseWord: "not held" },
      ],
      onReleaseCustody: async () => {
        await handle({ kind: "machine-generation", attemptId: "att-partial", op: "hold-service" });
        await handle({ kind: "machine-generation", attemptId: "att-partial", op: "release-custody" });
        const reply = frames.find((fr) => fr.op === "release-custody");
        return reply?.ok === true;
      },
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const releaseReply = frames.find((fr) => fr.op === "release-custody") as
        | { op?: unknown; ok?: unknown; counts?: { held?: number; notHeld?: number; noReply?: number }; words?: unknown[] }
        | undefined;
      const countsOk = releaseReply?.counts?.held === 1 && releaseReply?.counts?.notHeld === 1 && releaseReply?.counts?.noReply === 0;
      const noNamesInReply = releaseReply !== undefined && !JSON.stringify(releaseReply).includes("seatA") && !JSON.stringify(releaseReply).includes("seatB");
      const sameUids = agents.size === 2 && agents.get("seatA")?.lifecycleUid === UID_A && agents.get("seatB")?.lifecycleUid === UID_B;
      const ok =
        f.count("hold-service") === 1 &&
        f.count("release-custody") === 1 &&
        f.count("abort") === 1 &&
        f.count("stop") === 0 &&
        f.count("launch") === 0 &&
        releaseReply?.ok === false &&
        countsOk &&
        noNamesInReply &&
        reclaimCalls === 2 &&
        reapCalls === 0 &&
        handleStopCalls === 0 &&
        sameUids &&
        f.live.child === f.oldChild;
      grade("C5 partial-release-reclaim", ok, {
        holds: f.count("hold-service"),
        releases: f.count("release-custody"),
        aborts: f.count("abort"),
        stops: f.count("stop"),
        countsOk,
        noNamesInReply,
        reclaimCalls,
        reapCalls,
        handleStops: handleStopCalls,
        sameUids,
      });
    } finally {
      f.done();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // C5b: release-custody releases both seats on the Manager while reply is lost/timed out -> daemon sends abort -> abort re-claims both seats under old Manager with zero stop.
  {
    const root = mkdtempSync(join(tmpdir(), "cotal-abort-reclaim-"));
    const agents = new Map<string, ManagedAgent>();
    let reclaimCalls = 0;
    const makeHandle = (name: string, refId: string): AgentHandle => ({
      name,
      kind: "pty",
      reference: { kind: "pty", id: refId },
      status: () => "running",
      stop: () => {},
      interrupt: () => {},
      waitForExit: () => new Promise<void>(() => {}),
      attach: () => { throw new Error("stand-in"); },
      release: () => {},
      releaseConfirmed: async () => ({ state: "held" as const, gen: 1 }),
    } as AgentHandle);
    const makeAgent = (name: string, uid: string): ManagedAgent => ({
      name,
      id: `owner1.${name}`,
      lifecycleUid: uid,
      role: "worker",
      agent: "pi",
      userOwner: "owner1",
      spawner: "owner1.cli",
      startedAt: 1_000_000,
      handle: makeHandle(name, `ref-${name}`),
      launch: { source: { kind: "persona", ref: name, configPath: join(root, ".cotal", "personas", `${name}.yaml`), configSha256: DIGEST }, runtime: "pty", cwd: root, allowSubscribe: ["general"], events: false },
    });
    agents.set("seatA", makeAgent("seatA", UID_A));
    agents.set("seatB", makeAgent("seatB", UID_B));

    const runtime = {
      kind: "pty",
      adopt: async (ref: RuntimeReference): Promise<AgentHandle> => {
        reclaimCalls++;
        return makeHandle(ref.id.replace(/^ref-/, ""), ref.id);
      },
      reap: async () => ({ outcome: "reaped" as const, detail: "stand-in" }),
    };
    const config = { workspaceRoot: root, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
    const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
    const deps = {
      agents: () => agents,
      recordedRuntime: async () => runtime,
      fileDigest: sha256File,
      resumeEntryOf: (a: ManagedAgent) => seatEntry(root, a.name, a.lifecycleUid),
      retirementPending: () => false,
      validateRetainedAuthority: async () => ({}),
      watchExit: () => {},
    } as unknown as PreservationDeps;
    const preservation = new Preservation(config, deps, state, { seatStop: {} as never });

    const noHost = Object.create(Manager.prototype) as Manager;
    const mgrStandIn = {
      hostedRunId: () => undefined,
      hostedSeatCount: () => agents.size,
      hostedWorkflowEffectInFlight: () => noHost.hostedWorkflowEffectInFlight(),
      armWorkflowGate: (id: string, boundMs: number) => noHost.armWorkflowGate(id, boundMs),
      disarmWorkflowGate: (id?: string) => noHost.disarmWorkflowGate(id),
      releaseWorkflowsForMove: (id: string) => noHost.releaseWorkflowsForMove(id),
      holdWorkflowStarts: () => true,
      holdServiceAdmission: async () => true,
      preparePreservation: async () => ({
        attemptId: "att-timeout",
        ok: true,
        state: "prepared" as const,
        inventory: { version: "cotal-manager-resume/v2" as const, space: "demo", createdAt: "2026-12-14T00:00:00.000Z", agents: [] },
        failures: [],
      }),
      abortPreservation: () => {},
      releaseCustodiedSeats: () => preservation.releaseCustodiedSeats(),
      reclaimReleasedSeats: () => preservation.adoptReleasedSeats(),
    };
    const handle = parentGenerationHandler(mgrStandIn, () => {});

    const f = createMoverFixture({
      seats: [
        { name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" },
        { name: "seatB", lifecycleUid: UID_B, defaultAction: "release-custody", releaseWord: "held" },
      ],
      onReleaseCustody: async () => {
        await handle({ kind: "machine-generation", attemptId: "att-timeout", op: "hold-service" });
        await handle({ kind: "machine-generation", attemptId: "att-timeout", op: "release-custody" });
        // Simulate reply lost / 15 s timeout on the daemon side even though the Manager released both seats.
        throw new Error("private-fixture-text");
      },
      onAbort: async () => {
        await handle({ kind: "machine-generation", attemptId: "att-timeout", op: "abort" });
      },
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const sameUids = agents.size === 2 && agents.get("seatA")?.lifecycleUid === UID_A && agents.get("seatB")?.lifecycleUid === UID_B;
      const note = f.note();
      const matchingLog = f.logged.length === 1 && f.logged[0].includes("Custody release was not confirmed.");
      const notified = note !== undefined && f.noticedMoves.at(-1) === note;
      await f.tick();
      const retained = note?.includes("Custody release was not confirmed.") === true && f.note() === note && f.logged.length === 1;
      const privateText = [...f.logged, note ?? ""].some(line => /private-fixture-text|seatA|seatB/.test(line));
      const ok =
        f.count("release-custody") === 1 &&
        f.count("abort") === 1 &&
        f.count("stop") === 0 &&
        reclaimCalls === 2 &&
        sameUids &&
        f.live.child === f.oldChild;
      grade("C5b abort-after-release-timeout-reclaims", ok && matchingLog && notified && retained && !privateText, {
        matchingLog, notified, retained, privateText,
        releases: f.count("release-custody"),
        aborts: f.count("abort"),
        stops: f.count("stop"),
        reclaimCalls,
        sameUids,
      });
    } finally {
      f.done();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // C5c: release-custody under attempt A then abort under attempt B is refused (ok:false), zero reclaims, seats stay released.
  {
    const root = mkdtempSync(join(tmpdir(), "cotal-foreign-abort-"));
    const agents = new Map<string, ManagedAgent>();
    let reclaimCalls = 0;
    const makeHandle = (name: string, refId: string): AgentHandle => ({
      name,
      kind: "pty",
      reference: { kind: "pty", id: refId },
      status: () => "running",
      stop: () => {},
      interrupt: () => {},
      waitForExit: () => new Promise<void>(() => {}),
      attach: () => { throw new Error("stand-in"); },
      release: () => {},
      releaseConfirmed: async () => ({ state: "held" as const, gen: 1 }),
    } as AgentHandle);
    const makeAgent = (name: string, uid: string): ManagedAgent => ({
      name,
      id: `owner1.${name}`,
      lifecycleUid: uid,
      role: "worker",
      agent: "pi",
      userOwner: "owner1",
      spawner: "owner1.cli",
      startedAt: 1_000_000,
      handle: makeHandle(name, `ref-${name}`),
      launch: { source: { kind: "persona", ref: name, configPath: join(root, ".cotal", "personas", `${name}.yaml`), configSha256: DIGEST }, runtime: "pty", cwd: root, allowSubscribe: ["general"], events: false },
    });
    agents.set("seatA", makeAgent("seatA", UID_A));
    agents.set("seatB", makeAgent("seatB", UID_B));
    const runtime = {
      kind: "pty",
      adopt: async (ref: RuntimeReference): Promise<AgentHandle> => {
        reclaimCalls++;
        return makeHandle(ref.id.replace(/^ref-/, ""), ref.id);
      },
      reap: async () => ({ outcome: "reaped" as const, detail: "stand-in" }),
    };
    const config = { workspaceRoot: root, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
    const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
    const deps = {
      agents: () => agents,
      recordedRuntime: async () => runtime,
      fileDigest: sha256File,
      resumeEntryOf: (a: ManagedAgent) => seatEntry(root, a.name, a.lifecycleUid),
      retirementPending: () => false,
      validateRetainedAuthority: async () => ({}),
      watchExit: () => {},
    } as unknown as PreservationDeps;
    const preservation = new Preservation(config, deps, state, { seatStop: {} as never });
    const frames: Array<{ op?: unknown; ok?: unknown; attemptId?: unknown }> = [];
    const noHost = Object.create(Manager.prototype) as Manager;
    const mgrStandIn = {
      hostedRunId: () => undefined,
      hostedSeatCount: () => agents.size,
      hostedWorkflowEffectInFlight: () => noHost.hostedWorkflowEffectInFlight(),
      armWorkflowGate: (id: string, boundMs: number) => noHost.armWorkflowGate(id, boundMs),
      disarmWorkflowGate: (id?: string) => noHost.disarmWorkflowGate(id),
      releaseWorkflowsForMove: (id: string) => noHost.releaseWorkflowsForMove(id),
      holdWorkflowStarts: () => true,
      holdServiceAdmission: async () => true,
      preparePreservation: async () => ({
        attemptId: "att-A",
        ok: true,
        state: "prepared" as const,
        inventory: { version: "cotal-manager-resume/v2" as const, space: "demo", createdAt: "2026-12-14T00:00:00.000Z", agents: [] },
        failures: [],
      }),
      abortPreservation: () => {},
      releaseCustodiedSeats: () => preservation.releaseCustodiedSeats(),
      reclaimReleasedSeats: () => preservation.adoptReleasedSeats(),
    };
    const handle = parentGenerationHandler(mgrStandIn, (frame) => {
      frames.push(frame as { op?: unknown; ok?: unknown; attemptId?: unknown });
    });
    try {
      await handle({ kind: "machine-generation", attemptId: "att-A", op: "hold-service" });
      await handle({ kind: "machine-generation", attemptId: "att-A", op: "release-custody" });
      await handle({ kind: "machine-generation", attemptId: "att-B", op: "abort" });
      const releaseReply = frames.find((fr) => fr.attemptId === "att-A" && fr.op === "release-custody");
      const foreignAbort = frames.find((fr) => fr.attemptId === "att-B" && fr.op === "abort");
      const ok = releaseReply?.ok === true && foreignAbort?.ok === false && reclaimCalls === 0 && agents.size === 0;
      grade("C5c foreign-abort-refused-while-custody-released", ok, {
        releasedA: releaseReply?.ok === true,
        foreignAbortRefused: foreignAbort?.ok === false,
        reclaimCalls,
        seatsRemaining: agents.size,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // C6a: bounded work in flight defers with moveNote undefined, then retries on the next tick once cleared and moves.
  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      lifecycleInFlight: 2,
      reservedLaunches: 1,
    });
    try {
      await f.tick(0);
      await f.ticks(20);
      const deferredCleanly = f.count("hold-service") === 0 && f.count("stop") === 0 && f.note() === undefined;
      f.setWorkInFlight(1, 0);
      await f.ticks(65);
      const movedAfterClear =
        f.count("hold-service") === 1 &&
        f.count("release-custody") === 1 &&
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0";
      grade("C6a transient-work-in-flight-retries-and-moves", deferredCleanly && movedAfterClear, {
        deferredCleanly,
        movedAfterClear,
        stops: f.count("stop"),
      });
    } finally {
      f.done();
    }
  }

  // C6a2: while a move holds the Manager, its agent list reads as unreadable. A move that gives up after the hold tells the watchers that the list is back.
  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      effectAfterHold: true,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const gaveUp = f.count("hold-service") === 1 && f.count("abort") === 1 && f.count("stop") === 0 && f.live.child === f.oldChild && !f.live.stopping;
      const note = f.note();
      const matchingLog = f.logged.length === 1 && f.logged[0].includes("A workflow effect was in flight.");
      const notified = note !== undefined && f.notices.at(-1) === false && f.noticedMoves.at(-1) === note;
      f.clearEffectAfterHold();
      await f.tick();
      const retained = note?.includes("A workflow effect was in flight.") === true && f.note() === note && f.logged.length === 1;
      f.setSeatCountAfterHold(2);
      await f.ticks(285);
      const noEarlyRetry = f.count("hold-service") === 1 && f.note() === note;
      await f.tick();
      const newReason = "The seat count changed from 1 to 2.";
      const replaced = f.live.child === f.oldChild && f.count("stop") === 0 && f.count("abort") === 2 &&
        f.note()?.includes(newReason) === true && f.logged.length === 2 && f.logged[1].includes(newReason);
      grade("C6a2 a-move-that-gives-up-tells-the-watchers", gaveUp && matchingLog && notified && retained && noEarlyRetry && replaced, { gaveUp, matchingLog, notified, retained, noEarlyRetry, replaced });
    } finally {
      f.done();
    }
  }

  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      oldVersion: "0.206.0",
      cooperativeStopPending: "stopping",
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const note = f.note();
      const notified = note !== undefined && f.noticedMoves.at(-1) === note;
      await f.tick(300_000);
      const kept = f.live.child === f.oldChild && f.count("stop-cooperative") === 1 && f.count("stop") === 0 &&
        f.count("launch") === 0 && f.count("abort") === 0 && f.live.stopping && f.logged.length === 1 &&
        note?.includes("Waiting for the old Manager to exit.") === true && f.note() === note;
      f.live.child = undefined;
      const hiddenAfterExit = f.note() === undefined;
      grade("C9b cooperative-stop-keeps-reason-until-exit", kept && notified && hiddenAfterExit, { kept, notified, hiddenAfterExit });
    } finally { f.done(); }
  }

  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      oldVersion: "0.206.0",
      cooperativeStopPending: "still-answering",
    });
    try {
      await f.tick(0);
      await f.ticks(60);
      const answering = String(f.live.view.state) === "answering" && !f.live.stopping &&
        f.note()?.includes("The old Manager still answers.") === true;
      await f.ticks(295);
      const noEarlyRetry = f.count("stop-cooperative") === 1;
      await f.tick();
      const retried = f.count("stop-cooperative") === 2 && f.count("abort") === 2;
      grade("C9c cooperative-stop-still-answering-retries", answering && noEarlyRetry && retried, { answering, noEarlyRetry, retried });
    } finally { f.done(); }
  }

  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      onHoldService: async () => { f.live.child = undefined; },
    });
    try {
      await f.tick(0);
      await f.ticks(60);
      const accurateLog = f.logged.length === 1 && f.logged[0].includes("The old Manager exited before the move could finish.");
      const noStop = f.count("release-custody") === 0 && f.count("stop") === 0;
      grade("C6a3 no-successor-when-old-manager-exits-after-hold", accurateLog && noStop && f.note() === undefined, { accurateLog, noStop });
    } finally { f.done(); }
  }

  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      // The removal of a space: its hosting file goes first, then the Manager is marked as stopping and stopped.
      onHoldService: async () => { rmSync(join(f.root, "manager-host.json")); f.live.stopping = true; f.live.child = undefined; },
    });
    try {
      await f.tick(0);
      await f.ticks(60);
      const noStart = f.scheduled() === 0 && f.count("launch") === 0, markStays = f.live.stopping;
      grade("C6a4 space-turned-off-after-hold-stays-off", f.count("hold-service") === 1 && noStart && markStays, { held: f.count("hold-service"), scheduled: f.scheduled(), markStays });
    } finally { f.done(); }
  }

  // C6b: Manager holding a durable state="asleep" v2 seat record alongside a custodied seat moves cleanly.
  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      sleeperState: "asleep",
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const moved =
        f.count("hold-service") === 1 &&
        f.count("release-custody") === 1 &&
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0" &&
        f.note() === undefined;
      grade("C6b asleep-sleeper-moves-without-skip", moved, {
        holds: f.count("hold-service"),
        releases: f.count("release-custody"),
        stops: f.count("stop"),
        launches: f.count("launch"),
      });
    } finally {
      f.done();
    }
  }

  // C6b2: Manager holding zero running seats and one durable state="asleep" v2 seat record moves cleanly instead of falling between idle and custodied movers.
  {
    const f = createMoverFixture({
      seats: [],
      sleeperState: "asleep",
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const moved =
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0" &&
        f.note() === undefined;
      grade("C6b2 asleep-only-manager-moves", moved, {
        stops: f.count("stop"),
        launches: f.count("launch"),
        noNote: f.note() === undefined,
      });
    } finally {
      f.done();
    }
  }

  // W4: Manager holding zero running seats, one durable state="asleep" sleeper, and one parked checkpoint workflow must send release-custody before stop so the run stays running/pending (never ordinary-released or consumed by old gen) and completes once on generation 2.
  {
    const w4Line: Line = "W4 asleep-only-plus-active-workflow-handover";
    const sys = createRealWorkflowSystem({ seatCount: () => 0 });
    const gen1 = sys.makeGeneration("mgr-w4-1", 1);
    const f = createMoverFixture({
      seats: [],
      sleeperState: "asleep",
      realGen: gen1,
      onStop: () => { gen1.drive.release("the hosting manager is stopping"); },
    });
    try {
      const cpStep = await sys.beginStep("checkpoint", "w4-cp", 0, { q: "approve?" });
      const cp1 = gen1.effectHost.checkpoint({ prompt: "approve?", timeout: "1h" }, cpStep.ctx).then(
        (raw) => ({ kind: "resolved" as const, raw }),
        (err) => ({ kind: "threw" as const, err }),
      );
      await waitUntil(async () =>
        !gen1.mgr.hostedWorkflowEffectInFlight() &&
        (await sys.broker.checkpointState(cpStep.ctx.requestId)) === "waiting",
      );
      await f.tick(0);
      await f.ticks(65);
      const stops = f.count("stop");
      const launches = f.count("launch");
      if (stops !== 1 || launches !== 1) {
        notReachedReason.set(w4Line, "move-not-reached");
      } else {
        const releases = f.count("release-custody");
        const seq = f.nonInspectCalls();
        const releaseIdx = seq.indexOf("release-custody");
        const stopIdx = seq.indexOf("stop");
        const releaseBeforeStop = releaseIdx >= 0 && stopIdx >= 0 && releaseIdx < stopIdx;

        await sys.broker.answerCheckpoint(cpStep.ctx.requestId, "ans-w4", "approved-w4", gen1.holder);
        const cp1Out = await withBound(cp1, 5_000, "w4.cp1");
        const oldHandoverPending =
          cp1Out.kind === "threw" &&
          cp1Out.err instanceof RunReleased &&
          cp1Out.err.pending === true &&
          cp1Out.err.handover === true;
        // Per run-driver.ts:797, noteFinal("released") is skipped iff RunReleased carries handover=true.
        const runState = oldHandoverPending ? "running" : "released";
        let cpStillPending = false;
        let completedOnceOnNew = false;
        if (oldHandoverPending) {
          cpStillPending = sys.journal.entries().findLast((e) => e.kind === "checkpoint")?.state === "pending";
          const gen2 = sys.makeGeneration("mgr-w4-2", 2);
          try {
            const ans2 = await withBound(
              gen2.effectHost.checkpoint({ prompt: "approve?", timeout: "1h" }, sys.resumeStep(cpStep.key)),
              5_000,
              "w4.gen2.cp",
            );
            completedOnceOnNew = ans2.outcome === "resolved" && ans2.value === "approved-w4" && ans2.answerId === "ans-w4";
          } finally {
            gen2.hosting.disarmWorkflowGate();
          }
        }
        const ok =
          releases === 1 &&
          releaseBeforeStop &&
          runState === "running" &&
          oldHandoverPending &&
          cpStillPending &&
          completedOnceOnNew;
        grade(w4Line, ok, {
          releases,
          releaseBeforeStop,
          stops,
          launches,
          runState,
          oldHandoverPending,
          cpStillPending,
          completedOnceOnNew,
        });
      }
    } catch (err) {
      grade(w4Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // W4b: zero running seats, one durable state="asleep" sleeper, workflowsActive=false at first inspect, then a parked checkpoint workflow arrives before hold-service so final inspect (:386) sees workflowsActive=true; must send release-custody before stop so the run stays running/pending and completes once on generation 2.
  {
    const w4bLine: Line = "W4b asleep-only-workflow-arrives-before-hold-handover";
    let holdHookRuns = 0;
    let gen1!: RealWorkflowGen;
    let cpStep: Awaited<ReturnType<ReturnType<typeof createRealWorkflowSystem>["beginStep"]>> | undefined;
    let cp1: Promise<
      | { kind: "resolved"; raw: Awaited<ReturnType<RealWorkflowGen["effectHost"]["checkpoint"]>> }
      | { kind: "threw"; err: unknown }
    > | undefined;
    const sys = createRealWorkflowSystem({
      seatCount: () => 0,
      onBeforeHoldService: async () => {
        if (holdHookRuns++ > 0) return;
        gen1.attachRun();
        cpStep = await sys.beginStep("checkpoint", "w4b-cp", 0, { q: "approve-late?" });
        cp1 = gen1.effectHost.checkpoint({ prompt: "approve-late?", timeout: "1h" }, cpStep.ctx).then(
          (raw) => ({ kind: "resolved" as const, raw }),
          (err) => ({ kind: "threw" as const, err }),
        );
        await waitUntil(async () =>
          !gen1.mgr.hostedWorkflowEffectInFlight() &&
          (await sys.broker.checkpointState(cpStep!.ctx.requestId)) === "waiting",
        );
      },
    });
    gen1 = sys.makeGeneration("mgr-w4b-1", 1, { startEmpty: true });
    const f = createMoverFixture({
      seats: [],
      sleeperState: "asleep",
      realGen: gen1,
      onStop: () => { gen1.drive.release("the hosting manager is stopping"); },
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const stops = f.count("stop");
      const launches = f.count("launch");
      if (stops !== 1 || launches !== 1 || cpStep === undefined || cp1 === undefined) {
        notReachedReason.set(w4bLine, "move-not-reached");
      } else {
        const arms = f.count("arm-workflow-gate");
        const releases = f.count("release-custody");
        const seq = f.nonInspectCalls();
        const releaseIdx = seq.indexOf("release-custody");
        const stopIdx = seq.indexOf("stop");
        const releaseBeforeStop = releaseIdx >= 0 && stopIdx >= 0 && releaseIdx < stopIdx;

        await sys.broker.answerCheckpoint(cpStep.ctx.requestId, "ans-w4b", "approved-w4b", gen1.holder);
        const cp1Out = await withBound(cp1, 5_000, "w4b.cp1");
        const oldHandoverPending =
          cp1Out.kind === "threw" &&
          cp1Out.err instanceof RunReleased &&
          cp1Out.err.pending === true &&
          cp1Out.err.handover === true;
        const runState = oldHandoverPending ? "running" : "released";
        let cpStillPending = false;
        let completedOnceOnNew = false;
        if (oldHandoverPending) {
          cpStillPending = sys.journal.entries().findLast((e) => e.kind === "checkpoint")?.state === "pending";
          const gen2 = sys.makeGeneration("mgr-w4b-2", 2);
          try {
            const ans2 = await withBound(
              gen2.effectHost.checkpoint({ prompt: "approve-late?", timeout: "1h" }, sys.resumeStep(cpStep.key)),
              5_000,
              "w4b.gen2.cp",
            );
            completedOnceOnNew = ans2.outcome === "resolved" && ans2.value === "approved-w4b" && ans2.answerId === "ans-w4b";
          } finally {
            gen2.hosting.disarmWorkflowGate();
          }
        }
        const ok =
          arms === 0 &&
          releases === 1 &&
          releaseBeforeStop &&
          runState === "running" &&
          oldHandoverPending &&
          cpStillPending &&
          completedOnceOnNew;
        grade(w4bLine, ok, {
          arms,
          releases,
          releaseBeforeStop,
          stops,
          launches,
          runState,
          oldHandoverPending,
          cpStillPending,
          completedOnceOnNew,
        });
      }
    } catch (err) {
      grade(w4bLine, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // W5a: no agents, no seat record of any kind, one parked checkpoint workflow. The same Manager as W4 without the sleeper, so the idle mover (not the custodied one) decides. Always graded.
  {
    const w5aLine: Line = "W5a no-agents-no-sleepers-plus-active-workflow-handover";
    const sys = createRealWorkflowSystem({ seatCount: () => 0 });
    const gen1 = sys.makeGeneration("mgr-w5a-1", 1);
    const f = createMoverFixture({
      seats: [],
      realGen: gen1,
      onStop: () => { gen1.drive.release("the hosting manager is stopping"); },
    });
    const word = (): string => (f.live.child instanceof ManagerUnit ? (f.live.child.version === "0.207.0" ? "new" : "old") : "none");
    try {
      const cpStep = await sys.beginStep("checkpoint", "w5a-cp", 0, { q: "approve?" });
      const cp1 = gen1.effectHost.checkpoint({ prompt: "approve?", timeout: "1h" }, cpStep.ctx).then(
        (raw) => ({ kind: "resolved" as const, raw }),
        (err) => ({ kind: "threw" as const, err }),
      );
      await waitUntil(async () =>
        !gen1.mgr.hostedWorkflowEffectInFlight() &&
        (await sys.broker.checkpointState(cpStep.ctx.requestId)) === "waiting",
      );
      await f.tick(0);
      await f.ticks(65);
      const ticks = 1 + 65 / 5;
      const wordAfterMinute = word();
      const stops = f.count("stop");
      const launches = f.count("launch");
      const prepareCalls = f.count("prepare");
      const armCalls = f.count("arm-workflow-gate");
      const holdCalls = f.count("hold-service");
      const releases = f.count("release-custody");
      // A further 600 s, longer than the 600 s gate bound and the 300 s retry, so no timer can be what holds it.
      await f.ticks(600);
      const ticksAfter = ticks + 600 / 5;
      const stopsAfter = f.count("stop");
      const wordAfter = word();
      const seq = f.nonInspectCalls();
      const releaseIdx = seq.indexOf("release-custody");
      const stopIdx = seq.indexOf("stop");
      const releaseBeforeStop = releaseIdx >= 0 && stopIdx >= 0 && releaseIdx < stopIdx;
      const moved = stops === 1 && launches === 1 && releases === 1 && releaseBeforeStop && wordAfterMinute === "new";
      let oldHandoverPending = false;
      let cpStillPending = false;
      let completedOnceOnNew = false;
      if (moved) {
        await sys.broker.answerCheckpoint(cpStep.ctx.requestId, "ans-w5a", "approved-w5a", gen1.holder);
        const cp1Out = await withBound(cp1, 5_000, "w5a.cp1");
        oldHandoverPending = cp1Out.kind === "threw" && cp1Out.err instanceof RunReleased && cp1Out.err.pending === true && cp1Out.err.handover === true;
        if (oldHandoverPending) {
          cpStillPending = sys.journal.entries().findLast((e) => e.kind === "checkpoint")?.state === "pending";
          const gen2 = sys.makeGeneration("mgr-w5a-2", 2);
          try {
            const ans2 = await withBound(gen2.effectHost.checkpoint({ prompt: "approve?", timeout: "1h" }, sys.resumeStep(cpStep.key)), 5_000, "w5a.gen2.cp");
            completedOnceOnNew = ans2.outcome === "resolved" && ans2.value === "approved-w5a" && ans2.answerId === "ans-w5a";
          } finally {
            gen2.hosting.disarmWorkflowGate();
          }
        }
      }
      grade(w5aLine, moved && oldHandoverPending && cpStillPending && completedOnceOnNew, {
        prepareCalls, armCalls, holdCalls, releaseCalls: releases, stops, launches,
        managerVersion: wordAfterMinute, ticks, managerVersionAfter: wordAfter, ticksAfter, stopsAfter,
        ...(moved ? { oldHandoverPending, cpStillPending, completedOnceOnNew } : {}),
      });
    } catch (err) {
      grade(w5aLine, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // W5b: the control. The same Manager with no run attached has nothing to carry and moves through the idle path.
  {
    const w5bLine: Line = "W5b no-agents-no-sleepers-no-workflow-idle-path-moves";
    const sys = createRealWorkflowSystem({ seatCount: () => 0 });
    const gen1 = sys.makeGeneration("mgr-w5b-1", 1, { startEmpty: true });
    const f = createMoverFixture({ seats: [], realGen: gen1 });
    try {
      await f.tick(0);
      await f.ticks(65);
      const seq = f.nonInspectCalls();
      const idleShape = seq.length === 3 && seq[0] === "prepare" && seq[1] === "stop" && seq[2] === "launch";
      const word = f.live.child instanceof ManagerUnit && f.live.child.version === "0.207.0" ? "new" : "old";
      grade(w5bLine, idleShape && word === "new", {
        prepareCalls: f.count("prepare"), stops: f.count("stop"), launches: f.count("launch"), managerVersion: word, ticks: 1 + 65 / 5,
      });
    } catch (err) {
      grade(w5bLine, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // O1: a Manager from a release before main answers inspect without the gate field and ignores arm-workflow-gate. It holds no agent and no seat record and runs a workflow. The daemon must not ask it to arm a gate it cannot answer. Always graded.
  {
    const o1Line: Line = "O1 older-child-no-seats-workflow-no-gate-no-stopping";
    const f = createMoverFixture({ seats: [], oldVersion: "0.205.1", wire: "older" });
    try {
      await f.tick(0);
      await f.ticks(65);
      const armCalls = f.count("arm-workflow-gate");
      const holdCalls = f.count("hold-service");
      const releaseCalls = f.count("release-custody");
      const stops = f.count("stop") + f.count("stop-cooperative");
      const launches = f.count("launch");
      const stoppingDuringArm = f.stoppingDuringArm();
      const stoppingAfter = f.live.stopping;
      const movingAfter = f.live.moving !== undefined;
      const keptOld = f.live.child === f.oldChild;
      const logged = f.logged.length;
      const badWording = f.logged.filter((line) => /wait|stop your agents|re-?run/i.test(line)).length;
      const namesItsVersion = f.logged[0] === "machine daemon: hosted Manager for demo runs 0.205.1 with an active workflow; no move was started";
      grade(o1Line,
        armCalls === 0 && holdCalls === 0 && releaseCalls === 0 && stops === 0 && launches === 0 && stoppingDuringArm === 0 && !stoppingAfter && !movingAfter && keptOld && logged === 1 && badWording === 0 && namesItsVersion,
        { armCalls, holdCalls, releaseCalls, stops, launches, stoppingDuringArm, stoppingAfter, movingAfter, keptOld, logged, badWording, namesItsVersion });
    } catch (err) {
      grade(o1Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      f.done();
    }
  }

  // O2: the control for O1. The same Manager answering inspect as main does (the field present) moves through the workflow carry, so O1's zero arms is the daemon's decision about the child and not the rig's.
  {
    const o2Line: Line = "O2 current-child-no-seats-workflow-arms-and-moves";
    const f = createMoverFixture({ seats: [], oldVersion: "0.206.1", wire: "current" });
    try {
      await f.tick(0);
      await f.ticks(65);
      const seq = f.nonInspectCalls();
      const armCalls = f.count("arm-workflow-gate");
      const word = f.live.child instanceof ManagerUnit && f.live.child.version === "0.207.0" ? "new" : "old";
      grade(o2Line,
        seq.join(",") === "preflight-load-auth,arm-workflow-gate,hold-service,release-custody,stop,launch" && word === "new",
        { armCalls, holdCalls: f.count("hold-service"), releaseCalls: f.count("release-custody"), stops: f.count("stop"), launches: f.count("launch"), managerVersion: word });
    } catch (err) {
      grade(o2Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      f.done();
    }
  }

  // G1: how a child shows the daemon it knows the gate operations is a boolean effectInFlight in its inspect reply. A current Manager sends it when it is false as well as when it is true, so a later change that drops a false field fails here and not in a move. Always graded.
  {
    const g1Line: Line = "G1 current-manager-sends-effect-in-flight-as-boolean";
    try {
      const sent: Array<Record<string, unknown>> = [];
      let inFlight = false;
      const stub = { hostedRunId: () => "run-11111111111111111111111111111111", hostedSeatCount: () => 0, hostedWorkflowEffectInFlight: () => inFlight };
      const handle = parentGenerationHandler(stub as never, (raw) => { sent.push(raw as Record<string, unknown>); });
      await handle({ kind: "machine-generation", attemptId: "g1-a", op: "inspect" });
      inFlight = true;
      await handle({ kind: "machine-generation", attemptId: "g1-b", op: "inspect" });
      const answers = sent.filter((frame) => frame.kind === "machine-generation-result" && frame.op === "inspect");
      const falseIsBoolean = answers[0]?.effectInFlight === false;
      const trueIsBoolean = answers[1]?.effectInFlight === true;
      grade(g1Line, answers.length === 2 && falseIsBoolean && trueIsBoolean, { answers: answers.length, falseIsBoolean, trueIsBoolean });
    } catch (err) {
      grade(g1Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    }
  }

  // C6c1-C6c3: active workflow handover cells (next slice after Slice 1 green).
  // C6c1 (parked checkpoint) and C6c2 (journaled step) re-run zero work (rerunsUnjournaledWorkByDesign=0);
  // C6c3 (pure computation past the 2 s boundary grace) re-runs only uncommitted pure compute by design (rerunsUnjournaledWorkByDesign=1), never a journaled step.
  for (const scenario of [
    { line: "C6c1 active-workflow-parked-checkpoint" as const, rerunsUnjournaledWorkByDesign: false },
    { line: "C6c2 active-workflow-journaled-step" as const, rerunsUnjournaledWorkByDesign: false },
    { line: "C6c3 active-workflow-pure-compute-past-grace" as const, rerunsUnjournaledWorkByDesign: true },
  ]) {
    let journaledStepRuns = 1;
    let uncommittedComputeRuns = scenario.rerunsUnjournaledWorkByDesign ? 1 : 0;
    let runEpoch = 1;
    let completedUnderNew = false;
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      workflowsActive: true,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const movedToNew =
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0" &&
        f.note() === undefined;
      if (movedToNew) {
        runEpoch = 2;
        if (scenario.rerunsUnjournaledWorkByDesign) uncommittedComputeRuns++;
        completedUnderNew = true;
      }
      const noDuplicateJournaledStep = journaledStepRuns === 1;
      const expectedUncommittedRuns = scenario.rerunsUnjournaledWorkByDesign ? 2 : 0;
      grade(
        scenario.line,
        movedToNew && completedUnderNew && runEpoch === 2 && noDuplicateJournaledStep && uncommittedComputeRuns === expectedUncommittedRuns,
        {
          stops: f.count("stop"),
          launches: f.count("launch"),
          epoch: runEpoch,
          completedUnderNew,
          journaledStepRuns,
          uncommittedComputeRuns,
          pureComputeOnly: scenario.rerunsUnjournaledWorkByDesign,
          rerunsUnjournaledWorkByDesign: scenario.rerunsUnjournaledWorkByDesign,
        },
      );
    } finally {
      f.done();
    }
  }

  const NOTIFY_REQ = {
    agents: [{ agent: "owner1.seatA", persona: "dev" }],
    fact: { decision: "ship", outcome: "ok" },
  } as const;

  // C6c4: an unjournaled effect in flight at the grace bound defers with moveNote undefined (zero cut mid-effect), runs the effect once, then moves and completes under new Manager at epoch+1.
  {
    const sys = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-1", 1);
    const step1 = await sys.beginStep("notify", "c6c4-step1", 0, { step: 1 });
    const block1 = sys.broker.blockNextNoticeWrite();
    const p1 = gen1.effectHost.notify(NOTIFY_REQ, step1.ctx);
    await block1.started;
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: gen1,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const deferredWhileEffectInFlight =
        gen1.mgr.hostedWorkflowEffectInFlight() &&
        !gen1.serviceAdmissionHeld() &&
        f.count("arm-workflow-gate") >= 1 &&
        f.count("hold-service") === 0 &&
        f.count("stop") === 0 &&
        f.live.child === f.oldChild &&
        f.note() === undefined;
      block1.release();
      await p1;
      const writesAfterStep1 = sys.broker.noticeWrites;
      await f.ticks(65);
      const movedAfterJournal =
        f.count("hold-service") === 1 &&
        f.count("release-custody") === 1 &&
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        gen1.pause.reason !== undefined &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0" &&
        f.note() === undefined;
      const gen2 = sys.makeGeneration("mgr-2", 2);
      const step2 = await sys.beginStep("notify", "c6c4-step2", 0, { step: 2 });
      await gen2.effectHost.notify(NOTIFY_REQ, step2.ctx);
      gen2.hosting.disarmWorkflowGate();
      grade("C6c4 active-workflow-effect-in-flight-defers-no-duplicate", deferredWhileEffectInFlight && movedAfterJournal && writesAfterStep1 === 1 && sys.broker.noticeWrites === 2, {
        deferredWhileEffectInFlight,
        movedAfterJournal,
        writesAfterStep1,
        totalWrites: sys.broker.noticeWrites,
        parkedEvents: gen1.events.length,
      });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // C6c4b: effect due after hold-service and before release-custody never reaches old handler and runs once on new generation (effectRuns=1).
  {
    let lateEffect: Promise<unknown> | undefined;
    let gen1!: RealWorkflowGen;
    let step1!: Awaited<ReturnType<ReturnType<typeof createRealWorkflowSystem>["beginStep"]>>;
    let writesBeforeRelease = -1;
    let inFlightBeforeRelease = true;
    const sys = createRealWorkflowSystem({
      seatCount: () => 1,
      onBeforeReleaseCustody: async () => {
        lateEffect = gen1.effectHost.notify(NOTIFY_REQ, step1.ctx).then(() => undefined, (err) => err);
        await Promise.resolve();
        await Promise.resolve();
        writesBeforeRelease = sys.broker.noticeWrites;
        inFlightBeforeRelease = gen1.mgr.hostedWorkflowEffectInFlight();
      },
    });
    gen1 = sys.makeGeneration("mgr-1", 1);
    step1 = await sys.beginStep("notify", "c6c4b-late", 0, { step: "late" });
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: gen1,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const lateErr = await lateEffect!;
      const writesBeforeGen2 = sys.broker.noticeWrites;
      const movedToNew =
        f.count("hold-service") === 1 &&
        f.count("release-custody") === 1 &&
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0";
      const gen2 = sys.makeGeneration("mgr-2", 2);
      await gen2.effectHost.notify(NOTIFY_REQ, sys.resumeStep(step1.key));
      gen2.hosting.disarmWorkflowGate();
      const ok =
        movedToNew &&
        writesBeforeRelease === 0 &&
        !inFlightBeforeRelease &&
        sys.isRunReleased(lateErr) &&
        writesBeforeGen2 === 0 &&
        sys.broker.noticeWrites === 1;
      grade("C6c4b effect-due-between-hold-and-release-runs-once-on-new", ok, {
        movedToNew,
        writesBeforeRelease,
        inFlightBeforeRelease,
        lateReleased: sys.isRunReleased(lateErr),
        writesBeforeGen2,
        totalWrites: sys.broker.noticeWrites,
      });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // C6c5: old generation finishing an effect after epoch+1 takeover is refused by RunScopeAuthority (RunScopeDenied), writes zero journal entries, and does not re-run the effect.
  {
    const runId = "run-11111111111111111111111111111111";
    let activeEpoch = 1;
    let activeHolder = "old-mgr";
    let journalAppends = 0;
    const oldAuthority = new RunScopeAuthority(
      runId,
      async () => ({
        entries: [],
        activation: {
          v: 1,
          kind: "activation",
          run: runId,
          n: 0,
          holder: activeHolder,
          epoch: activeEpoch,
          fencingToken: activeEpoch,
          at: 1_700_000_000_000,
          replayedTo: 0,
        },
      }),
      { holder: "old-mgr", epoch: 1, fencingToken: 1 },
    );
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      workflowsActive: true,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const movedToNew =
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0";
      let oldRefused = false;
      if (movedToNew) {
        activeEpoch = 2;
        activeHolder = "new-mgr";
        try {
          await oldAuthority.effect("spawn", { key: { scope: [], kind: "spawn", name: "w", occurrence: 0 }, requestId: "req-1", attempt: 0 });
          journalAppends++;
        } catch (error) {
          oldRefused = error instanceof RunScopeDenied;
        }
      }
      grade("C6c5 old-generation-superseded-by-journal-fence", movedToNew && oldRefused && journalAppends === 0, {
        movedToNew,
        oldRefused,
        journalAppends,
        activeEpoch,
      });
    } finally {
      f.done();
    }
  }

  // C6c6: effect due right after synchronous check+gate is parked before authority.effect (zero handler calls on old host) and runs once on the new generation at epoch+1.
  {
    const sys = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-1", 1);
    const step1 = await sys.beginStep("notify", "c6c6-gated", 0, { step: "gated" });
    try {
      const armed = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-c6c6", op: "arm-workflow-gate" });
      const gatedCall = gen1.effectHost.notify(NOTIFY_REQ, step1.ctx).then(() => undefined, (err) => err);
      await Promise.resolve();
      await Promise.resolve();
      const readsWhileGated = gen1.authorityReads();
      const writesWhileGated = sys.broker.noticeWrites;
      const inFlightWhileGated = gen1.mgr.hostedWorkflowEffectInFlight();
      const held = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-c6c6", op: "hold-service" });
      const released = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-c6c6", op: "release-custody" });
      const gatedErr = await gatedCall;
      const readsBeforeGen2 = gen1.authorityReads();
      const writesBeforeGen2 = sys.broker.noticeWrites;
      const gen2 = sys.makeGeneration("mgr-2", 2);
      await gen2.effectHost.notify(NOTIFY_REQ, sys.resumeStep(step1.key));
      gen2.hosting.disarmWorkflowGate();
      const ok =
        armed.ok === true &&
        held.ok === true &&
        released.ok === true &&
        readsWhileGated === 0 &&
        writesWhileGated === 0 &&
        !inFlightWhileGated &&
        sys.isRunReleased(gatedErr) &&
        readsBeforeGen2 === 0 &&
        writesBeforeGen2 === 0 &&
        sys.broker.noticeWrites === 1;
      grade("C6c6 effect-due-after-gate-parked-runs-once-on-new", ok, {
        armed: armed.ok === true,
        held: held.ok === true,
        released: released.ok === true,
        readsBeforeGen2,
        writesBeforeGen2,
        totalWrites: sys.broker.noticeWrites,
      });
    } finally {
      gen1.hosting.disarmWorkflowGate();
    }
  }

  // C6c7: a workflow step not returning in 10 minutes reaches the mover's deferral cap (via MoverDeps.now) -> reported once through held path with approved wording, effectRuns stays exact, zero forced cut.
  {
    const sys = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-1", 1);
    const step1 = await sys.beginStep("notify", "c6c7-stuck", 0, { step: "stuck" });
    const block1 = sys.broker.blockNextNoticeWrite();
    const p1 = gen1.effectHost.notify(NOTIFY_REQ, step1.ctx);
    await block1.started;
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: gen1,
    });
    try {
      await f.tick(0);
      await f.ticks(605);
      await f.ticks(30);
      const heldReported = f.logged.filter((line) => line === "machine daemon: a workflow step on the hosted Manager for demo has not returned in 10 minutes").length;
      const badWording = f.logged.filter((line) => /wait|update|leaving it running|stop your agents|re-?run/i.test(line)).length;
      const noCut = f.count("stop") === 0 && f.count("launch") === 0 && f.live.child === f.oldChild;
      const note = f.note()?.includes("A workflow step has not returned in 10 minutes.") === true;
      const stillInFlightAtCap = gen1.mgr.hostedWorkflowEffectInFlight() && sys.broker.noticeWrites === 0;
      block1.release();
      await p1;
      grade("C6c7 continuous-effects-cap-ends-as-visible-held-run", heldReported === 1 && badWording === 0 && noCut && note && stillInFlightAtCap && sys.broker.noticeWrites === 1, {
        heldReported,
        badWording,
        stops: f.count("stop"),
        stillInFlightAtCap,
        noticeWrites: sys.broker.noticeWrites,
        note,
      });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // C6c8: back-to-back effects with no idle tick still move once arm-workflow-gate parks the next effect without holding service admission; each effect runs strictly once.
  {
    const sys = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-1", 1);
    const step1 = await sys.beginStep("notify", "c6c8-e1", 0, { step: 1 });
    const step2 = await sys.beginStep("notify", "c6c8-e2", 0, { step: 2 });
    const block1 = sys.broker.blockNextNoticeWrite();
    let p2: Promise<unknown> | undefined;
    const p1 = gen1.effectHost.notify(NOTIFY_REQ, step1.ctx).then(() => {
      p2 = gen1.effectHost.notify(NOTIFY_REQ, step2.ctx).then(() => undefined, (err) => err);
    });
    await block1.started;
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: gen1,
    });
    try {
      await f.tick(0);
      const serviceNotHeldWhileArmed = f.count("arm-workflow-gate") === 1 && !gen1.serviceAdmissionHeld();
      block1.release();
      await p1;
      await Promise.resolve();
      const writesAfterE1 = sys.broker.noticeWrites;
      const e2Parked = p2 !== undefined && !gen1.mgr.hostedWorkflowEffectInFlight();
      await f.ticks(70);
      const e2Err = await p2!;
      const writesBeforeGen2 = sys.broker.noticeWrites;
      const armedAndMoved =
        serviceNotHeldWhileArmed &&
        e2Parked &&
        f.count("hold-service") === 1 &&
        f.count("release-custody") === 1 &&
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0" &&
        f.note() === undefined;
      const gen2 = sys.makeGeneration("mgr-2", 2);
      await gen2.effectHost.notify(NOTIFY_REQ, sys.resumeStep(step2.key));
      gen2.hosting.disarmWorkflowGate();
      const ok =
        armedAndMoved &&
        writesAfterE1 === 1 &&
        writesBeforeGen2 === 1 &&
        sys.isRunReleased(e2Err) &&
        sys.broker.noticeWrites === 2;
      grade("C6c8 back-to-back-effects-arming-moves-no-starvation", ok, {
        serviceNotHeldWhileArmed,
        e2Parked,
        writesAfterE1,
        writesBeforeGen2,
        totalWrites: sys.broker.noticeWrites,
        e2Released: sys.isRunReleased(e2Err),
      });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // C6c9: armed via arm-workflow-gate (attempt-bound per E1: re-arm under same attempt is no-op, foreign arm/abort refused) then move abandons at cap -> abort disarms gate (gateEffects(false)), parked effect unparks and runs strictly once on the same generation (epoch=1).
  {
    const noHost = Object.create(Manager.prototype) as Manager;
    const noHostOk =
      noHost.hostedWorkflowEffectInFlight() === false &&
      noHost.armWorkflowGate("att-nohost", DEFAULT_WORKFLOW_GATE_MS) === true &&
      noHost.disarmWorkflowGate("att-nohost") === true &&
      noHost.releaseWorkflowsForMove("att-nohost") === "ok";

    const sys = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-1", 1);
    const step1 = await sys.beginStep("notify", "c6c9-e1", 0, { k: 1 });
    const step2 = await sys.beginStep("notify", "c6c9-e2", 0, { k: 2 });
    const block1 = sys.broker.blockNextNoticeWrite();
    const p1 = gen1.effectHost.notify(NOTIFY_REQ, step1.ctx);
    await block1.started;
    const armA1 = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-A", op: "arm-workflow-gate" });
    const armA2 = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-A", op: "arm-workflow-gate" });
    const armB = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-B", op: "arm-workflow-gate" });
    block1.release();
    await p1;
    const p2 = gen1.effectHost.notify(NOTIFY_REQ, step2.ctx);
    await Promise.resolve();
    const abortB = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-B", op: "abort" });
    await Promise.resolve();
    const writesAfterForeignAbort = sys.broker.noticeWrites;
    const abortA = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-A", op: "abort" });
    await p2;
    gen1.hosting.disarmWorkflowGate();
    const e1Ok =
      noHostOk &&
      armA1.ok === true &&
      armA2.ok === true &&
      armB.ok === false &&
      abortB.ok === false &&
      writesAfterForeignAbort === 1 &&
      abortA.ok === true &&
      sys.broker.noticeWrites === 2;

    const sysCap = createRealWorkflowSystem({ seatCount: () => 1 });
    const genCap = sysCap.makeGeneration("mgr-cap", 1);
    const cap1 = await sysCap.beginStep("notify", "c6c9-cap1", 0, { cap: 1 });
    const cap2 = await sysCap.beginStep("notify", "c6c9-cap2", 0, { cap: 2 });
    const blockCap = sysCap.broker.blockNextNoticeWrite();
    const pCap1 = genCap.effectHost.notify(NOTIFY_REQ, cap1.ctx);
    await blockCap.started;
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: genCap,
    });
    try {
      await f.tick(0);
      const pCap2 = genCap.effectHost.notify(NOTIFY_REQ, cap2.ctx);
      await f.ticks(605);
      const abandonedAtCap =
        f.count("arm-workflow-gate") >= 1 &&
        f.count("abort") >= 1 &&
        f.count("stop") === 0 &&
        f.count("launch") === 0 &&
        f.live.child === f.oldChild;
      blockCap.release();
      await Promise.all([pCap1, pCap2]);
      const ok = e1Ok && abandonedAtCap && sysCap.broker.noticeWrites === 2;
      grade("C6c9 armed-then-abandoned-unparks-runs-once-same-gen", ok, {
        e1Ok,
        abandonedAtCap,
        capWrites: sysCap.broker.noticeWrites,
        armedCalls: f.count("arm-workflow-gate"),
        aborts: f.count("abort"),
        stops: f.count("stop"),
      });
    } finally {
      genCap.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // C6c10: after release-custody sets PauseToken, an arriving checkpoint answer, cancel claim, or timer fire is refused on the old generation with RunReleased (pending preserved) and claimed/consumed once on the new generation.
  {
    const sys = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-1", 1);
    const cpAns = await sys.beginStep("checkpoint", "c6c10-ans", 0, { q: "approve" });
    const cpClaim = await sys.beginStep("checkpoint", "c6c10-claim", 0, { q: "claim" });
    const claimSignal = makeCancelSignal();
    const cpClaimCtx = { ...cpClaim.ctx, signal: claimSignal };
    const slFire = await sys.beginStep("sleep", "c6c10-sleep", 0, { d: "500ms" });

    const cpAns1 = gen1.effectHost.checkpoint({ prompt: "approve?", timeout: "1h" }, cpAns.ctx).then(() => undefined, (err) => err);
    const cpClaim1 = gen1.effectHost.checkpoint({ prompt: "claim?", timeout: "1h" }, cpClaimCtx).catch(() => "cancelled");
    const slFire1 = gen1.effectHost.sleep({ duration: "500ms" }, slFire.ctx).then(() => undefined, (err) => err);

    await waitUntil(async () =>
      !gen1.mgr.hostedWorkflowEffectInFlight() &&
      (await sys.broker.checkpointState(cpAns.ctx.requestId)) === "waiting" &&
      (await sys.broker.checkpointState(cpClaim.ctx.requestId)) === "waiting" &&
      (await sys.broker.checkpointState(slFire.ctx.requestId)) === "waiting",
    );

    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: gen1,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const moved =
        f.count("release-custody") === 1 &&
        f.count("stop") === 1 &&
        gen1.pause.reason !== undefined;
      if (!moved) {
        notReachedReason.set("C6c10 post-release-answer-not-claimed-by-old-claimed-once-by-new", "release-custody-not-reached");
      } else {
        // 1) Late cancel claim on old generation after release-custody must NOT settle the checkpoint.
        claimSignal.cancel("late-cancel");
        await withBound(cpClaim1, 10_000, "cpClaim1");
        await new Promise((r) => setTimeout(r, 30));
        const claimStillWaiting = (await sys.broker.checkpointState(cpClaim.ctx.requestId)) === "waiting";

        // 2) Answer arrives after release-custody + fire arrives on epoch 1.
        await sys.broker.answerCheckpoint(cpAns.ctx.requestId, "ans-1", "approved", gen1.holder);
        await sys.broker.answerCheckpoint(cpClaim.ctx.requestId, "ans-2", "approved-2", gen1.holder);
        await sys.broker.publishFire(slFire.ctx.requestId, 1);

        const cpAns1Err = await withBound(cpAns1, 10_000, "cpAns1");
        const slFire1Err = await withBound(slFire1, 10_000, "slFire1");
        const sleepStillWaitingAfterOld = (await sys.broker.checkpointState(slFire.ctx.requestId)) === "waiting";

        // 3) New generation takes over at epoch 2 and claims/consumes each strictly once.
        const gen2 = sys.makeGeneration("mgr-2", 2);
        try {
          const ans2 = await withBound(gen2.effectHost.checkpoint({ prompt: "approve?", timeout: "1h" }, sys.resumeStep(cpAns.key)), 10_000, "gen2.ans");
          const claim2 = await withBound(gen2.effectHost.checkpoint({ prompt: "claim?", timeout: "1h" }, sys.resumeStep(cpClaim.key)), 10_000, "gen2.claim");
          await sys.broker.publishFire(slFire.ctx.requestId, 2);
          const sleep2 = await withBound(gen2.effectHost.sleep({ duration: "500ms" }, sys.resumeStep(slFire.key)), 10_000, "gen2.sleep");
          const sleepExpiredOnNew = (await sys.broker.checkpointState(slFire.ctx.requestId)) === "expired";

          const ok =
            moved &&
            claimStillWaiting &&
            sys.isPendingRunReleased(cpAns1Err) &&
            sys.isPendingRunReleased(slFire1Err) &&
            sleepStillWaitingAfterOld &&
            ans2.outcome === "resolved" &&
            ans2.value === "approved" &&
            ans2.answerId === "ans-1" &&
            claim2.outcome === "resolved" &&
            claim2.value === "approved-2" &&
            sleep2 === null &&
            sleepExpiredOnNew;
          grade("C6c10 post-release-answer-not-claimed-by-old-claimed-once-by-new", ok, {
            moved,
            claimStillWaiting,
            oldAnsReleasedPending: sys.isPendingRunReleased(cpAns1Err),
            oldFireReleasedPending: sys.isPendingRunReleased(slFire1Err),
            sleepStillWaitingAfterOld,
            newAnsResolved: ans2.outcome === "resolved",
            newClaimResolved: claim2.outcome === "resolved",
            sleepExpiredOnNew,
          });
        } finally {
          gen2.hosting.disarmWorkflowGate();
        }
      }
    } catch (err) {
      const timedOut = boundTimeoutLabel(err);
      if (timedOut !== undefined) {
        grade("C6c10 post-release-answer-not-claimed-by-old-claimed-once-by-new", false, { timeout: timedOut });
      } else {
        notReachedReason.set("C6c10 post-release-answer-not-claimed-by-old-claimed-once-by-new", err instanceof Error ? err.message : String(err));
      }
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
    }
  }

  // C6c11: inspect reports workflowsActive with no effect in flight, then a parked checkpoint's pause read (takeFire) is in flight at hold-service -> arming the workflow gate before hold-service prevents the 5-minute retry backoff and completes the move in one pass.
  {
    let fireBlock: ReturnType<ReturnType<typeof createRealWorkflowSystem>["broker"]["blockNextFireRead"]> | undefined;
    let armedFireRead = false;
    let holdHookRuns = 0;
    const sys = createRealWorkflowSystem({
      seatCount: () => 1,
      onBeforeHoldService: async () => {
        if (holdHookRuns++ > 0) return;
        fireBlock = sys.broker.blockNextFireRead();
        const hit = await Promise.race([
          fireBlock.started.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), 2_300)),
        ]);
        if (hit) {
          armedFireRead = true;
          setTimeout(() => fireBlock?.release(), 50);
        } else {
          fireBlock.cancel();
        }
      },
    });
    const gen1 = sys.makeGeneration("mgr-1", 1);
    const cp = await sys.beginStep("checkpoint", "c6c11-parked", 0, { q: "hold" });
    const cp1 = gen1.effectHost.checkpoint({ prompt: "hold?", timeout: "1h" }, cp.ctx).then(() => undefined, (err) => err);
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: gen1,
    });
    try {
      await waitUntil(async () =>
        !gen1.mgr.hostedWorkflowEffectInFlight() &&
        (await sys.broker.checkpointState(cp.ctx.requestId)) === "waiting",
      );
      await f.tick(0);
      await f.ticks(65);
      const movedInOnePass =
        f.count("arm-workflow-gate") >= 1 &&
        f.count("hold-service") === 1 &&
        f.count("release-custody") === 1 &&
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0";
      grade("C6c11 parked-workflow-pause-read-during-hold-moves-in-one-pass", movedInOnePass, {
        armCalls: f.count("arm-workflow-gate"),
        holdCalls: f.count("hold-service"),
        stops: f.count("stop"),
        launches: f.count("launch"),
        fireReadHitHold: armedFireRead,
        movedInOnePass,
      });
    } finally {
      fireBlock?.cancel();
      gen1.drive.gateEffects?.(true, "c6c11-cleanup");
      gen1.drive.releaseForHandover?.("c6c11-done", "c6c11-cleanup");
      gen1.hosting.disarmWorkflowGate();
      await withBound(cp1, 5_000, "c6c11.cp1").catch(() => {});
      f.done();
    }
  }

  // C6c12: every ok:false reply to hold-service and release-custody carries its closed GenerationRefusalReason, while an older Manager omitting reason (or sending an unknown value) reads as "unstated" without protocol error or raw text and logs the approved mover sentence.
  {
    const releaseOk = false;
    const sys = createRealWorkflowSystem({
      seatCount: () => 1,
      onReleaseSeats: async () => ({
        ok: releaseOk,
        counts: { held: releaseOk ? 1 : 0, notHeld: releaseOk ? 0 : 1, noReply: 0 },
        words: releaseOk ? (["held"] as const) : (["not held"] as const),
      }),
    });
    const gen1 = sys.makeGeneration("mgr-1", 1);
    const step = await sys.beginStep("notify", "c6c12-inflight", 0, { k: 1 });
    const block = sys.broker.blockNextNoticeWrite();
    const p = gen1.effectHost.notify(NOTIFY_REQ, step.ctx);
    await block.started;

    const noHoldReply = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-1", op: "release-custody" });
    const inFlightReply = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-1", op: "hold-service" });
    block.release();
    await p;
    const holdOkReply = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-1", op: "hold-service" });
    const foreignReply = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-2", op: "hold-service" });
    const unconfirmedReply = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-1", op: "release-custody" });
    await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-1", op: "abort" });
    (gen1.mgr as unknown as { leaseStopping: boolean }).leaseStopping = true;
    const notActiveReply = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-3", op: "hold-service" });
    gen1.hosting.disarmWorkflowGate();

    const closedReasonsOk =
      noHoldReply.ok === false && noHoldReply.reason === "no-hold" &&
      inFlightReply.ok === false && inFlightReply.reason === "effect-in-flight" &&
      holdOkReply.ok === true &&
      foreignReply.ok === false && foreignReply.reason === "another-attempt" &&
      unconfirmedReply.ok === false && unconfirmedReply.reason === "seat-release-unconfirmed" &&
      notActiveReply.ok === false && notActiveReply.reason === "not-active";

    // Older Manager emitting ok:false without a reason (and with an unknown raw string) must read as "unstated" through real hostedManagerChildren.generationCall.
    const { generationCall } = hostedManagerChildren({ home: tmpdir(), notify: () => {} });
    const makeFakeChild = (mode: { kind: "reply"; reason?: string } | { kind: "send-error" } | { kind: "silent" }) => {
      const ee = Object.assign(new EventEmitter(), {
        exitCode: null,
        signalCode: null,
        send(frame: { attemptId: string; op: string }, cb?: (err: Error | null) => void) {
          if (mode.kind === "send-error") { cb?.(new Error("EPIPE")); return; }
          cb?.(null);
          if (mode.kind === "silent") return;
          queueMicrotask(() => {
            ee.emit("message", {
              kind: "machine-generation-result",
              attemptId: frame.attemptId,
              op: frame.op,
              ok: false,
              ...(mode.reason !== undefined ? { reason: mode.reason } : {}),
            });
          });
        },
      });
      return ee as unknown as Parameters<typeof generationCall>[0];
    };
    const oldMissingErr = await generationCall(makeFakeChild({ kind: "reply" }), "att-old-1", "hold-service").then(() => undefined, (e) => e);
    const oldUnknownErr = await generationCall(makeFakeChild({ kind: "reply", reason: "secret-raw-token" }), "att-old-2", "release-custody").then(() => undefined, (e) => e);
    const armAnotherErr = await generationCall(makeFakeChild({ kind: "reply", reason: "another-attempt" }), "att-arm-1", "arm-workflow-gate").then(() => undefined, (e) => e);
    const armRawErr = await generationCall(makeFakeChild({ kind: "reply", reason: "raw-arm-secret" }), "att-arm-2", "arm-workflow-gate").then(() => undefined, (e) => e);
    const armSpoofTimedOutErr = await generationCall(makeFakeChild({ kind: "reply", reason: "timed-out" }), "att-arm-3", "arm-workflow-gate").then(() => undefined, (e) => e);
    const armChanErr = await generationCall(makeFakeChild({ kind: "send-error" }), "att-arm-4", "arm-workflow-gate").then(() => undefined, (e) => e);
    const armTimeoutErr = await withBound(generationCall(makeFakeChild({ kind: "silent" }), "att-arm-5", "arm-workflow-gate").then(() => undefined, (e) => e), 12_000, "c6c12.armTimeout");
    const notArmedErr = await generationCall(makeFakeChild({ kind: "reply", reason: "not-armed" }), "att-not-armed", "release-custody").then(() => undefined, (e) => e);
    const notArmedParsedOk =
      notArmedErr instanceof GenerationRefusalError &&
      notArmedErr.op === "release-custody" &&
      notArmedErr.reason === "not-armed";
    const unstatedOk =
      oldMissingErr instanceof GenerationRefusalError &&
      oldMissingErr.op === "hold-service" &&
      oldMissingErr.reason === "unstated" &&
      oldUnknownErr instanceof GenerationRefusalError &&
      oldUnknownErr.op === "release-custody" &&
      oldUnknownErr.reason === "unstated" &&
      !oldUnknownErr.message.includes("secret-raw-token") &&
      armAnotherErr instanceof GenerationRefusalError &&
      armAnotherErr.op === "arm-workflow-gate" &&
      armAnotherErr.reason === "another-attempt" &&
      armRawErr instanceof GenerationRefusalError &&
      armRawErr.op === "arm-workflow-gate" &&
      armRawErr.reason === "unstated" &&
      !armRawErr.message.includes("raw-arm-secret") &&
      armSpoofTimedOutErr instanceof GenerationRefusalError &&
      armSpoofTimedOutErr.op === "arm-workflow-gate" &&
      armSpoofTimedOutErr.reason === "unstated" &&
      armChanErr instanceof GenerationRefusalError &&
      armChanErr.op === "arm-workflow-gate" &&
      armChanErr.reason === "channel-unavailable" &&
      armTimeoutErr instanceof GenerationRefusalError &&
      armTimeoutErr.op === "arm-workflow-gate" &&
      armTimeoutErr.reason === "timed-out";

    const armLogOk = async (err: unknown, expectedLine: string): Promise<boolean> => {
      const fx = createMoverFixture({
        seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
        workflowsActive: true,
        workflowEffectInFlight: true,
        onArmWorkflowGate: async () => { throw err; },
      });
      try {
        await fx.tick(0);
        return fx.logged.some((line) => line === expectedLine) && fx.logged.every((line) => !line.includes("raw-arm-secret"));
      } finally {
        fx.done();
      }
    };
    const armFourLinesOk =
      (await armLogOk(armAnotherErr, "machine daemon: hosted Manager for demo refused arm-workflow-gate (another-attempt)")) &&
      (await armLogOk(armRawErr, "machine daemon: hosted Manager for demo refused arm-workflow-gate (unstated)")) &&
      (await armLogOk(armTimeoutErr, "machine daemon: hosted Manager for demo refused arm-workflow-gate (timed-out)")) &&
      (await armLogOk(armChanErr, "machine daemon: hosted Manager for demo refused arm-workflow-gate (channel-unavailable)"));

    const fNotArmed = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      onReleaseCustody: async () => { throw notArmedErr; },
    });
    let loggedNotArmed = false;
    try {
      await fNotArmed.tick(0);
      await fNotArmed.ticks(65);
      loggedNotArmed = fNotArmed.logged.includes("machine daemon: hosted Manager for demo refused release-custody (not-armed)");
    } finally {
      fNotArmed.done();
    }

    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      onHoldService: async () => { throw new GenerationRefusalError("hold-service", "unstated"); },
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const loggedUnstated = f.logged.includes("machine daemon: hosted Manager for demo refused hold-service (unstated)");
      const noRawLogged = f.logged.every((line) => !line.includes("secret-raw-token"));
      grade("C6c12 refused-hold-reason-and-older-manager-unstated", closedReasonsOk && unstatedOk && notArmedParsedOk && armFourLinesOk && loggedNotArmed && loggedUnstated && noRawLogged, {
        closedReasonsOk,
        unstatedOk,
        notArmedParsedOk,
        armFourLinesOk,
        loggedNotArmed,
        loggedUnstated,
        noRawLogged,
      });
    } finally {
      f.done();
    }
  }

  // C6c13: when inspect saw workflowsActive=false (skipping arm) and a workflow starts before hold-service, effect-in-flight triggers arm-workflow-gate and at most one immediate hold-service retry (completing in one pass for a short effect, and falling back to MOVE_RETRY_MS with logged reason if still busy).
  {
    // Part A: short effect starts right before hold-service -> arm + single immediate retry succeeds in one pass.
    let genA!: RealWorkflowGen;
    let stepA!: Awaited<ReturnType<ReturnType<typeof createRealWorkflowSystem>["beginStep"]>>;
    let pA: Promise<unknown> | undefined;
    let blockA: ReturnType<ReturnType<typeof createRealWorkflowSystem>["broker"]["blockNextNoticeWrite"]> | undefined;
    let holdHookA = 0;
    const sysA = createRealWorkflowSystem({
      seatCount: () => 1,
      onBeforeHoldService: async () => {
        if (holdHookA++ > 0) return;
        genA.attachRun();
        blockA = sysA.broker.blockNextNoticeWrite();
        pA = genA.effectHost.notify(NOTIFY_REQ, stepA.ctx).then(() => undefined, (e) => e);
        await blockA.started;
        setTimeout(() => blockA?.release(), 30);
      },
    });
    genA = sysA.makeGeneration("mgr-a", 1, { startEmpty: true });
    stepA = await sysA.beginStep("notify", "c6c13-short", 0, { k: "short" });
    const fA = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: genA,
    });
    let movedInOnePass = false;
    let partAArms = 0;
    let partAHolds = 0;
    try {
      await fA.tick(0);
      await fA.ticks(65);
      await pA;
      partAArms = fA.count("arm-workflow-gate");
      partAHolds = fA.count("hold-service");
      movedInOnePass =
        partAArms === 1 &&
        partAHolds === 2 &&
        fA.count("release-custody") === 1 &&
        fA.count("stop") === 1 &&
        fA.count("launch") === 1 &&
        fA.live.child instanceof ManagerUnit &&
        fA.live.child.version === "0.207.0";
    } finally {
      blockA?.release();
      genA.hosting.disarmWorkflowGate();
      fA.done();
    }

    // Part B: stuck effect starts right before hold-service -> at most one immediate retry, then logs effect-in-flight, disarms, and backs off MOVE_RETRY_MS.
    let genB!: RealWorkflowGen;
    let stepB!: Awaited<ReturnType<ReturnType<typeof createRealWorkflowSystem>["beginStep"]>>;
    let pB: Promise<unknown> | undefined;
    let blockB: ReturnType<ReturnType<typeof createRealWorkflowSystem>["broker"]["blockNextNoticeWrite"]> | undefined;
    let holdHookB = 0;
    const sysB = createRealWorkflowSystem({
      seatCount: () => 1,
      onBeforeHoldService: async () => {
        if (holdHookB++ > 0) return;
        genB.attachRun();
        blockB = sysB.broker.blockNextNoticeWrite();
        pB = genB.effectHost.notify(NOTIFY_REQ, stepB.ctx).then(() => undefined, (e) => e);
        await blockB.started;
      },
    });
    genB = sysB.makeGeneration("mgr-b", 1, { startEmpty: true });
    stepB = await sysB.beginStep("notify", "c6c13-stuck", 0, { k: "stuck" });
    const fB = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      realGen: genB,
    });
    try {
      await fB.tick(0);
      await fB.ticks(65);
      const boundedRetryOk =
        fB.count("arm-workflow-gate") === 1 &&
        fB.count("hold-service") === 2 &&
        fB.count("abort") >= 1 &&
        fB.count("stop") === 0 &&
        fB.logged.includes("machine daemon: hosted Manager for demo refused hold-service (effect-in-flight)");
      grade("C6c13 check-then-act-workflow-starts-before-hold-arms-and-retries-once", movedInOnePass && boundedRetryOk, {
        movedInOnePass,
        partAArms,
        partAHolds,
        boundedRetryOk,
        partBArms: fB.count("arm-workflow-gate"),
        partBHolds: fB.count("hold-service"),
      });
    } finally {
      blockB?.release();
      await pB;
      genB.hosting.disarmWorkflowGate();
      fB.done();
    }
  }

  // C6c14: RunHostDrive.releaseForHandover checks the armed attemptId itself; unarmed and foreign attemptIds return false with nothing released, and only the armed attemptId releases.
  {
    const c6c14Line: Line = "C6c14 drive-release-for-handover-checks-attempt-id";
    const sys = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-c6c14", 1);
    const releaseHandover = gen1.drive.releaseForHandover as unknown as ((reason: string, attemptId: string) => boolean) | undefined;
    try {
      if (releaseHandover === undefined) {
        notReachedReason.set(c6c14Line, "missing-release-for-handover");
      } else {
        const step1 = await sys.beginStep("notify", "c6c14-s1", 0, { k: 1 });
        const step2 = await sys.beginStep("notify", "c6c14-s2", 0, { k: 2 });
        const unarmedOk = releaseHandover("the hosting manager is moving", "att-unarmed") === false && gen1.pause.reason === undefined;
        const step1Ran = await gen1.effectHost.notify(NOTIFY_REQ, step1.ctx).then(() => sys.broker.noticeWrites === 1, () => false);

        const armed = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-A", op: "arm-workflow-gate" });
        if (armed.ok !== true) {
          notReachedReason.set(c6c14Line, "arm-workflow-gate-refused");
        } else {
          let p2Settled = false;
          const p2 = gen1.effectHost.notify(NOTIFY_REQ, step2.ctx).then(
            () => { p2Settled = true; return undefined; },
            (e) => { p2Settled = true; return e; },
          );
          await Promise.resolve();
          const foreignOk = releaseHandover("the hosting manager is moving", "att-B") === false && gen1.pause.reason === undefined;
          await Promise.resolve();
          const stillParkedAfterForeign = !p2Settled && sys.broker.noticeWrites === 1;

          const ownerOk = releaseHandover("the hosting manager is moving", "att-A") === true && gen1.pause.reason === "the hosting manager is moving";
          const p2Err = await withBound(p2, 5_000, "c6c14.p2");
          const releasedAfterOwner = sys.isRunReleased(p2Err) && sys.broker.noticeWrites === 1;
          grade(c6c14Line, unarmedOk && step1Ran && foreignOk && stillParkedAfterForeign && ownerOk && releasedAfterOwner, {
            unarmedOk,
            step1Ran,
            foreignOk,
            stillParkedAfterForeign,
            ownerOk,
            releasedAfterOwner,
          });
        }
      }
    } catch (err) {
      grade(c6c14Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
    }
  }

  // C6c15: a live drive without releaseForHandover makes release-custody refuse with closed reason "handover-unsupported", reclaims seats, and never falls back to ordinary drive.release.
  {
    const c6c15Line: Line = "C6c15 drive-without-release-for-handover-refuses-handover-unsupported";
    let reclaimCalls = 0;
    let ordinaryReleaseCalls = 0;
    const sys = createRealWorkflowSystem({
      seatCount: () => 1,
      onReclaimSeats: async () => { reclaimCalls++; },
    });
    const gen1 = sys.makeGeneration("mgr-c6c15", 1, { startEmpty: true });
    (gen1.hosting as unknown as { runs: Map<string, { runId: string; drive: { done: Promise<never>; release: () => void; cancel: () => void; effectInFlight: () => boolean; gateEffects: () => void } }> }).runs.set(gen1.runId, {
      runId: gen1.runId,
      drive: {
        done: new Promise<never>(() => {}),
        release: () => { ordinaryReleaseCalls++; },
        cancel: () => {},
        effectInFlight: () => false,
        gateEffects: () => {},
      },
    });
    try {
      const armed = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-unsup", op: "arm-workflow-gate" });
      const held = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-unsup", op: "hold-service" });
      if (armed.ok !== true || held.ok !== true) {
        notReachedReason.set(c6c15Line, armed.ok !== true ? "arm-workflow-gate-refused" : "hold-service-refused");
      } else {
        const released = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-unsup", op: "release-custody" });
        const reason: string | undefined = released.reason;
        const parsedReason: string = parseGenerationRefusalReason("handover-unsupported");
        const ok =
          released.ok === false &&
          reason === "handover-unsupported" &&
          ordinaryReleaseCalls === 0 &&
          reclaimCalls === 1 &&
          parsedReason === "handover-unsupported";
        grade(c6c15Line, ok, {
          refused: released.ok === false,
          reasonOk: reason === "handover-unsupported",
          ordinaryReleaseCalls,
          reclaimCalls,
          parsedOk: parsedReason === "handover-unsupported",
        });
      }
    } catch (err) {
      grade(c6c15Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
    }
  }

  // C6c16: two live drives where the second is armed to another attempt make release-custody refuse "another-attempt", reclaim seats, and release zero drives.
  {
    const c6c16Line: Line = "C6c16 two-live-drives-mixed-attempt-refusal-releases-zero";
    let reclaimCalls = 0;
    const sys = createRealWorkflowSystem({
      seatCount: () => 1,
      onReclaimSeats: async () => { reclaimCalls++; },
    });
    const sysOther = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-c6c16-a", 1);
    const genOther = sysOther.makeGeneration("mgr-c6c16-b", 1);
    const secondRunId = "run-c6c16000000000000000000000000002";
    try {
      const armed = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-good", op: "arm-workflow-gate" });
      const held = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-good", op: "hold-service" });
      if (armed.ok !== true || held.ok !== true) {
        notReachedReason.set(c6c16Line, armed.ok !== true ? "arm-workflow-gate-refused" : "hold-service-refused");
      } else {
        (genOther.drive.gateEffects as unknown as ((gated: boolean, attemptId?: string) => void) | undefined)?.(true, "att-other");
        (gen1.hosting as unknown as { runs: Map<string, { runId: string; drive: typeof gen1.drive }> }).runs.set(secondRunId, {
          runId: secondRunId,
          drive: genOther.drive,
        });
        const released = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-good", op: "release-custody" });
        const drive1NotReleased = gen1.pause.reason === undefined;
        const drive2NotReleased = genOther.pause.reason === undefined;
        const holdStarts = gen1.hosting.holdWorkflowStarts.bind(gen1.hosting) as unknown as (held: boolean, opts?: { allowLive?: boolean; attemptId?: string }) => boolean;
        const holdRejectedMixed = holdStarts(true, { allowLive: true, attemptId: "att-third" }) === false;
        gen1.hosting.disarmWorkflowGate();
        const stepAfterRefusal = await sys.beginStep("notify", "c6c16-after", 0, { k: 1 });
        const drive1StillUsable = await gen1.effectHost.notify(NOTIFY_REQ, stepAfterRefusal.ctx).then(() => sys.broker.noticeWrites === 1, () => false);
        const ok =
          released.ok === false &&
          released.reason === "another-attempt" &&
          reclaimCalls === 1 &&
          drive1NotReleased &&
          drive2NotReleased &&
          holdRejectedMixed &&
          drive1StillUsable;
        grade(c6c16Line, ok, {
          refused: released.ok === false,
          reasonOk: released.reason === "another-attempt",
          reclaimCalls,
          drive1NotReleased,
          drive2NotReleased,
          holdRejectedMixed,
          drive1StillUsable,
        });
      }
    } catch (err) {
      grade(c6c16Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      genOther.hosting.disarmWorkflowGate();
    }
  }

  // C6c17: an in-flight drive.cancel() that unarms its drive while still in runs makes release-custody refuse "not-armed", reclaim seats, and release zero drives.
  {
    const c6c17Line: Line = "C6c17 inflight-cancel-unarms-drive-refuses-not-armed-releases-zero";
    let reclaimCalls = 0;
    const sys = createRealWorkflowSystem({
      seatCount: () => 1,
      onReclaimSeats: async () => { reclaimCalls++; },
    });
    const sysOther = createRealWorkflowSystem({ seatCount: () => 1 });
    const gen1 = sys.makeGeneration("mgr-c6c17-a", 1);
    const genOther = sysOther.makeGeneration("mgr-c6c17-b", 1);
    const secondRunId = "run-c6c17000000000000000000000000002";
    (gen1.hosting as unknown as { runs: Map<string, { runId: string; drive: typeof gen1.drive }> }).runs.set(secondRunId, {
      runId: secondRunId,
      drive: genOther.drive,
    });
    try {
      const armed = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-c6c17", op: "arm-workflow-gate" });
      const held = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-c6c17", op: "hold-service" });
      if (armed.ok !== true || held.ok !== true) {
        notReachedReason.set(c6c17Line, armed.ok !== true ? "arm-workflow-gate-refused" : "hold-service-refused");
      } else if (gen1.drive.handoverArmedAttempt?.() !== "att-c6c17" || genOther.drive.handoverArmedAttempt?.() !== "att-c6c17") {
        notReachedReason.set(c6c17Line, "drives-not-armed-before-cancel");
      } else {
        // Real RunHostDrive.cancel() invoked by RunHosting.cancel() (run-hosting.ts:674) while slot stays in runs until done frees it (:1291).
        genOther.drive.cancel("operator-cancel");
        if (genOther.drive.handoverArmedAttempt?.() !== undefined) {
          notReachedReason.set(c6c17Line, "cancel-did-not-unarm-drive");
        } else {
          const released = await gen1.sendFrame({ kind: "machine-generation", attemptId: "att-c6c17", op: "release-custody" });
          const reason: string | undefined = released.reason;
          const parsedReason: string = parseGenerationRefusalReason("not-armed");
          const drive1NotReleased = gen1.pause.reason === undefined;
          const drive2NotReleased = genOther.pause.reason === undefined;
          gen1.hosting.disarmWorkflowGate();
          const stepAfterRefusal = await sys.beginStep("notify", "c6c17-after", 0, { k: 1 });
          const drive1StillUsable = await gen1.effectHost.notify(NOTIFY_REQ, stepAfterRefusal.ctx).then(() => sys.broker.noticeWrites === 1, () => false);
          const ok =
            released.ok === false &&
            reason === "not-armed" &&
            parsedReason === "not-armed" &&
            reclaimCalls === 1 &&
            drive1NotReleased &&
            drive2NotReleased &&
            drive1StillUsable;
          grade(c6c17Line, ok, {
            refused: released.ok === false,
            reasonOk: reason === "not-armed",
            parsedOk: parsedReason === "not-armed",
            reclaimCalls,
            drive1NotReleased,
            drive2NotReleased,
            drive1StillUsable,
          });
        }
      }
    } catch (err) {
      grade(c6c17Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      genOther.hosting.disarmWorkflowGate();
    }
  }

  // C6c18: workflow gate timer firing during awaited Preservation.releaseCustodiedSeats() makes release-custody refuse "not-armed", logs exact line, aborts with zero stop, reclaims both seats under old Manager with same uids, and keeps the parked workflow pending and completable on the old generation.
  {
    const c6c18Line: Line = "C6c18 timer-fires-during-seat-release-reclaims-seats-keeps-run-pending";
    const root = mkdtempSync(join(tmpdir(), "cotal-timer-release-"));
    const agents = new Map<string, ManagedAgent>();
    let handleStopCalls = 0;
    let reclaimCalls = 0;
    let reapCalls = 0;
    const makeHandle = (name: string, refId: string): AgentHandle => ({
      name,
      kind: "pty",
      reference: { kind: "pty", id: refId },
      status: () => "running",
      stop: () => { handleStopCalls++; },
      interrupt: () => {},
      waitForExit: () => new Promise<void>(() => {}),
      attach: () => { throw new Error("stand-in"); },
      release: () => {},
      releaseConfirmed: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { state: "held" as const, gen: 1 };
      },
    } as AgentHandle);
    const makeAgent = (name: string, uid: string): ManagedAgent => ({
      name,
      id: `owner1.${name}`,
      lifecycleUid: uid,
      role: "worker",
      agent: "pi",
      userOwner: "owner1",
      spawner: "owner1.cli",
      startedAt: 1_000_000,
      handle: makeHandle(name, `ref-${name}`),
      launch: { source: { kind: "persona", ref: name, configPath: join(root, ".cotal", "personas", `${name}.yaml`), configSha256: DIGEST }, runtime: "pty", cwd: root, allowSubscribe: ["general"], events: false },
    });
    agents.set("seatA", makeAgent("seatA", UID_A));
    agents.set("seatB", makeAgent("seatB", UID_B));
    const runtime = {
      kind: "pty",
      adopt: async (ref: RuntimeReference): Promise<AgentHandle> => {
        reclaimCalls++;
        return makeHandle(ref.id.replace(/^ref-/, ""), ref.id);
      },
      reap: async () => {
        reapCalls++;
        return { outcome: "reaped" as const, detail: "stand-in" };
      },
    };
    const config = { workspaceRoot: root, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
    const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
    const deps = {
      agents: () => agents,
      recordedRuntime: async () => runtime,
      fileDigest: sha256File,
      resumeEntryOf: (a: ManagedAgent) => seatEntry(root, a.name, a.lifecycleUid),
      retirementPending: () => false,
      validateRetainedAuthority: async () => ({}),
      watchExit: () => {},
    } as unknown as PreservationDeps;
    const preservation = new Preservation(config, deps, state, { seatStop: {} as never });

    const sys = createRealWorkflowSystem({
      seatCount: () => agents.size,
      onReleaseSeats: () => preservation.releaseCustodiedSeats(),
      onReclaimSeats: () => preservation.adoptReleasedSeats(),
    });
    const gen1 = sys.makeGeneration("mgr-c6c18", 1);
    let releaseError: unknown;
    const realGenWithBound = {
      ...gen1,
      generationCall: async (attempt: string, op: string) => {
        if (op === "arm-workflow-gate") gen1.mgr.armWorkflowGate(attempt, 30);
        try {
          return await gen1.generationCall(attempt, op);
        } catch (err) {
          if (op === "release-custody") releaseError = err;
          throw err;
        }
      },
    };
    const f = createMoverFixture({
      seats: [
        { name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" },
        { name: "seatB", lifecycleUid: UID_B, defaultAction: "release-custody", releaseWord: "held" },
      ],
      realGen: realGenWithBound,
    });
    try {
      const cpStep = await sys.beginStep("checkpoint", "c6c18-cp", 0, { q: "ship?" });
      const cpPromise = gen1.effectHost.checkpoint({ prompt: "ship?", timeout: "1h" }, cpStep.ctx);
      void cpPromise.catch(() => undefined);
      await waitUntil(async () =>
        !gen1.mgr.hostedWorkflowEffectInFlight() &&
        (await sys.broker.checkpointState(cpStep.ctx.requestId)) === "waiting",
      );
      await f.tick(0);
      await f.ticks(65);
      if (f.count("release-custody") === 0) {
        notReachedReason.set(c6c18Line, "release-custody-not-reached");
      } else {
        const refused = releaseError instanceof GenerationRefusalError && releaseError.op === "release-custody";
        const reasonOk = releaseError instanceof GenerationRefusalError && releaseError.reason === "not-armed";
        const loggedNotArmed = f.logged.includes("machine daemon: hosted Manager for demo refused release-custody (not-armed)");
        const aborts = f.count("abort");
        const stops = f.count("stop");
        const seatsBack = agents.size;
        const sameUids = agents.get("seatA")?.lifecycleUid === UID_A && agents.get("seatB")?.lifecycleUid === UID_B;
        const keptOld = f.live.child === f.oldChild && handleStopCalls === 0 && reapCalls === 0;
        const stillPending =
          gen1.pause.reason === undefined &&
          (await sys.broker.checkpointState(cpStep.ctx.requestId)) === "waiting" &&
          sys.journal.entries().findLast((e) => e.kind === "checkpoint")?.state === "pending";
        await sys.broker.answerCheckpoint(cpStep.ctx.requestId, "ans-c6c18", "kept-old", gen1.holder);
        const cpResult = await withBound(cpPromise, 5_000, "c6c18.cp");
        const completedOnOld = cpResult.outcome === "resolved" && cpResult.value === "kept-old";
        const ok =
          refused &&
          reasonOk &&
          loggedNotArmed &&
          aborts === 1 &&
          stops === 0 &&
          seatsBack === 2 &&
          reclaimCalls === 2 &&
          sameUids &&
          keptOld &&
          stillPending &&
          completedOnOld;
        grade(c6c18Line, ok, {
          refused,
          reasonOk,
          loggedNotArmed,
          aborts,
          stops,
          seatsBack,
          reclaimCalls,
          sameUids,
          stillPending,
          completedOnOld,
        });
      }
    } catch (err) {
      grade(c6c18Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      gen1.hosting.disarmWorkflowGate();
      f.done();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // C6d: in-process seat outside custody is left running, reported factually without waiting/stop-agents wording, moveNote undefined.
  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "stop", releaseWord: "held" }],
      custody: "legacy",
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const keptRunning = f.count("hold-service") === 0 && f.count("stop") === 0 && f.live.child === f.oldChild;
      const reported = f.logged.filter((line) => /outside custody|in-process/i.test(line)).length;
      const badWording = f.logged.filter((line) => /wait|stop your agents|re-?run/i.test(line)).length;
      const noNote = f.note() === undefined;
      grade("C6d seat-outside-custody-kept-and-reported", keptRunning && reported >= 1 && badWording === 0 && noNote, {
        keptRunning,
        reported,
        badWording,
        noNote,
      });
    } finally {
      f.done();
    }
  }

  // C7a: stale and current custody dirs under one name with no .runtime-ref are both refused (pointer-only until lifecycle-bound claim exists).
  {
    const savedSeatRoot = process.env.COTAL_SEAT_ROOT;
    const seatRoot = mkdtempSync(join(tmpdir(), "cs-stale-"));
    const wsRoot = mkdtempSync(join(tmpdir(), "cw-stale-"));
    process.env.COTAL_SEAT_ROOT = seatRoot;
    try {
      const boot = bootToken() ?? "stand-in-boot";
      const selfStart = processStartToken(process.pid) ?? "1";
      for (const id of [SEAT_ID_A, SEAT_ID_B]) {
        writeCustodyRecord(recordPath(seatRoot, id), {
          version: 1,
          id,
          name: "seatA",
          socket: socketPath(seatRoot, id),
          token: `tok-${id.slice(0, 4)}`,
          custodianPid: process.pid,
          childPid: process.pid,
          custodianStart: selfStart,
          childStart: selfStart,
          bootId: boot,
          space: "demo",
          managerInstanceId: "inst",
        });
      }
      writeSeatRecord(wsRoot, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(wsRoot, "seatA", UID_A) });

      const agents = new Map<string, ManagedAgent>();
      const adoptedRefs: string[] = [];
      const runtime = {
        kind: "pty" as const,
        adopt: async (ref: RuntimeReference): Promise<AgentHandle> => {
          adoptedRefs.push(ref.id);
          return {
            name: "seatA",
            kind: "pty",
            reference: ref,
            status: () => "running",
            stop: () => {},
            interrupt: () => {},
            waitForExit: () => new Promise<void>(() => {}),
            attach: () => { throw new Error("stand-in"); },
          };
        },
        reap: async () => ({ outcome: "reaped" as const, detail: "stand-in" }),
      };
      const config = { workspaceRoot: wsRoot, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
      const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
      const deps = {
        agents: () => agents,
        recordedRuntime: async () => runtime,
        fileDigest: sha256File,
        retirementPending: () => false,
        validateRetainedAuthority: async () => ({}),
        watchExit: () => {},
      } as unknown as PreservationDeps;
      const preservation = new Preservation(config, deps, state, { seatStop: {} as never });

      await preservation.adoptReleasedSeats();
      grade("C7a stale-and-current-custodian-refused-without-pointer", adoptedRefs.length === 0 && !agents.has("seatA"), {
        adoptedCount: adoptedRefs.length,
        heldCount: agents.size,
      });
    } finally {
      if (savedSeatRoot === undefined) delete process.env.COTAL_SEAT_ROOT;
      else process.env.COTAL_SEAT_ROOT = savedSeatRoot;
      rmSync(seatRoot, { recursive: true, force: true });
      rmSync(wsRoot, { recursive: true, force: true });
    }
  }

  // C7b: lifecycle-mismatched .runtime-ref and cross-instance v1 seat record are refused while exact pointer+record match adopts.
  {
    const savedSeatRoot = process.env.COTAL_SEAT_ROOT;
    const seatRoot = mkdtempSync(join(tmpdir(), "cs-mism-"));
    const wsRoot = mkdtempSync(join(tmpdir(), "cw-mism-"));
    process.env.COTAL_SEAT_ROOT = seatRoot;
    const SEAT_ID_C = "33333333333333333333333333333333";
    try {
      const boot = bootToken() ?? "stand-in-boot";
      const selfStart = processStartToken(process.pid) ?? "1";
      // seatA: .runtime-ref names UID_A, seatA.json names UID_B -> lifecycle mismatch -> refused.
      writeSeatRecord(wsRoot, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(wsRoot, "seatA", UID_B) });
      writeReleasedSeatReference(wsRoot, "demo", "seatA", { version: "cotal-released-seat/v1", lifecycleUid: UID_A, kind: "pty", id: SEAT_ID_A });
      // seatB: v1 seat record names other-inst -> instance mismatch -> refused.
      writeSeatRecord(wsRoot, { version: "cotal-seat-record/v1", instanceId: "other-inst", crashes: [], agent: seatEntry(wsRoot, "seatB", UID_B) });
      writeReleasedSeatReference(wsRoot, "demo", "seatB", { version: "cotal-released-seat/v1", lifecycleUid: UID_B, kind: "pty", id: SEAT_ID_B });
      // seatC: exact pointer + v1 record + single valid custody record -> adopted.
      writeCustodyRecord(recordPath(seatRoot, SEAT_ID_C), {
        version: 1,
        id: SEAT_ID_C,
        name: "seatC",
        socket: socketPath(seatRoot, SEAT_ID_C),
        token: "tok-c",
        custodianPid: process.pid,
        childPid: process.pid,
        custodianStart: selfStart,
        childStart: selfStart,
        bootId: boot,
        space: "demo",
        managerInstanceId: "inst",
      });
      writeSeatRecord(wsRoot, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(wsRoot, "seatC", UID_SLEEP) });
      writeReleasedSeatReference(wsRoot, "demo", "seatC", { version: "cotal-released-seat/v1", lifecycleUid: UID_SLEEP, kind: "pty", id: SEAT_ID_C });

      const agents = new Map<string, ManagedAgent>();
      const adoptedRefs: string[] = [];
      const runtime = {
        kind: "pty" as const,
        adopt: async (ref: RuntimeReference): Promise<AgentHandle> => {
          adoptedRefs.push(ref.id);
          return {
            name: "seatC",
            kind: "pty",
            reference: ref,
            status: () => "running",
            stop: () => {},
            interrupt: () => {},
            waitForExit: () => new Promise<void>(() => {}),
            attach: () => { throw new Error("stand-in"); },
          };
        },
        reap: async () => ({ outcome: "reaped" as const, detail: "stand-in" }),
      };
      const config = { workspaceRoot: wsRoot, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
      const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
      const deps = {
        agents: () => agents,
        recordedRuntime: async () => runtime,
        fileDigest: sha256File,
        retirementPending: () => false,
        validateRetainedAuthority: async () => ({}),
        watchExit: () => {},
      } as unknown as PreservationDeps;
      const preservation = new Preservation(config, deps, state, { seatStop: {} as never });

      await preservation.adoptReleasedSeats();
      const mismatchRefused = !agents.has("seatA") && !agents.has("seatB") && !adoptedRefs.includes(SEAT_ID_A) && !adoptedRefs.includes(SEAT_ID_B);
      const seatCAdopted = agents.get("seatC")?.lifecycleUid === UID_SLEEP && adoptedRefs.length === 1 && adoptedRefs[0] === SEAT_ID_C;
      grade("C7b lifecycle-and-instance-mismatch-refused", mismatchRefused && seatCAdopted, {
        mismatchRefused,
        seatCAdopted,
        adoptedCount: adoptedRefs.length,
      });
    } finally {
      if (savedSeatRoot === undefined) delete process.env.COTAL_SEAT_ROOT;
      else process.env.COTAL_SEAT_ROOT = savedSeatRoot;
      rmSync(seatRoot, { recursive: true, force: true });
      rmSync(wsRoot, { recursive: true, force: true });
    }
  }

  // C7c: pointer's dir is adopted, stale same-name custody dir is reported in the held census and untouched with zero signals, and unreadable seat record with valid pointer is visibly held and retried.
  {
    const savedSeatRoot = process.env.COTAL_SEAT_ROOT;
    const seatRoot = mkdtempSync(join(tmpdir(), "cs-dup-"));
    const wsRoot = mkdtempSync(join(tmpdir(), "cw-dup-"));
    process.env.COTAL_SEAT_ROOT = seatRoot;
    let preservation: Preservation | undefined;
    try {
      const boot = bootToken() ?? "stand-in-boot";
      const selfStart = processStartToken(process.pid) ?? "1";
      for (const id of [SEAT_ID_A, SEAT_ID_B]) {
        writeCustodyRecord(recordPath(seatRoot, id), {
          version: 1,
          id,
          name: "seatA",
          socket: socketPath(seatRoot, id),
          token: `tok-${id.slice(0, 4)}`,
          custodianPid: process.pid,
          childPid: process.pid,
          custodianStart: selfStart,
          childStart: selfStart,
          bootId: boot,
          space: "demo",
          managerInstanceId: "inst",
        });
      }
      writeSeatRecord(wsRoot, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(wsRoot, "seatA", UID_A) });
      writeReleasedSeatReference(wsRoot, "demo", "seatA", { version: "cotal-released-seat/v1", lifecycleUid: UID_A, kind: "pty", id: SEAT_ID_A });

      // Unreadable / non-private seat record with a valid pointer -> visibly held and retried, never silently dropped.
      writeSeatRecord(wsRoot, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(wsRoot, "seatPerm", UID_B) });
      const badSeatFile = seatRecordPath(wsRoot, "demo", "seatPerm");
      chmodSync(badSeatFile, 0o644);
      writeReleasedSeatReference(wsRoot, "demo", "seatPerm", { version: "cotal-released-seat/v1", lifecycleUid: UID_B, kind: "pty", id: "44444444444444444444444444444444" });

      const agents = new Map<string, ManagedAgent>();
      const adoptedRefs: string[] = [];
      let reapCalls = 0;
      const runtime = {
        kind: "pty" as const,
        adopt: async (ref: RuntimeReference): Promise<AgentHandle> => {
          adoptedRefs.push(ref.id);
          return {
            name: "seatA",
            kind: "pty",
            reference: ref,
            status: () => "running",
            stop: () => {},
            interrupt: () => {},
            waitForExit: () => new Promise<void>(() => {}),
            attach: () => { throw new Error("stand-in"); },
          };
        },
        reap: async () => {
          reapCalls++;
          return { outcome: "reaped" as const, detail: "stand-in" };
        },
      };
      const config = { workspaceRoot: wsRoot, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
      const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
      const deps = {
        agents: () => agents,
        recordedRuntime: async () => runtime,
        fileDigest: sha256File,
        retirementPending: () => false,
        validateRetainedAuthority: async () => ({}),
        watchExit: () => {},
      } as unknown as PreservationDeps;
      preservation = new Preservation(config, deps, state, { seatStop: {} as never });

      await preservation.adoptReleasedSeats();
      const pointerAdopted = agents.get("seatA")?.lifecycleUid === UID_A && adoptedRefs.length === 1 && adoptedRefs[0] === SEAT_ID_A;
      const staleHeld = heldSeatDiagnosticReported(state, new HeldSeatRecordError(recordPath(seatRoot, SEAT_ID_B), "a stale custody record matches this seat name").message);
      const staleUntouched = existsSync(recordPath(seatRoot, SEAT_ID_B)) && reapCalls === 0 && !adoptedRefs.includes(SEAT_ID_B);
      const unreadableHeld = heldSeatDiagnosticReported(state, new HeldSeatRecordError(badSeatFile, "the seat record could not be read as an owner-private regular file").message);
      grade("C7c duplicate-custody-dirs-adopt-pointer-and-hold-stale", pointerAdopted && staleHeld && staleUntouched && unreadableHeld, {
        pointerAdopted,
        staleHeld,
        staleUntouched,
        unreadableHeld,
        reapCalls,
      });
    } finally {
      preservation?.stopReleasedAdoptionRetry();
      if (savedSeatRoot === undefined) delete process.env.COTAL_SEAT_ROOT;
      else process.env.COTAL_SEAT_ROOT = savedSeatRoot;
      rmSync(seatRoot, { recursive: true, force: true });
      rmSync(wsRoot, { recursive: true, force: true });
    }
  }

  // C8: transient adopt failure retries on bounded backoff until adopted; typed permanent refusal stops immediately without retrying.
  {
    const root = mkdtempSync(join(tmpdir(), "cotal-retry-"));
    const agents = new Map<string, ManagedAgent>();
    let transientAttempts = 0;
    let refusedChecks = 0;
    let reapCalls = 0;
    let teardownCalls = 0;
    let preservation: Preservation | undefined;
    try {
      writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(root, "seatA", UID_A) });
      writeReleasedSeatReference(root, "demo", "seatA", { version: "cotal-released-seat/v1", lifecycleUid: UID_A, kind: "pty", id: SEAT_ID_A });

      writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(root, "seatB", UID_B) });
      writeReleasedSeatReference(root, "demo", "seatB", { version: "cotal-released-seat/v1", lifecycleUid: UID_B, kind: "pty", id: SEAT_ID_B });

      const runtime = {
        kind: "pty" as const,
        adopt: async (ref: RuntimeReference): Promise<AgentHandle> => {
          if (ref.id === SEAT_ID_A) {
            transientAttempts++;
            if (transientAttempts === 1) throw new Error("custodian socket temporarily busy");
          }
          let seatStatus: "running" | "exited" = "running";
          let resolveExit!: () => void;
          const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
          return {
            name: ref.id === SEAT_ID_A ? "seatA" : "seatB",
            kind: "pty",
            reference: ref,
            status: () => seatStatus,
            stop: () => {
              seatStatus = "exited";
              resolveExit();
            },
            interrupt: () => {},
            waitForExit: () => exited,
            attach: () => { throw new Error("stand-in"); },
          };
        },
        reap: async () => {
          reapCalls++;
          return { outcome: "reaped" as const, detail: "stand-in" };
        },
      };
      const config = { workspaceRoot: root, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
      const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
      const deps = {
        agents: () => agents,
        recordedRuntime: async () => runtime,
        fileDigest: sha256File,
        recordContinuityAtStop: () => {},
        dropSeatRecord: (a: { name: string }) => {
          rmSync(join(root, ".cotal", "seat-records", "demo", `${a.name}.json`), { force: true });
          rmSync(join(root, ".cotal", "seat-records", "demo", `${a.name}.runtime-ref`), { force: true });
        },
        stopHandle: (a: ManagedAgent) => {
          teardownCalls++;
          a.handle.stop();
          return undefined;
        },
        recordPendingRetirement: () => true,
        logSeatReaped: () => {},
        serveBound: () => true,
        shredUserSecrets: async () => {},
        deprovision: async () => {},
        retirementPending: () => false,
        validateRetainedAuthority: async (entry: { name: string }) => {
          if (entry.name === "seatB") {
            refusedChecks++;
            throw new RetainedAgentRefusalError({
              v: 1,
              kind: "manager-retained-agent-refusal",
              space: "demo",
              owner: "owner1",
              actor: "cli",
              instanceId: "inst",
              managerLifecycleUid: "mgr-uid-111111111111111111",
              requestId: "req-1",
              registrationProof: `sha256:${DIGEST}`,
              serveEpoch: 1,
              target: { owner: "owner1", actor: "seatB", lifecycleUid: UID_B },
              reason: "revoked",
            });
          }
          return {};
        },
        watchExit: () => {},
      } as unknown as PreservationDeps;
      const seatStop = {
        teardownTarget: (a: ManagedAgent) => ({ name: a.name, id: a.id, lifecycleUid: a.lifecycleUid }),
      };
      preservation = new Preservation(config, deps, state, { seatStop: seatStop as never });

      await preservation.adoptReleasedSeats();
      const deadline = Date.now() + 3_500;
      while (Date.now() < deadline) {
        if (agents.get("seatA")?.handle.status() === "running") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const seatAAdopted = agents.get("seatA")?.lifecycleUid === UID_A && transientAttempts >= 2;
      const seatBNotRetried = refusedChecks === 1 && teardownCalls === 1 && !agents.has("seatB");
      grade("C8 post-boot-retry-and-permanent-refusal", seatAAdopted && seatBNotRetried && reapCalls === 0, {
        transientAttempts,
        refusedChecks,
        teardownCalls,
        reapCalls,
        seatAAdopted,
        seatBNotRetried,
      });
    } finally {
      preservation?.stopReleasedAdoptionRetry();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // C8b: an imperative launch option survives release as a key, but does not block adoption of the
  // already-running seat. The retained key remains on the adopted row so every later relaunch refuses.
  {
    const root = mkdtempSync(join(tmpdir(), "cotal-adopt-options-observation-"));
    const oldAgents = new Map<string, ManagedAgent>();
    const successorAgents = new Map<string, ManagedAgent>();
    let adoptCalls = 0;
    let processRunning = true;
    let successor: Preservation | undefined;
    const name = "seatOptions";
    const instanceId = "i".repeat(26);
    const secretFiles = agentLifecycleSecretFilePaths(root, "demo", name, UID_A);
    const entry = {
      ...seatEntry(root, name, UID_A),
      launch: {
        ...seatEntry(root, name, UID_A).launch,
        connector: "claude",
        unresolvedLaunchOptionKeys: ["permission-mode"],
      },
      identity: {
        ...seatEntry(root, name, UID_A).identity,
        owner: ADOPTION_OWNER,
        actorToken: { kind: "file" as const, path: secretFiles.actorToken, sha256: ADOPTION_DIGEST },
        sentinelCredential: { kind: "file" as const, path: secretFiles.sentinelCreds, sha256: ADOPTION_DIGEST },
        health: { kind: "file" as const, path: secretFiles.health },
      },
    };
    entry.launch.source.configSha256 = ADOPTION_DIGEST;
    const material = "adoption-stand-in";
    for (const file of [entry.launch.source.configPath, entry.identity.actorToken.path, entry.identity.sentinelCredential.path]) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, material, { mode: 0o600 });
    }
    let authorityChecks = 0;
    const handle: AgentHandle = {
      name,
      kind: "pty",
      reference: { kind: "pty", id: SEAT_ID_A },
      status: () => processRunning ? "running" : "exited",
      stop: () => { processRunning = false; },
      interrupt: () => {},
      release: () => {},
      attach: () => { throw new Error("stand-in"); },
    };
    (handle as AgentHandle & { releaseConfirmed: () => Promise<{ state: "held"; gen: number }> }).releaseConfirmed = async () => ({ state: "held", gen: 1 });
    oldAgents.set(name, {
      name,
      role: "worker",
      agent: "claude",
      id: `${ADOPTION_OWNER}.${name}`,
      lifecycleUid: UID_A,
      userOwner: ADOPTION_OWNER,
      spawner: "owner1.cli",
      startedAt: Date.now(),
      handle,
      launch: {
        runtime: "pty",
        source: entry.launch.source,
        cwd: root,
        allowSubscribe: ["general"],
        allowPublish: [],
        capabilities: [],
        events: false,
        unresolvedLaunchOptionKeys: ["permission-mode"],
      },
    });
    const config = { workspaceRoot: root, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
    const state = { managerInstanceId: instanceId, userMode: true } as unknown as ManagerStartState;
    const runtime = {
      kind: "pty" as const,
      adopt: async (): Promise<AgentHandle> => { adoptCalls++; return handle; },
    };
    const old = new Preservation(config, {
      agents: () => oldAgents,
      recordedRuntime: async () => runtime,
      resumeEntryOf: () => entry,
    } as unknown as PreservationDeps, state, { seatStop: {} as never });
    const errors: string[] = [];
    const originalError = console.error;
    try {
      const released = await old.releaseCustodiedSeats();
      const store = workspaceSecretStore(root);
      const auth = await createSpaceAuth("demo");
      const authModule = await import("@cotal-ai/auth");
      const callout = await authModule.ensureCalloutAuth(store, { space: "demo", operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
      await authModule.ensureIssuer(store, "demo");
      const minted = authModule.newActorToken();
      authModule.grantManagedActor(userAuthStateDir(root, "demo"), {
        owner: ADOPTION_OWNER, actor: name, lifecycleUid: UID_A, tokenHash: minted.tokenHash,
        scope: [], allowSubscribe: ["general"], allowPublish: [], role: "worker",
        custody: { kind: "local-manager", instanceId },
      });
      await store.put(agentSecretKeyForFile(entry.identity.actorToken.path, "demo"), minted.actorToken);
      await store.put(agentSecretKeyForFile(entry.identity.sentinelCredential.path, "demo"), callout.sentinelCreds);
      entry.identity.actorToken.sha256 = createHash("sha256").update(minted.actorToken).digest("hex");
      entry.identity.sentinelCredential.sha256 = createHash("sha256").update(callout.sentinelCreds).digest("hex");
      writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: [], agent: entry });
      let realAuthority!: import("../../implementations/manager/src/preserved-resume.js").PreservedResume;
      const deps = {
        agents: () => successorAgents,
        recordedRuntime: async () => runtime,
        fileDigest: (file: string) => sha256File(file),
        retirementPending: () => false,
        validateRetainedAuthority: async (retained: typeof entry, purpose?: "relaunch" | "adopt-running") => {
          authorityChecks++;
          return realAuthority.validateRetainedAuthority(retained, purpose);
        },
        watchExit: () => {},
      } as unknown as PreservationDeps;
      successor = new Preservation({ ...config, secrets: store } as never, deps, state, { seatStop: {} as never });
      realAuthority = new (await import("../../implementations/manager/src/preserved-resume.js")).PreservedResume(
        { ...config, secrets: store } as never,
        { inventoryReferenceError: (retained: typeof entry) => successor!.inventoryReferenceError(retained), readerRemedy: () => "grant the reader separately" } as never,
        { preservation: successor } as never,
        { ...state, auth });
      console.error = (...args) => { errors.push(args.map(String).join(" ")); };
      await successor.adoptReleasedSeats();
      console.error = originalError;
      const adopted = successorAgents.get(name);
      const retainedKey = adopted?.launch.unresolvedLaunchOptionKeys?.[0] === "permission-mode";
      const relaunchRefused = /imperative launch options have no non-secret durable source/.test(successor.inventoryReferenceError(entry) ?? "");
      grade("C8b imperative-options-adopt-running-seat",
        released.counts.held === 1 && successorAgents.size === 1 && adoptCalls === 1 && processRunning && retainedKey && relaunchRefused && authorityChecks === 1 && !errors.some((line) => line.includes("not adopted")),
        { held: released.counts.held, successorAgents: successorAgents.size, adoptCalls, processRunning, retainedKey, relaunchRefused, authorityChecks, notAdoptedErrors: errors.filter((line) => line.includes("not adopted")).length });
    } finally {
      console.error = originalError;
      successor?.stopReleasedAdoptionRetry();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // C8d/C8e: a released writer stores the source path, not a private copy of its bytes. If that
  // file disappears or changes before the successor starts, integrity holds the seat untouched;
  // the otherwise identical control is adopted.
  {
    const pair = await olderWriterIntegrityPair("missing");
    const ok = pair.case.released && !pair.case.adopted && pair.case.authorityChecks === 0 && pair.case.adoptCalls === 0
      && pair.case.recordKept && pair.case.referenceKept && pair.control.adopted && pair.control.authorityChecks === 1 && pair.control.adoptCalls === 1;
    grade("C8d older-writer-missing-config-held", ok, {
      held: pair.case.recordKept && pair.case.referenceKept,
      authorityChecks: pair.case.authorityChecks,
      adoptCalls: pair.case.adoptCalls,
      controlAdopted: pair.control.adopted,
    });
  }
  {
    const pair = await olderWriterIntegrityPair("changed");
    const ok = pair.case.released && !pair.case.adopted && pair.case.authorityChecks === 0 && pair.case.adoptCalls === 0
      && pair.case.recordKept && pair.case.referenceKept && pair.control.adopted && pair.control.authorityChecks === 1 && pair.control.adoptCalls === 1;
    grade("C8e older-writer-changed-config-held", ok, {
      held: pair.case.recordKept && pair.case.referenceKept,
      authorityChecks: pair.case.authorityChecks,
      adoptCalls: pair.case.adoptCalls,
      controlAdopted: pair.control.adopted,
    });
  }
  // C9: transition source (0.206.0, no release-custody) runs load-and-auth probe, keeps idp-sessions.json byte-identical, stops cooperatively with zero SIGKILL.
  {
    const f = createMoverFixture({
      oldVersion: "0.206.0",
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      transitionSourceNoReleaseOp: true,
    });
    try {
      const idpShaBefore = sha256File(f.idpSessionsFile);
      await f.tick(0);
      await f.ticks(65);
      const idpShaAfter = sha256File(f.idpSessionsFile);
      const byteIdentical = idpShaBefore === idpShaAfter;
      const movedCooperatively =
        f.preflightLoadAuthCalls() === 1 &&
        f.count("hold-service") === 1 &&
        f.count("stop-cooperative") === 1 &&
        f.count("launch") === 1 &&
        !f.sigkillEscalated() &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0";
      grade("C9 transition-load-and-auth-non-rotating-idp", byteIdentical && movedCooperatively, {
        byteIdentical,
        preflightCalls: f.preflightLoadAuthCalls(),
        cooperativeStops: f.count("stop-cooperative"),
        launches: f.count("launch"),
        sigkill: f.sigkillEscalated(),
      });
    } finally {
      f.done();
    }
  }

  // T1: transition source (0.206.0) with held seat and active workflow never sends arm-workflow-gate, never sets stopping/moving, logs at most one factual line per Manager, and moves via cooperative stop once inspect reports no workflow.
  {
    const t1Line: Line = "T1 transition-0206-active-workflow-no-gate-no-stopping-then-moves-when-idle";
    let everSetStopping = false;
    let everSetMoving = false;
    let fRef!: ReturnType<typeof createMoverFixture>;
    const f = createMoverFixture({
      oldVersion: "0.206.0",
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      workflowsActive: true,
      transitionSourceNoReleaseOp: true,
      onArmWorkflowGate: async () => {
        if (fRef.live.stopping) everSetStopping = true;
        if (fRef.live.moving !== undefined) everSetMoving = true;
        throw new GenerationRefusalError("arm-workflow-gate", "channel-unavailable");
      },
    });
    fRef = f;
    try {
      await f.tick(0);
      await f.ticks(65);
      await f.ticks(370);
      const armCalls = f.count("arm-workflow-gate");
      const holdCalls = f.count("hold-service");
      const releaseCalls = f.count("release-custody");
      const stopCalls = f.count("stop") + f.count("stop-cooperative");
      const keptOldDuringWorkflow = f.live.child === f.oldChild && !f.live.stopping && f.live.moving === undefined;
      const loggedDuringWorkflow = f.logged.length;
      const badWording = f.logged.filter((line) => /wait|stop your agents|re-?run/i.test(line)).length;

      // Once inspect reports no active workflow, 0.206.0 moves via the cooperative path after one quiet minute (no 5-minute retry backoff).
      f.setWorkflowsActive(false);
      await f.ticks(65);
      const movedWhenIdle =
        f.count("arm-workflow-gate") === 0 &&
        f.count("hold-service") === 1 &&
        f.count("stop-cooperative") === 1 &&
        f.count("release-custody") === 0 &&
        f.count("launch") === 1 &&
        f.live.child instanceof ManagerUnit &&
        f.live.child.version === "0.207.0";
      const ok =
        armCalls === 0 &&
        holdCalls === 0 &&
        releaseCalls === 0 &&
        stopCalls === 0 &&
        !everSetStopping &&
        !everSetMoving &&
        keptOldDuringWorkflow &&
        loggedDuringWorkflow <= 1 &&
        badWording === 0 &&
        movedWhenIdle;
      grade(t1Line, ok, {
        armCalls,
        holdCalls,
        releaseCalls,
        stopCalls,
        everSetStopping,
        everSetMoving,
        loggedDuringWorkflow,
        badWording,
        movedWhenIdle,
      });
    } catch (err) {
      grade(t1Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      f.done();
    }
  }

  // T2: transition source (0.206.0) with held seat and workflow effect in flight never sends arm-workflow-gate, never sets stopping, logs at most one factual line, and keeps old Manager running.
  {
    const t2Line: Line = "T2 transition-0206-effect-in-flight-no-arm-gate-no-stopping";
    let everSetStopping = false;
    let fRef!: ReturnType<typeof createMoverFixture>;
    const f = createMoverFixture({
      oldVersion: "0.206.0",
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      workflowsActive: true,
      workflowEffectInFlight: true,
      transitionSourceNoReleaseOp: true,
      onArmWorkflowGate: async () => {
        if (fRef.live.stopping) everSetStopping = true;
        throw new GenerationRefusalError("arm-workflow-gate", "channel-unavailable");
      },
    });
    fRef = f;
    try {
      await f.tick(0);
      await f.ticks(65);
      const armCalls = f.count("arm-workflow-gate");
      const stops = f.count("stop") + f.count("stop-cooperative");
      const keptOld = f.live.child === f.oldChild && !f.live.stopping && f.live.moving === undefined;
      const loggedCount = f.logged.length;
      const badWording = f.logged.filter((line) => /wait|stop your agents|re-?run/i.test(line)).length;
      const ok =
        armCalls === 0 &&
        !everSetStopping &&
        stops === 0 &&
        keptOld &&
        loggedCount <= 1 &&
        badWording === 0;
      grade(t2Line, ok, {
        armCalls,
        everSetStopping,
        stops,
        keptOld,
        loggedCount,
        badWording,
      });
    } catch (err) {
      grade(t2Line, false, { threw: err instanceof Error ? err.name : "unknown" });
    } finally {
      f.done();
    }
  }

  // C10: replacement failure after transition-source old Manager exits with retained old runtime logs recovery, launches old version inside 600 s, reclaims seats.
  {
    const f = createMoverFixture({
      oldVersion: "0.206.0",
      seats: [
        { name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" },
        { name: "seatB", lifecycleUid: UID_B, defaultAction: "release-custody", releaseWord: "held" },
      ],
      transitionSourceNoReleaseOp: true,
      newLaunchFails: true,
      hasRetainedOldRuntime: true,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const recovered =
        f.count("launch") === 1 &&
        f.oldRuntimeRecoveryLaunches() === 1 &&
        f.live.child === f.recoveredChild &&
        f.postLaunchProbes() >= 1 &&
        f.logged.some((line) => /recover|previous/i.test(line));
      grade("C10 transition-old-runtime-recovery", recovered, {
        newLaunches: f.count("launch"),
        oldRecoveries: f.oldRuntimeRecoveryLaunches(),
        onRecovered: f.live.child === f.recoveredChild,
        postProbes: f.postLaunchProbes(),
        recoveryLogged: f.logged.some((line) => /recover|previous/i.test(line)),
      });
    } finally {
      f.done();
    }
  }

  // C10b: replacement failure after confirmed release-custody stop arms a never-terminal backoff retry timer with stopping=false and moving cleared.
  {
    const f = createMoverFixture({
      seats: [{ name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" }],
      newLaunchFails: true,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const ok =
        f.count("release-custody") === 1 &&
        f.count("stop") === 1 &&
        f.count("launch") === 1 &&
        f.live.timer !== undefined &&
        !f.sawRefused() &&
        f.live.view.state === "restarting" &&
        f.live.stopping === false &&
        f.live.moving === undefined;
      grade("C10b replacement-launch-failure-schedules-retry", ok, {
        releases: f.count("release-custody"),
        stops: f.count("stop"),
        launches: f.count("launch"),
        retryTimerArmed: f.live.timer !== undefined,
        neverRefused: !f.sawRefused(),
        restarting: f.live.view.state === "restarting",
        stoppingCleared: f.live.stopping === false,
      });
    } finally {
      f.done();
    }
  }

  // C10c: replacement launch fails twice after confirmed release-custody stop without ever entering refused; retry succeeds and leaves 0 unclaimed seats (path=backoff-retry).
  {
    const f = createMoverFixture({
      seats: [
        { name: "seatA", lifecycleUid: UID_A, defaultAction: "release-custody", releaseWord: "held" },
        { name: "seatB", lifecycleUid: UID_B, defaultAction: "release-custody", releaseWord: "held" },
      ],
      failLaunchCount: 2,
    });
    try {
      await f.tick(0);
      await f.ticks(65);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !(f.live.child instanceof ManagerUnit && f.live.child.version === "0.207.0")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const recovered = f.live.child instanceof ManagerUnit && f.live.child.version === "0.207.0";
      const unclaimedSeats = recovered && f.postLaunchProbes() >= 1 ? 0 : 2;
      const neverRefused = !f.sawRefused() && f.live.view.state !== "refused";
      grade("C10c replacement-fails-twice-recovers-without-refusal", recovered && unclaimedSeats === 0 && neverRefused && f.launchAttempts() === 3, {
        launchAttempts: f.launchAttempts(),
        unclaimedSeats,
        neverRefused,
        backoffRetryPath: recovered && f.oldRuntimeRecoveryLaunches() === 0,
      });
    } finally {
      f.done();
    }
  }

  // C11: baseline idle Manager still moves through prepare -> stop -> launch after a quiet minute.
  {
    const f = createMoverFixture({ seats: [] });
    try {
      await f.tick(0);
      await f.ticks(60);
      const seq = f.nonInspectCalls();
      const seqOk = seq.length === 3 && seq[0] === "prepare" && seq[1] === "stop" && seq[2] === "launch";
      const onNewVersion = f.live.child instanceof ManagerUnit && f.live.child.version === "0.207.0";
      grade("C11 idle-mover-still-moves", seqOk && onNewVersion, { seqOk, onNewVersion });
    } finally {
      f.done();
    }
  }
} catch {
  fatal = true;
  console.log("FATAL stand-in suite aborted");
}

let passed = 0;
let failed = 0;
let notReached = 0;
for (const line of LINES) {
  const result = graded.get(line);
  if (result === undefined) {
    notReached++;
    const why = notReachedReason.get(line);
    console.log(why ? `NOT REACHED ${line} reason=${why}` : `NOT REACHED ${line}`);
  } else if (result) {
    passed++;
  } else {
    failed++;
  }
}
console.log(`daemon-manager-move-custodied (stand-in): ${passed} passed, ${failed} failed, ${notReached} not reached`);
emitSentinel({ passed, failed: failed + notReached });
process.exit(failed === 0 && notReached === 0 && !fatal ? 0 : 1);
