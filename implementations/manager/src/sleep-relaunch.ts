import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, hostname } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { buildExecutionLaunch } from "./execution-connector.js";
import { keepsLaunchFile } from "./claude-permission-mode.js";
import { recordedKeptLaunch } from "./kept-launch-options.js";
import { removeRetainedControlRecord, writeRetainedControlRecord } from "./control-custody.js";
import {
  SpawnRefused,
  DEV_OWNER,
  copyPersonaEndpoints,
  ensureDirNoSymlink,
  identityFromCreds,
  inspectCredHealth,
  loadCotalConfig,
  modelPolicyEnv,
  modelPolicyRefusal,
  ownedLaunchArtifactDirs,
  parsePrincipalKey,
  principalKey,
  rejectionText,
  removeSeatStore,
  resolveAuthProvider,
  type CleanupFailure,
  type ControlReply,
  type AgentStopped,
  type EpCaller,
  type LaunchOpts,
  type LaunchSpec,
  type Presence,
  type RuntimeReference,
} from "@cotal-ai/core";
import {
  agentLifecycleSecretFilePaths,
  agentSecretKeyForFile,
  bootIdentity,
  defaultStartToken,
  isTrustedProject,
  prepareSeatSkills,
  STOPPED_WAKE_WORK_WARNING,
  userAuthStateDir,
  decideLaunchConsent,
} from "@cotal-ai/workspace";
import { retainedAccess, type RetainedAccess } from "./retained-access.js";
import { authorizeNamedControl } from "./authorize.js";
import { controlSessionBy } from "./control-session.js";
import { decideFullAccess } from "./full-access.js";
import { otherPerson } from "./other-person.js";
import { RetainedAgentRefusalError } from "./remote-authority.js";
import { SESSION_PROOF_MS } from "./session-recovery.js";
import { MANAGER_VERSION, replacedByVersion } from "./status-and-models.js";
import { launchFixedOptions, optInLaunchFields } from "./harness-resolution.js";
import { seatModeRefusal } from "./harness-sessions.js";
import { readWakeSource, type RetainedSource } from "./retained-source.js";
import { inspectSleepSessionFile } from "./sleep-session-file.js";
import { USER_SLEEP_WAKE_BY_MARGIN_MS } from "./presence-keeper.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerStartState } from "./manager-start-state.js";
import type { ManagedAgent, Manager, ManagerResumeAgent } from "./manager.js";
import { removeAsleepSeatRecord, removeReleasedSeatReference, removeSeatRecord, writeAsleepSeatRecord, type AsleepSeatRecord, type SeatRecord, type StoppedSeat } from "./resume.js";
import type { TeardownTarget } from "./retirement.js";
import { removeOwned } from "./runtime/index.js";
import { originalProcessGroup, processHost } from "./runtime/stopped-processes.js";
import { beforeWorkScopeLaunch, type ScopedLaunchSpec } from "./runtime/work-scope.js";
import { EndingNote } from "@cotal-ai/seat";
import { beforeRecoverySpawn, beginSeatEnding, runEnding, seatEndingOf, stopSeatRun, type EndingLaunch } from "./seat-ending.js";

type WakeRelaunchFailure = { ok: false; error: string } & (
  | { code: "DEPENDENCY_UNAVAILABLE"; outcome: "not-executed" }
  | { code: "OPERATION_FAILED" | "OPERATION_UNKNOWN"; outcome?: never }
);

// Keep the underlying failure detail off the wire, including when a fresh retry is refused.
const wakeFailureDetails = new WeakMap<WakeRelaunchFailure, string>();

function wakeFailureCause(cause: unknown): string {
  const text = stripVTControlCharacters(rejectionText(cause))
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  if (text.length <= 300) return text || "no cause was reported";
  const splitsPair = /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(299, 301));
  return `${text.slice(0, splitsPair ? 299 : 300)}…`;
}

function hideWakeFile(cause: unknown, sessionFile: AsleepSeatRecord["sleep"]["sessionFile"]): string {
  const text = rejectionText(cause);
  return sessionFile ? text.replaceAll(sessionFile, "the saved conversation file") : text;
}

/** Use only where the launch has not reached spawn or the runtime has refused before handoff. */
export function wakeDidNotStart(name: string, cause: unknown, sessionId?: string): WakeRelaunchFailure & { outcome: "not-executed" } {
  const detail = wakeFailureCause(sessionId ? rejectionText(cause).replaceAll(sessionId, "the recorded conversation") : cause);
  const reply = {
    ok: false,
    code: "DEPENDENCY_UNAVAILABLE",
    outcome: "not-executed",
    error: `${name}'s wake did not start; ${name} is still asleep: ${detail}`,
  } as const;
  wakeFailureDetails.set(reply, detail);
  return reply;
}

