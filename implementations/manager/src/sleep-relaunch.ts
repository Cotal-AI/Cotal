import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { bootToken, processStartToken } from "@cotal-ai/seat";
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
  ownedLaunchArtifactDirs,
  parsePrincipalKey,
  principalKey,
  rejectionText,
  removeSeatStore,
  resolveAuthProvider,
  type CleanupFailure,
  type ControlReply,
  type EpCaller,
  type LaunchOpts,
  type LaunchSpec,
  type Presence,
  type RuntimeReference,
} from "@cotal-ai/core";
import {
  agentLifecycleSecretFilePaths,
  agentSecretKeyForFile,
  isTrustedProject,
  loadTrustCheckedPersona,
  manifestPersonaLaunchOptionsRefusal,
  resolveSkillStacks,
  userAuthStateDir,
  decideLaunchConsent,
} from "@cotal-ai/workspace";
import { authorizeNamedControl } from "./authorize.js";
import { controlSessionBy } from "./control-session.js";
import { decideFullAccess } from "./full-access.js";
import { SESSION_PROOF_MS } from "./session-recovery.js";
import { launchFixedOptions, optInLaunchFields } from "./harness-resolution.js";
import { seatModeRefusal } from "./harness-sessions.js";
import { launchSpecForRun } from "./launch.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerStartState } from "./manager-start-state.js";
import type { ManagedAgent, Manager, ManagerResumeAgent } from "./manager.js";
import { removeAsleepSeatRecord, writeAsleepSeatRecord, type AsleepSeatRecord } from "./resume.js";
import type { TeardownTarget } from "./retirement.js";
import { removeOwned } from "./runtime/index.js";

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

/** Use only where the launch has not reached spawn or the runtime has refused before handoff. */
export function wakeDidNotStart(name: string, cause: unknown): WakeRelaunchFailure & { outcome: "not-executed" } {
  const detail = wakeFailureCause(cause);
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
function renderWakeNotice(asleepAt: number, wokeAt: number, missingSessionId?: string): string {
  const fromIso = new Date(asleepAt).toISOString();
  const toIso = new Date(wokeAt).toISOString();
  const lines = [`You were asleep from ${fromIso} to ${toIso}.`];
  if (missingSessionId !== undefined) {
    lines.push(`Your earlier conversation ${missingSessionId} was gone when you woke, so this is a new one.`);
  }
  return `\n\n${lines.join("\n")}\n`;
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function seatOwnerOf(record: AsleepSeatRecord): string {
  return record.agent.identity.mode === "user" ? record.agent.identity.owner : DEV_OWNER;
}

export function seatActorOf(record: AsleepSeatRecord): string {
  return record.agent.identity.mode === "user" ? record.agent.identity.actor : record.agent.identity.id;
}

export function seatIdOf(record: AsleepSeatRecord): string {
  return record.agent.identity.mode === "user"
    ? principalKey(record.agent.identity.owner, record.agent.identity.actor).key
    : record.agent.identity.id;
}

/** A Claude Code wake whose recorded conversation is gone: nothing starts, and the seat stays asleep. */
function claudeConversationGone(name: string, sessionId: string): WakeRelaunchFailure & { outcome: "not-executed" } {
  return wakeDidNotStart(name, `its conversation ${sessionId} is gone, and a Claude Code seat does not start a new one in its place`);
}

function sessionExistsOnHost(sessionId: string): boolean {
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (!home) return true;
  const piSessions = join(home, ".pi", "agent", "sessions");
  if (!existsSync(piSessions)) return false;
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(full)) return true;
      } else if (entry.isFile() && (entry.name === `${sessionId}.jsonl` || entry.name.endsWith(`_${sessionId}.jsonl`))) {
        return true;
      }
    }
    return false;
  };
  return walk(piSessions);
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