/** Build the system-prompt notice injected into a woken conversation (`sleep-and-wake.md` §Wake notice). */
function renderWakeNotice(asleepAt: number, wokeAt: number, missingSessionId?: string, stopped?: StoppedSeat): string {
  const fromIso = new Date(asleepAt).toISOString();
  const toIso = new Date(wokeAt).toISOString();
  if (stopped) {
    return `\n\nYour process stopped at ${fromIso} and was started again at ${toIso}. A command you started may have finished, failed, or still be running. ${STOPPED_WAKE_WORK_WARNING} Check what happened before you repeat it.\n`;
  }
  const lines = [`You were asleep from ${fromIso} to ${toIso}.`];
  if (missingSessionId !== undefined) {
    lines.push(`Your earlier conversation ${missingSessionId} was gone when you woke, so this is a new one.`);
  }
  return `\n\n${lines.join("\n")}\n`;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function seatOwnerOf(record: SeatRecord): string {
  return record.agent.identity.mode === "user" ? record.agent.identity.owner : DEV_OWNER;
}

export function seatActorOf(record: SeatRecord): string {
  return record.agent.identity.mode === "user" ? record.agent.identity.actor : record.agent.identity.id;
}

export function seatIdOf(record: SeatRecord): string {
  return record.agent.identity.mode === "user"
    ? principalKey(record.agent.identity.owner, record.agent.identity.actor).key
    : record.agent.identity.id;
}

/** Authorize a caller against a sleeping or live seat target. */
export async function authorizeSleepTarget(
  m: Manager,
  config: Readonly<ManagerConfig>,
  state: ManagerStartState,
  target: { name: string; spawner: string; userOwner?: string },
  callerOpts: { caller: string; admin: boolean; epCaller?: EpCaller } | undefined,
): Promise<string | undefined> {
  if (!callerOpts) return undefined;
  if (config.remoteAuthority && callerOpts.epCaller && !callerOpts.admin) {
    if (target.spawner === callerOpts.caller) return undefined;
    const parsed = parsePrincipalKey(callerOpts.caller);
    if (parsed && target.userOwner === parsed.owner) return undefined;
    if (await m["epAdminReach"](callerOpts.epCaller)) return undefined;
    return `not authorized: ${target.name} runs under another owner`;
  }
  return authorizeNamedControl({
    target,
    caller: callerOpts.caller,
    admin: callerOpts.admin,
    userMode: state.userMode,
    scopeOf: (owner, actor) =>
      resolveAuthProvider().actorScope({ dir: userAuthStateDir(config.workspaceRoot, config.space), owner, actor }),
  });
}

export interface AsleepPsRow {
  name: string;
  id: string;
  role?: string;
  agent: string;
  space: string;
  mode: string;
  status: string;
  stopped?: AgentStopped;
  uptimeMs: number;
  mesh: Presence["status"];
  meshView: "current" | "stale" | "unpopulated";
  presenceIdentityVerified: boolean;
  presenceObservedAt?: number;
  lifecycleUid: string;
  model?: string;
  variant?: string;
  cwd: string;
  pid: undefined;
  spawner: string;
  instanceId: string;
  host: string;
  resume?: { source: string; title?: string; transcriptSha256?: string; host?: string; transferredAt?: string };
}

/** The public row names the signal; the private record keeps the number the runtime reported. */
function stoppedRow({ signal, ...stopped }: StoppedSeat): AgentStopped {
  if (signal === undefined) return stopped;
  const name = Object.entries(constants.signals).find(([, number]) => number === signal)?.[0];
  return { ...stopped, signal: name ?? `signal ${signal}` };
}

/** A kept agent whose process ended, for the service on this computer. */
export interface EndedAgent { name: string; lifecycleUid: string; startedAt: string; endedAt: string; reason?: StoppedSeat["reason"] }

/** `exited` without an exit code is what a Manager writes where it only found the process gone, so no reason goes with it. */
export function endedAgent(name: string, { state, stopped, agent }: AsleepSeatRecord): EndedAgent | undefined {
  if (state !== "asleep" || !stopped || !Number.isFinite(Date.parse(agent.startedAt))) return undefined;
  return { name, lifecycleUid: agent.identity.lifecycleUid, startedAt: agent.startedAt, endedAt: new Date(stopped.at).toISOString(),
    ...(stopped.reason !== "exited" || stopped.exitCode !== undefined ? { reason: stopped.reason } : {}) };
}

/** Project one sleeping seat record into a `ps` / `inspect` row. */
export function buildAsleepPsRow(
  config: Readonly<ManagerConfig>,
  instanceId: string,
  records: readonly Presence[],
  viewState: "current" | "stale" | "unpopulated",
  observedAt: number,
  name: string,
  rec: AsleepSeatRecord,
): AsleepPsRow {
  const id = seatIdOf(rec);
  const principal = principalKey(seatOwnerOf(rec), seatActorOf(rec)).key;
  const seen = records.find((p) => p.card.id === principal && p.lifecycleUid === rec.agent.identity.lifecycleUid);
  const startedAtMs = Date.parse(rec.agent.startedAt) || rec.sleep.at;
  return {
    name,
    id,
    ...(rec.agent.role ? { role: rec.agent.role } : {}),
    agent: rec.agent.launch.connector,
    space: config.space,
    mode: rec.agent.launch.runtime,
    status: rec.state,
    ...(rec.state === "asleep" && rec.stopped ? { stopped: stoppedRow(rec.stopped) } : {}),
    uptimeMs: Math.max(0, observedAt - startedAtMs),
    mesh: rec.state === "asleep" ? "asleep" : seen?.status ?? "offline",
    meshView: viewState,
    presenceIdentityVerified: seen !== undefined,
    ...(viewState === "current" && seen !== undefined ? { presenceObservedAt: observedAt } : {}),
    lifecycleUid: rec.agent.identity.lifecycleUid,
    model: rec.agent.launch.model,
    variant: rec.agent.launch.variant,
    cwd: rec.agent.launch.cwd,
    pid: undefined,
    spawner: rec.agent.spawner,
    instanceId,
    host: hostname(),
    ...(rec.agent.launch.forkSource ? { resume: rec.agent.launch.resumed ?? { source: rec.agent.launch.forkSource } } : {}),
  };
}

/** Retire the auth/broker footprint of a seat whose program has ended, and remove its seat record. A sleeping seat's keepers are fenced before. */
export async function retireRecordedSeat(
  m: Manager,
  config: Readonly<ManagerConfig>,
  state: ManagerStartState,
  name: string,
  record: SeatRecord,
): Promise<void> {
  const idObj = record.agent.identity;
  const uid = idObj.lifecycleUid;
  const secretPaths = idObj.mode === "user"
    ? { actorToken: idObj.actorToken.path, sentinelCreds: idObj.sentinelCredential.path, health: idObj.health.path }
    : idObj.mode === "static"
      ? { creds: idObj.credential.path }
      : agentLifecycleSecretFilePaths(config.workspaceRoot, config.space, name, uid);

  m["turnRelay"].failSeatTurns(name, uid);
  const snapshotSettled = !keepsLaunchFile(record.agent.launch) || m["dropInlineSnapshot"](name, uid, record.agent.launch);
  removeSeatStore(config.workspaceRoot, uid);
  const target: TeardownTarget = {
    id: seatIdOf(record),
    name,
    lifecycleUid: uid,
    ...(idObj.mode === "user" ? { userOwner: idObj.owner } : {}),
    secretPaths,
    launch: { allowSubscribe: record.agent.launch.allowSubscribe },
    ...(snapshotSettled ? { snapshotSettled: true as const } : {}),
  };
  if (m["retirement"].pending.record(target, true)) {
    // An agent that ended after its release still has the reference to its process, which names no record from here on.
    removeReleasedSeatReference(config.workspaceRoot, config.space, name, uid);
    if (record.state === "live") removeSeatRecord(config.workspaceRoot, config.space, name, uid);
    else removeAsleepSeatRecord(config.workspaceRoot, config.space, name, state.managerInstanceId!, uid);
  }
  if (state.userMode || state.auth) {
    m["retirement"].hold(name, { opId: `retire-managed-${uid}`, owner: seatOwnerOf(record), actor: seatActorOf(record), target, startedAt: Date.now() });
    m["trackDeprovision"](target);
  } else if (idObj.mode === "user") {
    const unshredded: CleanupFailure[] = [];
    await m["shredUserSecrets"](unshredded, secretPaths);
  }
}

/** Validate a sleeping seat's retained authority (renewing expired static creds if needed) prior to wake. */
export async function preValidateWakeAuthority(
  m: Manager,
  config: Readonly<ManagerConfig>,
  state: ManagerStartState,
  name: string,
  record: AsleepSeatRecord,
  preserveEnding = false,
): Promise<{ ok: true; record: AsleepSeatRecord } | { ok: false; reply: ControlReply }> {
  if (record.agent.identity.mode === "static") {
    try {
      if (record.stopped) await m["preservedResumeComponent"].assertStoppedStaticAuthority(record.agent);
      const updated = await renewSleepingStaticCredIfNeeded(m, config, state, name, record, undefined, preserveEnding);
      await m["validateRetainedAuthority"](updated.agent, updated.stopped ? "keep-stopped" : "wake");
      return { ok: true, record: updated };
    } catch (error) {
      return { ok: false, reply: wakeDidNotStart(name, hideWakeFile(error, record.sleep.sessionFile), record.sleep.sessionId) };
    }
  }
  if (record.agent.identity.mode === "user") {
    try {
      const checkExpiry = record.stopped !== undefined && record.sleep.wakeBy === undefined;
      const { rootExpiresAt } = await m["validateRetainedAuthority"](record.agent, checkExpiry ? "keep-stopped" : "wake");
      if (checkExpiry) {
        if (rootExpiresAt === undefined || !Number.isSafeInteger(rootExpiresAt) || rootExpiresAt <= 0)
          return { ok: false, reply: wakeDidNotStart(name, "its current credential expiry could not be verified; try again or remove the agent") };
        if (record.sleep.at + config.sleepMaxDurationMs <= Date.now())
          return { ok: false, reply: { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} stopped longer ago than this Manager keeps an agent and cannot be started again. Start a new agent to go on`, outcome: "not-executed" } };
        if (rootExpiresAt - USER_SLEEP_WAKE_BY_MARGIN_MS <= Date.now())
          return { ok: false, reply: { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} cannot wake: its current grant expires too soon; try again or remove the agent`, outcome: "not-executed" } };
      }
      return { ok: true, record };
    } catch (error) {
      const answer = error instanceof Error ? error.cause : undefined;
      if (answer instanceof RetainedAgentRefusalError && answer.reason === "unknown-lifecycle")
        return { ok: false, reply: wakeDidNotStart(name, "the space does not know this agent. Its record and sign-in files stay here. Try again later, or stop it and start a new agent") };
      const text = hideWakeFile(error, record.sleep.sessionFile).replaceAll(record.sleep.sessionId, "the recorded conversation");
      const grantChanged = /is incarnation |no longer matches the inventory|changed its role|replacement principal|revoked|retired|superseded|replaced|expired|no longer granted|CURRENT grant|not active|no managed actor/.test(text);
      if (grantChanged) {
        return {
          ok: false,
          reply: { ok: false, code: "PERMISSION_DENIED", error: `${name}'s grant changed while it ${record.stopped ? "was stopped" : "slept"} (${text}); stop it and spawn a new seat`, outcome: "not-executed" },
        };
      }
      return { ok: false, reply: wakeDidNotStart(name, text) };
    }
  }
  return { ok: true, record };
}

/** Renew a static sleeping seat's credential if it expired or entered near-expiry while asleep (Cell 20). */
export async function renewSleepingStaticCredIfNeeded(
  m: Manager,
  config: Readonly<ManagerConfig>,
  state: ManagerStartState,
  name: string,
  record: AsleepSeatRecord,
  nowSec = Math.floor(Date.now() / 1000),
  preserveEnding = false,
): Promise<AsleepSeatRecord> {
  const id = record.agent.identity;
  if (id.mode !== "static" || !state.auth || state.userMode) return record;
  const credsPath = resolve(id.credential.path);
  const stored = await config.secrets.get(agentSecretKeyForFile(credsPath, config.space));
  if (stored === undefined) return record;
  const health = inspectCredHealth(stored, nowSec);
  if (health.state !== "expired" && health.state !== "near-expiry") return record;
  const parsedIdentity = identityFromCreds(stored);
  const fakeAgent = {
    name,
    id: id.id,
    seed: parsedIdentity.seed,
    issued: id.issued,
    lifecycleUid: id.lifecycleUid,
    secretPaths: { creds: credsPath },
    role: record.agent.role,
    agent: record.agent.launch.connector,
    spawner: record.agent.spawner,
    startedAt: Date.parse(record.agent.startedAt) || Date.now(),
    handle: { kind: record.agent.launch.runtime } as ManagedAgent["handle"],
    launch: {
      source: record.agent.launch.source,
      runtime: record.agent.launch.runtime,
      ...(record.agent.launch.staticManagerInstanceRoutes === true ? { staticManagerInstanceRoutes: true as const } : {}),
      cwd: record.agent.launch.cwd,
      allowSubscribe: record.agent.launch.allowSubscribe,
      allowPublish: record.agent.launch.allowPublish,
      capabilities: record.agent.launch.capabilities,
      endpoints: copyPersonaEndpoints(record.agent.launch.endpoints),
      events: record.agent.launch.events,
      eventPayloads: record.agent.launch.eventPayloads,
    },
  } as ManagedAgent;
  await m["staticLifecycle"].driveManagedStaticCredRenewal(fakeAgent);
  const updated: AsleepSeatRecord = {
    ...record,
    agent: {
      ...record.agent,
      identity: {
        ...id,
        credential: { ...id.credential, sha256: sha256File(credsPath) },
      },
    },
  };
  writeAsleepSeatRecord(config.workspaceRoot, updated, preserveEnding ? record : undefined);
  return updated;
}