/** Retire a sleeping seat's auth/broker footprint and remove its seat record after its keepers are fenced. */
export async function retireFencedSleepingSeat(
  m: Manager,
  config: Readonly<ManagerConfig>,
  state: ManagerStartState,
  name: string,
  record: AsleepSeatRecord,
): Promise<void> {
  const idObj = record.agent.identity;
  const uid = idObj.lifecycleUid;
  const secretPaths = idObj.mode === "user"
    ? { actorToken: idObj.actorToken.path, sentinelCreds: idObj.sentinelCredential.path, health: idObj.health.path }
    : idObj.mode === "static"
      ? { creds: idObj.credential.path }
      : agentLifecycleSecretFilePaths(config.workspaceRoot, config.space, name, uid);

  removeAsleepSeatRecord(config.workspaceRoot, config.space, name, state.managerInstanceId!, uid);
  m["turnRelay"].failSeatTurns(name, uid);
  const snapshotSettled = record.agent.launch.source.kind !== "inline" || m["dropInlineSnapshot"](name, uid);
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
): Promise<{ ok: true; record: AsleepSeatRecord } | { ok: false; reply: ControlReply }> {
  if (record.agent.identity.mode === "static") {
    try {
      const updated = await renewSleepingStaticCredIfNeeded(m, config, state, name, record);
      await m["validateRetainedAuthority"](updated.agent);
      return { ok: true, record: updated };
    } catch (error) {
      return { ok: false, reply: wakeDidNotStart(name, error) };
    }
  }
  if (record.agent.identity.mode === "user") {
    try {
      await m["validateRetainedAuthority"](record.agent);
      return { ok: true, record };
    } catch (error) {
      const text = rejectionText(error);
      const grantChanged = /is incarnation |no longer matches the inventory|replacement principal|revoked|not active|no managed actor/.test(text);
      if (grantChanged) {
        return {
          ok: false,
          reply: { ok: false, code: "PERMISSION_DENIED", error: `${name}'s grant changed while it slept (${text}); stop it and spawn a new seat`, outcome: "not-executed" },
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
  writeAsleepSeatRecord(config.workspaceRoot, updated);
  return updated;
}

export interface WokenLaunchDeps {
  m: Manager;
  /** Who asked for this wake. The agent's first start says nothing about it. */
  caller: EpCaller | undefined;
  config: Readonly<ManagerConfig>;
  state: ManagerStartState;
  parts: ManagerParts;
  recordPlacement: (process?: AsleepSeatRecord["wakeProcess"]) => void;
}

/** Relaunch a sleeping `sleepPolicy === "stop"` seat with its wake notice injected into a transient persona snapshot. */
export async function relaunchSleepingSeat(
  deps: WokenLaunchDeps,
  record: AsleepSeatRecord,
  sessionFile: string | undefined,
  wokeAt: number,
): Promise<{ ok: true; sessionId: string; conversation: "same" | "fresh"; lifecycleUid: string } | WakeRelaunchFailure> {
  const sleepInfo = record.sleep;
  const origSource = record.agent.launch.source;
  const name = record.agent.name;
  let conversation: "same" | "fresh" = "same";
  let persisted = sleepInfo.sessionDigest !== undefined;
  let tempDir: string | undefined;
  let wakeEntry: ManagerResumeAgent;
  // A Codex seat recovered after a Manager restart has the digest but not the rollout's path, so
  // whether its conversation is still there is unknown. Its host resumes the recorded thread by id
  // in the seat's own Codex home and refuses any other thread, so that resume is the check: no
  // lookup decides fresh, and a refused resume leaves the seat asleep.
  const resumeById = sessionFile === undefined && persisted && record.agent.launch.connector === "codex";
  try {
    if (sessionFile !== undefined) {
      persisted = existsSync(sessionFile);
      if (!persisted && record.agent.launch.connector === "claude") return claudeConversationGone(name, sleepInfo.sessionId);
      if (!persisted) conversation = "fresh";
    } else if (persisted && (record.agent.launch.connector === "claude" || resumeById)) {
      // The path is not kept across a Manager restart, so a Claude Code wake cannot tell its recorded
      // conversation is still there; the connector's reopen checks the transcript and refuses by name.
      // A Codex wake reopens by id (resumeById).
    } else if (persisted && !sessionExistsOnHost(sleepInfo.sessionId)) {
      conversation = "fresh";
      persisted = false;
    }

    const root = ensureDirNoSymlink(deps.config.workspaceRoot, ".cotal", "run", "sleep-wake", deps.config.space);
    tempDir = mkdtempSync(join(root, `${record.agent.identity.lifecycleUid}-`));
    const tempPersonaPath = join(tempDir, "persona.md");
    const baseText = readFileSync(origSource.configPath, "utf8");
    const notice = renderWakeNotice(sleepInfo.at, wokeAt, conversation === "fresh" ? sleepInfo.sessionId : undefined);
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
    return wakeDidNotStart(name, error);
  }

  try {
    const reply = await spawnWokenProcess(deps, record, wakeEntry, origSource, persisted, resumeById);
    if (!reply.ok) {
      // Only a proved exit permits a fresh-conversation retry within this wake. A Claude Code seat never
      // starts a new conversation in place of one it had.
      if (reply.code === "OPERATION_FAILED" && conversation === "same" && persisted && !resumeById && !deps.m["agents"].has(name) && record.agent.launch.connector !== "claude") {
        let disappeared: boolean;
        try {
          disappeared = sessionFile ? !existsSync(sessionFile) : !sessionExistsOnHost(sleepInfo.sessionId);
        } catch {
          return reply;
        }
        if (disappeared) {
          removeWakePersona(name, tempDir);
          tempDir = undefined;
          const retried = await relaunchSleepingSeat(deps, record, sessionFile, wokeAt);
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
    return { ok: false, code: "OPERATION_UNKNOWN", error: `could not confirm ${name}'s wake; custody was kept (${wakeFailureCause(error)})` };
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
  origSource: ManagerResumeAgent["launch"]["source"],
  persistedSession: boolean,
) {
  const connector = await deps.m["resolveConnector"](wakeEntry.launch.connector);
  if (!connector.supportsSleep || !connector.supportsSessionReopen || !connector.supportsSessionContinuation) {
    return { ok: false as const, error: `${connector.name} cannot continue the sleeping conversation` };
  }
  const unavailable = await connector.launchUnavailable?.({ cwd: wakeEntry.launch.cwd });
  if (unavailable) return { ok: false as const, error: unavailable };
  await deps.m["loadSeatRuntime"](wakeEntry.launch.runtime);
  await deps.parts.connectorInventory.refreshConnectors(connector.name, true);
  const harness = deps.parts.harnessResolution.launchHarness(connector);
  if ("refusal" in harness) return { ok: false as const, error: harness.refusal };
  let launchOptions: Record<string, unknown> | undefined;
  // Re-read from the persona, as launchOptions is, so a woken seat keeps the stacks it launched with.
  let stackNames: string[] | undefined;
  let exact = false;
  if (origSource.kind === "manifest") {
    if (!origSource.runId) return { ok: false as const, error: `retained manifest launch for ${wakeEntry.name} has no runId` };
    const specSource = launchSpecForRun(deps.config.workspaceRoot, origSource.runId);
    const spec = specSource.agents.find((a) => a.name === origSource.requested);
    if (!spec || spec.hash !== origSource.hash) return { ok: false as const, error: `retained manifest agent ${origSource.requested} changed` };
    const refusal = manifestPersonaLaunchOptionsRefusal(spec.personaPath, spec.launchOptions);
    if (refusal) return { ok: false as const, error: refusal };
    launchOptions = spec.launchOptions;
    exact = spec.continuity === "exact";
  } else {
    const checked = loadTrustCheckedPersona(origSource.configPath, "agent");
    if (checked.refusal) return { ok: false as const, error: checked.refusal };
    launchOptions = checked.def.launchOptions;
    stackNames = checked.def.stacks;
  }
  const runtime = deps.m["runtimeFor"](wakeEntry.launch.runtime);
  if (runtime.sleepPolicy !== "stop") return { ok: false as const, error: `runtime ${runtime.kind} does not support waking stopped seats` };
  const modeRefusal = deps.m["capabilityRefusal"](connector, { ...wakeEntry.launch, exact })
    ?? await seatModeRefusal(connector, runtime, launchOptions, harness.binaries, harness.path)
    ?? deps.m["eventsRefusal"](connector, wakeEntry.launch.events);
  if (modeRefusal) return { ok: false as const, error: modeRefusal };
  const authority = await deps.m["validateRetainedAuthority"](record.agent);
  const config = loadCotalConfig(deps.config.workspaceRoot, isTrustedProject);
  const retainedSession = wakeEntry.launch.sessionId;
  const useReopen = retainedSession !== undefined && (exact || persistedSession);
  const launchOpts: LaunchOpts = {
    name: wakeEntry.name,
    displayName: wakeEntry.displayName,
    role: wakeEntry.role,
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
    stacks: resolveSkillStacks(connector.name, stackNames),
    launchOptions,
    continueSession: retainedSession !== undefined && !useReopen ? retainedSession : undefined,
    reopenSession: useReopen ? retainedSession : undefined,
    subscribe: wakeEntry.launch.subscribe,
    allowSubscribe: wakeEntry.launch.allowSubscribe,
    allowPublish: wakeEntry.launch.allowPublish,
    capabilities: wakeEntry.launch.capabilities,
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
  const consent = decideLaunchConsent(launchOpts);
  consent.opts.fullAccess = await decideFullAccess(deps.m, connector, consent.opts, { caller: deps.caller });
  const spec = await connector.buildLaunch(consent.opts);
  return { ok: true as const, connector, runtime, launchOpts: consent.opts, consentEnv: consent.env, spec, retainedSession, config };
}

async function prepareWakeStart(
  deps: WokenLaunchDeps,
  record: AsleepSeatRecord,
  wakeEntry: ManagerResumeAgent,
  origSource: ManagerResumeAgent["launch"]["source"],
  persistedSession: boolean,
) {
  let spec: LaunchSpec | undefined;
  let custody: RuntimeReference | undefined;
  const seat = { name: wakeEntry.name, id: seatIdOf(record), lifecycleUid: wakeEntry.identity.lifecycleUid };
  try {
    const built = await resolveWakeLaunchSpec(deps, record, wakeEntry, origSource, persistedSession);
    if (!built.ok) return wakeDidNotStart(wakeEntry.name, built.error);
    spec = built.spec;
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
    deps.recordPlacement();
    return { ...built, joinedAfter, adoptedSeed, readinessTimeoutMs, seat, custody };
  } catch (error) {
    removeOwned(wakeEntry.name, ownedLaunchArtifactDirs(spec?.artifacts));
    return refuseWakeWithCustody(deps.m, seat, custody, error);
  }
}

async function refuseWakeWithCustody(
  manager: Manager,
  seat: { name: string; id: string; lifecycleUid: string },
  reserved: RuntimeReference | undefined,
  cause: unknown,
): Promise<WakeRelaunchFailure> {
  const reply = wakeDidNotStart(seat.name, cause);
  if (reserved) {
    try {
      await manager["seatCustody"].clearRefusedWakeCustody(seat, reserved);
    } catch (error) {
      const refused = {
        ...reply,
        error: `${reply.error}; could not clear ${seat.name}'s refused wake reservation (${wakeFailureCause(error)})`,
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
  persistedSession: boolean,
  ownedFailureText = false,
): Promise<{ ok: true } | WakeRelaunchFailure> {
  const prepared = await prepareWakeStart(deps, record, wakeEntry, origSource, persistedSession);
  if (!prepared.ok) return prepared;
  const { connector, runtime, launchOpts, spec, retainedSession, joinedAfter, adoptedSeed, readinessTimeoutMs, seat, custody } = prepared;
  let handle;
  try {
    handle = await deps.m["spawnCustodied"](runtime, wakeEntry.name, spec, wakeEntry.launch.cwd, custody, wakeEntry.launch.connector);
  } catch (error) {
    // A runtime can lose the handle after starting a child. Only SpawnRefused proves no handoff.
    if (error instanceof SpawnRefused) return refuseWakeWithCustody(deps.m, seat, custody, error);
    return { ok: false, code: "OPERATION_UNKNOWN", error: `could not confirm ${wakeEntry.name}'s wake process did not start; custody was kept (${wakeFailureCause(error)})` };
  }
  const idObj = record.agent.identity;
  let controlPath: string | undefined;
  if (spec.control) {
    removeRetainedControlRecord(deps.config.workspaceRoot, deps.config.space, wakeEntry.name, idObj.lifecycleUid);
    controlPath = writeRetainedControlRecord(deps.config.workspaceRoot, {
      version: 1,
      space: deps.config.space,
      name: wakeEntry.name,
      lifecycleUid: idObj.lifecycleUid,
      instanceId: deps.state.managerInstanceId!,
      control: spec.control,
    });
  }
  const managed: ManagedAgent = {
    name: wakeEntry.name,
    ...(wakeEntry.displayName !== undefined ? { displayName: wakeEntry.displayName } : {}),
    role: wakeEntry.role,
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
    authorityParent: wakeEntry.authorityParent,
    startedAt: Date.now(),
    handle,
    control: spec.control,
    launch: {
      runtime: wakeEntry.launch.runtime,
      ...(wakeEntry.launch.staticManagerInstanceRoutes === true ? { staticManagerInstanceRoutes: true as const } : {}),
      source: structuredClone(origSource),
      cwd: wakeEntry.launch.cwd,
      model: wakeEntry.launch.model,
      variant: connector.name === "claude" ? spec.env?.COTAL_VARIANT : wakeEntry.launch.variant,
      modes: wakeEntry.launch.modes,
      subscribe: wakeEntry.launch.subscribe,
      allowSubscribe: wakeEntry.launch.allowSubscribe,
      allowPublish: wakeEntry.launch.allowPublish,
      capabilities: wakeEntry.launch.capabilities,
      ...(wakeEntry.launch.endpoints?.length ? { endpoints: copyPersonaEndpoints(wakeEntry.launch.endpoints) } : {}),
      events: wakeEntry.launch.events,
      eventPayloads: deps.config.eventPayloadsWithheld ? false : wakeEntry.launch.eventPayloads,
      ...optInLaunchFields(wakeEntry.launch),
      shareTools: wakeEntry.launch.shareTools,
      forkSource: record.agent.launch.forkSource,
      ...(record.agent.launch.resumed ? { resumed: record.agent.launch.resumed } : {}),
      sessionId: retainedSession,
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
  // Readiness keeps its original budget, from the moment this launch runs. The session proof may
  // arrive until the end of that budget or 15 s after readiness ended, whichever is later.
  const readyBy = performance.now() + readinessTimeoutMs;
  try {
    const pid = handle.pid;
    const boot = bootToken();
    const start = pid === undefined ? undefined : processStartToken(pid);
    if (pid !== undefined && boot && start) deps.recordPlacement({ pid, boot, start });
    await deps.m["recordSlotRuntime"](managed);
    const readiness = await deps.m["awaitReadiness"](managed, Math.max(0, readyBy - performance.now()), { joinedAfter, reapOnExit: false });
    // The uncertain detail tells the reader the process runs and to leave it alone, and this wake stops it.
    if (!readiness.ok) throw new Error(readiness.uncertain ? `${managed.name} did not join the mesh within ${readinessTimeoutMs}ms` : readiness.detail);
    const proveBy = Math.max(readyBy, performance.now() + SESSION_PROOF_MS);
    await deps.m["armSessionRecovery"](managed, proveBy);
    const expected = retainedSession ?? deps.m["readManagedSession"](managed);
    if (!managed.control) throw new Error(`${managed.name} has no authenticated session proof`);
    const actual = await controlSessionBy(managed.control, proveBy);
    if (actual !== expected) {
      return stopFailedWake(deps, managed, `${managed.name} woke into conversation ${actual}, not ${expected}`, ownedFailureText);
    }
    managed.launch.sessionId = actual;
  } catch (error) {
    return stopFailedWake(deps, managed, error, ownedFailureText);
  }
  return { ok: true };
}

/** `ownedText`: the reply carries only the Manager's own text, and the cause, which can hold the
 *  seat's output, is written nowhere: not to the reply, a log or the failure details. */
async function stopFailedWake(deps: WokenLaunchDeps, managed: ManagedAgent, cause: unknown, ownedText = false): Promise<WakeRelaunchFailure> {
  managed.terminalizing = true;
  const shown = ownedText ? `${managed.name}'s wake did not finish` : wakeFailureCause(cause);
  try {
    managed.handle.stop({ graceful: false });
    await deps.m["awaitHandleExit"](managed.handle);
    deps.m["agents"].delete(managed.name);
    const reply = { ok: false, code: "OPERATION_FAILED", error: `${shown}; its process has exited and it stays asleep` } as const;
    wakeFailureDetails.set(reply, shown);
    return reply;
  } catch (error) {
    return { ok: false, code: "OPERATION_UNKNOWN", error: `${shown}; custody was kept because exit was not confirmed${ownedText ? "" : ` (${wakeFailureCause(error)})`}` };
  }
}