export interface WokenLaunchDeps {
  m: Manager;
  /** Who asked for this wake. The agent's first start says nothing about it. */
  caller: EpCaller | undefined;
  config: Readonly<ManagerConfig>;
  state: ManagerStartState;
  parts: ManagerParts;
  claim?: import("./wake-claim.js").WakeClaim;
  recordPlacement: (process?: AsleepSeatRecord["wakeProcess"]) => void;
  /** Whether the Manager saw the woken agent join the mesh. A second attempt keeps what the first one saw. */
  seen: { joined: boolean };
}

/** Whether a wake opens the recorded conversation, a fresh one, or refuses. */
export function wakeConversation(record: AsleepSeatRecord, recovered: boolean) {
  const { connector } = record.agent.launch;
  const { sessionFile } = record.sleep;
  if (record.stopped) return { conversation: "same" as const, owned: true };
  if (record.sleep.unused) return { conversation: "fresh" as const, owned: false };
  // These harnesses verify their own store. Codex resolves a recovered thread in its private home.
  const owned = connector === "jcode" || connector === "hermes" || (connector === "codex" && recovered);
  // An older record has no path. Reopen by ID, but never infer absence from that record.
  if (owned || connector === "claude" || connector === "opencode" || sessionFile === undefined)
    return { conversation: "same" as const, owned };
  const unverified = { refusal: "could not verify whether its saved conversation is still there" };
  if (sessionFile === null) return unverified;
  const { state } = inspectSleepSessionFile(sessionFile);
  if (state === "unknown") return unverified;
  if (state === "missing" && connector === "codex")
    return { refusal: "its saved conversation file is missing from its private Codex folder; put the file back and wake it again, or remove the agent and start a new one" };
  return { conversation: state === "missing" ? "fresh" as const : "same" as const, owned, sessionFile };
}

/** Relaunch a sleeping `sleepPolicy === "stop"` seat with its wake notice injected into a transient persona snapshot. */
export async function relaunchSleepingSeat(
  deps: WokenLaunchDeps,
  record: AsleepSeatRecord,
  recovered: boolean,
  wokeAt: number,
): Promise<{ ok: true; sessionId: string; conversation: "same" | "fresh"; lifecycleUid: string } | WakeRelaunchFailure> {
  const sleepInfo = record.sleep;
  const origSource = record.agent.launch.source;
  const name = record.agent.name;
  const match = wakeConversation(record, recovered);
  if ("refusal" in match) return wakeDidNotStart(name, match.refusal);
  const { conversation, owned, sessionFile } = match;
  if (deps.claim?.automatic && (!record.stopped || conversation !== "same" || !sleepInfo.sessionId))
    return wakeDidNotStart(name, "automatic recovery requires the recorded conversation");
  const source = await readWakeSource(deps.config, deps.state.managerInstanceId!, record.agent);
  if ("refusal" in source) return wakeDidNotStart(name, source.refusal);
  let tempDir: string | undefined;
  let wakeEntry: ManagerResumeAgent;
  try {
    const root = ensureDirNoSymlink(deps.config.workspaceRoot, ".cotal", "run", "sleep-wake", deps.config.space);
    tempDir = mkdtempSync(join(root, `${record.agent.identity.lifecycleUid}-`));
    const tempPersonaPath = join(tempDir, "persona.md");
    const baseText = source.inlineSnapshot ?? readFileSync(origSource.configPath, "utf8");
    const notice = renderWakeNotice(sleepInfo.at, wokeAt, conversation === "fresh" && !sleepInfo.unused ? sleepInfo.sessionId : undefined, record.stopped);
    writeFileSync(tempPersonaPath, `${baseText.trimEnd()}${notice}`, { mode: 0o600 });
    const tempSha = sha256File(tempPersonaPath);
    wakeEntry = structuredClone({
      ...record.agent,
      dependencies: record.agent.dependencies.map((d) =>
        resolve(d) === resolve(origSource.configPath) ? tempPersonaPath : d,
      ),
      launch: {
        ...record.agent.launch,
        source: origSource.kind === "manifest"
          ? { ...origSource, configPath: tempPersonaPath, configSha256: tempSha }
          : { kind: "persona" as const, ref: origSource.ref, configPath: tempPersonaPath, configSha256: tempSha },
        sessionId: conversation === "same" ? sleepInfo.sessionId : undefined,
        forkSource: conversation === "same" ? record.agent.launch.forkSource : undefined,
      },
    });
  } catch (error) {
    removeWakePersona(name, tempDir);
    return wakeDidNotStart(name, hideWakeFile(error, sleepInfo.sessionFile), sleepInfo.sessionId);
  }

  try {
    const reply = await spawnWokenProcess(deps, record, wakeEntry, origSource, owned, source);
    if (!reply.ok) {
      // Only a proved exit permits a fresh-conversation retry for connectors that support it.
      if (!deps.claim?.automatic && reply.code === "OPERATION_FAILED" && conversation === "same" && sessionFile !== undefined && !deps.m["agents"].has(name)) {
        if (inspectSleepSessionFile(sessionFile).state === "missing") {
          removeWakePersona(name, tempDir);
          tempDir = undefined;
          const retried = await relaunchSleepingSeat(deps, record, recovered, wokeAt);
          // The first launch ran, even if a fresh launch could not be attempted.
          if (!retried.ok && retried.outcome === "not-executed") {
            return {
              ok: false, code: "OPERATION_FAILED",
              error: `${wakeFailureDetails.get(reply)!}; its process has exited; a second attempt did not start: ${wakeFailureDetails.get(retried)!}; it stays asleep`,
            };
          }
          return retried;
        }
      }
      return reply;
    }
    const managed = deps.m["agents"].get(name)!;
    managed.launch.source = structuredClone(origSource);
    if (managed.restart) managed.restart.opts.configPath = origSource.configPath;
    return {
      ok: true,
      sessionId: managed.launch.sessionId!,
      conversation,
      lifecycleUid: managed.lifecycleUid,
    };
  } catch (error) {
    return { ok: false, code: "OPERATION_UNKNOWN", error: `could not confirm ${name}'s wake; custody was kept (${wakeFailureCause(hideWakeFile(error, sleepInfo.sessionFile).replaceAll(sleepInfo.sessionId, "the recorded conversation"))})` };
  } finally {
    removeWakePersona(name, tempDir);
  }
}

function removeWakePersona(name: string, path: string | undefined): void {
  if (!path) return;
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    console.error(`! ${name}: could not remove temporary wake persona: ${rejectionText(error)}`);
  }
}

async function resolveWakeLaunchSpec(
  deps: WokenLaunchDeps,
  record: AsleepSeatRecord,
  wakeEntry: ManagerResumeAgent,
  source: RetainedSource,
) {
  const connector = await deps.m["resolveConnector"](wakeEntry.launch.connector).catch((error: unknown) => {
    const installed = replacedByVersion();
    throw installed === undefined ? error : new Error(`this agent host runs Cotal ${MANAGER_VERSION}, and Cotal ${installed} is installed now. Run \`cotal update\` to move the agent host to it, then wake ${wakeEntry.name} again`);
  });
  if (!connector.supportsSleep || !connector.supportsSessionReopen || !connector.supportsSessionContinuation) {
    return { ok: false as const, error: `${connector.name} cannot continue the sleeping conversation` };
  }
  const unavailable = await connector.launchUnavailable?.({ cwd: wakeEntry.launch.cwd });
  if (unavailable) return { ok: false as const, error: unavailable };
  await deps.m["loadSeatRuntime"](wakeEntry.launch.runtime);
  await deps.parts.connectorInventory.refreshConnectors(connector.name, true);
  const harness = deps.parts.harnessResolution.launchHarness(connector);
  if ("refusal" in harness) return { ok: false as const, error: harness.refusal };
  const { launchOptions, skillChoice, exact } = source;
  const runtime = deps.m["runtimeFor"](wakeEntry.launch.runtime);
  if (runtime.sleepPolicy !== "stop") return { ok: false as const, error: `runtime ${runtime.kind} does not support waking stopped seats` };
  const modeRefusal = deps.m["capabilityRefusal"](connector, { ...wakeEntry.launch, exact })
    ?? await seatModeRefusal(connector, runtime, launchOptions, harness.binaries, harness.path)
    ?? deps.m["eventsRefusal"](connector, wakeEntry.launch.events);
  if (modeRefusal) return { ok: false as const, error: modeRefusal };
  const authority = await deps.m["validateRetainedAuthority"](record.agent,
    record.stopped && record.agent.identity.mode === "static" ? "keep-stopped" : "wake");
  const config = loadCotalConfig(deps.config.workspaceRoot, isTrustedProject);
  const { model, variant } = wakeEntry.launch;
  const policyRefusal = source.namedOptions && modelPolicyRefusal(config, { persona: wakeEntry.name, role: authority.role, model, variant, modelFlag: false, variantFlag: false, launchOptions });
  if (policyRefusal) return { ok: false as const, error: policyRefusal };
  const retainedSession = wakeEntry.launch.sessionId;
  const launchOpts: LaunchOpts & RetainedAccess = {
    name: wakeEntry.name,
    displayName: wakeEntry.displayName,
    role: authority.role,
    id: authority.id,
    creds: authority.creds,
    userAuth: authority.userAuth,
    lifecycleUid: wakeEntry.identity.lifecycleUid,
    backfillFloor: wakeEntry.backfillFloor,
    acceptedToken: wakeEntry.identity.mode === "static" ? wakeEntry.identity.issued?.acceptedToken : undefined,
    ...(wakeEntry.identity.mode === "static" && wakeEntry.launch.staticManagerInstanceRoutes === true ? { managerInstanceId: deps.state.managerInstanceId! } : {}),
    configPath: wakeEntry.launch.source.configPath,
    model: wakeEntry.launch.model,
    variant: wakeEntry.launch.variant,
    modes: wakeEntry.launch.modes,
    skills: prepareSeatSkills({ workspaceRoot: deps.config.workspaceRoot, lifecycleUid: wakeEntry.identity.lifecycleUid, agent: wakeEntry.name, space: wakeEntry.space, choice: skillChoice }),
    launchOptions,
    claudeSeatMode: wakeEntry.launch.seatMode,
    reopenSession: retainedSession,
    ...authority.access,
    endpoints: copyPersonaEndpoints(wakeEntry.launch.endpoints) ?? [],
    events: wakeEntry.launch.events,
    eventPayloads: deps.config.eventPayloadsWithheld ? false : wakeEntry.launch.eventPayloads,
    ...optInLaunchFields(wakeEntry.launch),
    ...launchFixedOptions(wakeEntry.launch),
    cwd: wakeEntry.launch.cwd,
    // The host fields come last, so nothing a request, persona or record carries can stand in for them.
    ...deps.m["hostLaunchFields"](config, wakeEntry.launch.connector, wakeEntry.launch.shareTools, harness),
  };
  // One consent decision feeds both the launch copy of saved servers and the seat's env pin.
  const consent = decideLaunchConsent(launchOpts, otherPerson(deps.config.remoteAuthority));
  consent.opts.fullAccess = await decideFullAccess(deps.m, connector, consent.opts, { caller: deps.caller, again: true });
  const spec = await buildExecutionLaunch(connector, { ...consent.opts, cwd: wakeEntry.launch.cwd });
  return { ok: true as const, connector, runtime, launchOpts: { ...consent.opts, ...authority.access }, consentEnv: consent.env, spec, retainedSession, config };
}

async function prepareWakeStart(
  deps: WokenLaunchDeps,
  record: AsleepSeatRecord,
  wakeEntry: ManagerResumeAgent,
  source: RetainedSource,
) {
  let spec: LaunchSpec | undefined;
  let custody: RuntimeReference | undefined;
  const seat = { name: wakeEntry.name, id: seatIdOf(record), lifecycleUid: wakeEntry.identity.lifecycleUid };
  try {
    const built = await resolveWakeLaunchSpec(deps, record, wakeEntry, source);
    if (!built.ok) return wakeDidNotStart(wakeEntry.name, hideWakeFile(built.error, record.sleep.sessionFile), record.sleep.sessionId);
    spec = built.spec;
    deps.m["seatCustody"].assertPlacementAllowed();
    spec.env = { ...spec.env, COTAL_MANAGER_INSTANCE: deps.state.managerInstanceId!, ...modelPolicyEnv(built.config, built.launchOpts.role), COTAL_HOST: hostname(), ...built.consentEnv };
    const principal = principalKey(seatOwnerOf(record), seatActorOf(record)).key;
    const joinedAfter = deps.m["ep"].getRoster()
      .filter((p) => p.card.id === principal && p.lifecycleUid === wakeEntry.identity.lifecycleUid)
      .reduce((max, p) => Math.max(max, p.ts), 0) + 1;

    let adoptedSeed: string | undefined;
    if (record.agent.identity.mode === "static") {
      const stored = await deps.config.secrets.get(agentSecretKeyForFile(resolve(record.agent.identity.credential.path), deps.config.space));
      if (stored) adoptedSeed = identityFromCreds(stored).seed;
    }
    const readinessTimeoutMs = built.connector.readinessTimeoutMs ?? deps.config.readinessTimeoutMs;
    custody = await deps.m["reserveCustody"](built.runtime);
    if (custody) await deps.m["recordSlotCustody"](seat, custody);
    const claim = deps.claim;
    const place = () => {
      // A permitted fresh retry after a confirmed exit is part of the same explicit wake.
      if (claim && !claim.pending) {
        if (record.sleep.wakeBy !== undefined && Date.now() >= record.sleep.wakeBy) throw new Error("the wake deadline passed");
        try { claim.start(record); }
        catch { throw new Error("the exclusive wake claim could not be confirmed"); }
      }
      if (!record.stopped || built.runtime.workScope?.available !== true) deps.recordPlacement();
    };
    const automatic = claim?.automatic;
    delete spec.env.COTAL_RECOVERED_INBOX;
    if (automatic && claim) {
      spec.env.COTAL_RECOVERED_INBOX = `${record.instanceId}:${seat.lifecycleUid}`;
      const launch: EndingLaunch = built.spec;
      launch[beforeRecoverySpawn] = async () => {
        if (claim.pending || built.retainedSession !== record.sleep.sessionId) {
          automatic.refused("conversation-not-reopenable");
          throw new Error("the retained conversation changed");
        }
        await automatic.confirmAuthority(record);
        const current = await deps.m["validateRetainedAuthority"](record.agent, "keep-stopped");
        if (current.role !== built.launchOpts.role || current.id !== built.launchOpts.id ||
            !isDeepStrictEqual(retainedAccess(current.access), retainedAccess(built.launchOpts)))
          throw new Error("the retained authority changed during recovery");
        return () => {
          if (record.agent.identity.mode === "user" && (current.rootExpiresAt === undefined ||
              !Number.isSafeInteger(current.rootExpiresAt) || current.rootExpiresAt <= Date.now() + USER_SLEEP_WAKE_BY_MARGIN_MS))
            throw new Error("the retained grant expiry could not be confirmed");
          if (deps.m["leaseStopping"] || deps.m["retirement"].hasHold(seat.name) || deps.m["agents"].has(seat.name) ||
              record.instanceId !== deps.state.managerInstanceId || Date.now() >= record.sleep.at + deps.config.sleepMaxDurationMs)
            throw new Error("the retained seat is no longer available for recovery");
          place();
          launch[runEnding] = beginSeatEnding(deps.config.workspaceRoot, deps.config.space, record.instanceId, seat.lifecycleUid, false);
        };
      };
    } else place();
    return { ...built, joinedAfter, adoptedSeed, readinessTimeoutMs, seat, custody };
  } catch (error) {
    removeOwned(wakeEntry.name, ownedLaunchArtifactDirs(spec?.artifacts));
    return refuseWakeWithCustody(deps.m, seat, custody, error, record.sleep);
  }
}

async function refuseWakeWithCustody(
  manager: Manager,
  seat: { name: string; id: string; lifecycleUid: string },
  reserved: RuntimeReference | undefined,
  cause: unknown,
  sleep: AsleepSeatRecord["sleep"],
): Promise<WakeRelaunchFailure> {
  const reply = wakeDidNotStart(seat.name, hideWakeFile(cause, sleep.sessionFile), sleep.sessionId);
  if (reserved) {
    try {
      await manager["seatCustody"].clearRefusedWakeCustody(seat, reserved);
    } catch (error) {
      const refused = {
        ...reply,
        error: `${reply.error}; could not clear ${seat.name}'s refused wake reservation (${wakeFailureCause(hideWakeFile(error, sleep.sessionFile))})`,
      };
      wakeFailureDetails.set(refused, wakeFailureDetails.get(reply)!);
      return refused;
    }
  }
  return reply;
}

async function spawnWokenProcess(
  deps: WokenLaunchDeps,
  record: AsleepSeatRecord,
  wakeEntry: ManagerResumeAgent,
  origSource: ManagerResumeAgent["launch"]["source"],
  ownedFailureText: boolean,
  source: RetainedSource,
): Promise<{ ok: true } | WakeRelaunchFailure> {
  const prepared = await prepareWakeStart(deps, record, wakeEntry, source);
  if (!prepared.ok) return prepared;
  const { connector, runtime, launchOpts, spec, retainedSession, joinedAfter, adoptedSeed, readinessTimeoutMs, seat, custody } = prepared;
  let handle;
  try {
    const endingLaunch: EndingLaunch = spec;
    if (!endingLaunch[beforeRecoverySpawn])
      endingLaunch[runEnding] = beginSeatEnding(deps.config.workspaceRoot, deps.config.space, record.instanceId, record.agent.identity.lifecycleUid, false);
    journalWakeWorkScope(deps, spec);
    handle = await deps.m["spawnCustodied"](runtime, wakeEntry.name, spec, wakeEntry.launch.cwd, custody, wakeEntry.launch.connector);
    if (spec.startupNotice) console.warn(spec.startupNotice);
  } catch (error) {
    // A runtime can lose the handle after starting a child. Only SpawnRefused proves no handoff.
    if (error instanceof SpawnRefused) return refuseWakeWithCustody(deps.m, seat, custody, error, record.sleep);
    return { ok: false, code: "OPERATION_UNKNOWN", error: `could not confirm ${wakeEntry.name}'s wake process did not start; custody was kept (${wakeFailureCause(hideWakeFile(error, record.sleep.sessionFile))})` };
  }
  try {
    const pid = handle.pid;
    const boot = bootIdentity();
    const start = pid === undefined ? undefined : defaultStartToken(pid);
    if (record.stopped) deps.recordPlacement({
      ...(pid !== undefined && start !== undefined ? { pid, start } : {}),
      boot, host: processHost(), group: originalProcessGroup(handle), workReference: handle.workReference,
    });
    else if (pid !== undefined && boot && start) deps.recordPlacement({ pid, boot, host: processHost(), start, workReference: handle.workReference });
  } catch (error) {
    const ending = EndingNote.unasked(seatEndingOf(handle), "unexplained", "failed-wake", Date.now());
    try { stopSeatRun(handle, ending, false); } catch { /* The durable wake intent remains held. */ }
    return { ok: false, code: "OPERATION_UNKNOWN", error: `could not record ${wakeEntry.name}'s wake process; custody was kept (${wakeFailureCause(hideWakeFile(error, record.sleep.sessionFile))})` };
  }
  const idObj = record.agent.identity;
  let control: typeof spec.control;
  let controlPath: string | undefined;
  let controlFailure: unknown;
  try {
    control = spec.control;
    if (control) {
      removeRetainedControlRecord(deps.config.workspaceRoot, deps.config.space, wakeEntry.name, idObj.lifecycleUid);
      controlPath = writeRetainedControlRecord(deps.config.workspaceRoot, {
        version: 1,
        space: deps.config.space,
        name: wakeEntry.name,
        lifecycleUid: idObj.lifecycleUid,
        instanceId: deps.state.managerInstanceId!,
        control,
      });
    }
  } catch (error) { controlFailure = error; }
  const managed: ManagedAgent = {
    name: wakeEntry.name,
    ...(wakeEntry.displayName !== undefined ? { displayName: wakeEntry.displayName } : {}),
    role: launchOpts.role || undefined,
    agent: wakeEntry.launch.connector,
    id: seat.id,
    seed: adoptedSeed,
    ...(idObj.mode === "static" && idObj.issued ? { issued: idObj.issued } : {}),
    lifecycleUid: idObj.lifecycleUid,
    secretPaths: idObj.mode === "user"
      ? { actorToken: idObj.actorToken.path, sentinelCreds: idObj.sentinelCredential.path, ...(controlPath ? { control: controlPath } : {}), health: idObj.health.path }
      : idObj.mode === "static"
        ? { creds: idObj.credential.path, ...(controlPath ? { control: controlPath } : {}) }
        : controlPath ? { control: controlPath } : undefined,
    userOwner: idObj.mode === "user" ? idObj.owner : undefined,
    spawner: wakeEntry.spawner,
    spawnerLifecycleUid: wakeEntry.spawnerLifecycleUid,
    authorityParent: wakeEntry.authorityParent,
    startedAt: Date.now(),
    lastStoppedAt: record.stopped?.at ?? record.lastStoppedAt,
    keepAfterHostRestart: true,
    handle,
    control,
    ...(spec.startupNotice ? { startupNotice: spec.startupNotice } : {}),
    launch: {
      runtime: wakeEntry.launch.runtime,
      ...(wakeEntry.launch.staticManagerInstanceRoutes === true ? { staticManagerInstanceRoutes: true as const } : {}),
      source: structuredClone(origSource),
      cwd: wakeEntry.launch.cwd,
      model: wakeEntry.launch.model,
      variant: connector.name === "claude" ? spec.env?.COTAL_VARIANT : wakeEntry.launch.variant,
      modes: wakeEntry.launch.modes,
      subscribe: launchOpts.subscribe,
      allowSubscribe: launchOpts.allowSubscribe,
      allowPublish: launchOpts.allowPublish,
      capabilities: launchOpts.capabilities,
      ...(wakeEntry.launch.endpoints?.length ? { endpoints: copyPersonaEndpoints(wakeEntry.launch.endpoints) } : {}),
      events: wakeEntry.launch.events,
      eventPayloads: deps.config.eventPayloadsWithheld ? false : wakeEntry.launch.eventPayloads,
      ...optInLaunchFields(wakeEntry.launch),
      shareTools: wakeEntry.launch.shareTools,
      forkSource: record.agent.launch.forkSource,
      ...(record.agent.launch.resumed ? { resumed: record.agent.launch.resumed } : {}),
      sessionId: retainedSession,
      seatMode: wakeEntry.launch.seatMode,
      unresolvedLaunchOptionKeys: wakeEntry.launch.unresolvedLaunchOptionKeys,
      ...recordedKeptLaunch(deps.config.workspaceRoot, deps.state.managerInstanceId!, wakeEntry),
    },
    ...(record.supervise || spec.sessionStatePath
      ? {
          restart: {
            opts: { ...launchOpts, configPath: origSource.configPath },
            sessionStatePath: spec.sessionStatePath,
            crashes: record.crashes ?? [],
            recovering: false,
            armed: false,
            ...(record.supervise ? { policy: record.supervise } : {}),
          },
        }
      : {}),
    suppressCleanup: true,
  };
  deps.m["agents"].set(wakeEntry.name, managed);
  deps.parts.namesCapacity.placed(wakeEntry.name);
  if (controlFailure !== undefined) return stopFailedWake(deps, managed, controlFailure, ownedFailureText, record.sleep.sessionFile);
  // Readiness keeps its original budget, from the moment this launch runs. The session proof may
  // arrive until the end of that budget or 15 s after readiness ended, whichever is later.
  const readyBy = performance.now() + readinessTimeoutMs;
  try {
    await deps.m["recordSlotRuntime"](managed);
    const readiness = await deps.m["awaitReadiness"](managed, Math.max(0, readyBy - performance.now()), { joinedAfter, reapOnExit: false });
    // The uncertain detail tells the reader the process runs and to leave it alone, and this wake stops it.
    if (!readiness.ok) throw new Error(readiness.uncertain ? `${managed.name} did not join the mesh within ${readinessTimeoutMs}ms` : readiness.detail);
    deps.seen.joined = true;
    const proveBy = Math.max(readyBy, performance.now() + SESSION_PROOF_MS);
    let expected: string;
    let actual: string;
    try {
      await deps.m["armSessionRecovery"](managed, proveBy);
      expected = retainedSession ?? deps.m["readManagedSession"](managed);
      if (!managed.control) throw new Error("no authenticated session proof");
      actual = await controlSessionBy(managed.control, proveBy);
    } catch {
      return stopFailedWake(deps, managed, `${managed.name} could not verify the conversation after wake`, ownedFailureText);
    }
    if (actual !== expected) {
      return stopFailedWake(deps, managed, `${managed.name} did not reopen its recorded conversation`, ownedFailureText);
    }
    managed.launch.sessionId = actual;
  } catch (error) {
    return stopFailedWake(deps, managed, error, ownedFailureText, record.sleep.sessionFile);
  }
  return { ok: true };
}

function journalWakeWorkScope(deps: WokenLaunchDeps, spec: ScopedLaunchSpec): void {
  spec[beforeWorkScopeLaunch] = (workReference, pid) => {
    const start = pid === undefined ? undefined : defaultStartToken(pid);
    deps.recordPlacement({ workReference, boot: bootIdentity(), host: processHost(), ...(pid !== undefined && start !== undefined ? { pid, start } : {}) });
  };
}

/** `ownedText`: the reply carries only the Manager's own text, and the cause, which can hold the
 *  seat's output, is written nowhere: not to the reply, a log or the failure details. */
async function stopFailedWake(deps: WokenLaunchDeps, managed: ManagedAgent, cause: unknown, ownedText: boolean, sessionFile?: string | null): Promise<WakeRelaunchFailure> {
  managed.terminalizing = true;
  const detail = hideWakeFile(cause, sessionFile);
  const shown = ownedText ? `${managed.name}'s wake did not finish (the recorded conversation could not be reopened)`
    : wakeFailureCause(managed.launch.sessionId ? detail.replaceAll(managed.launch.sessionId, "the recorded conversation") : detail);
  try {
    stopSeatRun(managed.handle, EndingNote.unasked(seatEndingOf(managed.handle), "unexplained", "failed-wake", Date.now()), false);
    await deps.m["awaitHandleExit"](managed.handle);
    deps.m["agents"].delete(managed.name);
    const reply = { ok: false, code: "OPERATION_FAILED", error: `${shown}; its process has exited and it stays asleep` } as const;
    wakeFailureDetails.set(reply, shown);
    return reply;
  } catch (error) {
    return { ok: false, code: "OPERATION_UNKNOWN", error: `${shown}; custody was kept because exit was not confirmed${ownedText ? "" : ` (${wakeFailureCause(hideWakeFile(error, sessionFile))})`}` };
  }
}
