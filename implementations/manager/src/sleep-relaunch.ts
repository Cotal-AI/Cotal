import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  DEV_OWNER,
  copyPersonaEndpoints,
  ensureDirNoSymlink,
  identityFromCreds,
  inspectCredHealth,
  loadCotalConfig,
  modelPolicyEnv,
  parsePrincipalKey,
  principalKey,
  rejectionText,
  resolveAuthProvider,
  type CleanupFailure,
  type ControlReply,
  type EpCaller,
  type LaunchOpts,
  type Presence,
} from "@cotal-ai/core";
import {
  agentLifecycleSecretFilePaths,
  agentSecretKeyForFile,
  isTrustedProject,
  loadTrustCheckedPersona,
  manifestPersonaLaunchOptionsRefusal,
  userAuthStateDir,
} from "@cotal-ai/workspace";
import { authorizeNamedControl } from "./authorize.js";
import { launchFixedOptions, optInLaunchFields } from "./harness-resolution.js";
import { seatModeRefusal } from "./harness-sessions.js";
import { launchSpecForRun } from "./launch.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerStartState } from "./manager-start-state.js";
import type { ManagedAgent, Manager, ManagerResumeAgent } from "./manager.js";
import { removeAsleepSeatRecord, writeAsleepSeatRecord, type AsleepSeatRecord } from "./resume.js";
import type { TeardownTarget } from "./retirement.js";
import { isCustodialRuntime } from "./runtime/index.js";

/** Build the system-prompt notice injected into a woken conversation (`sleep-and-wake.md` §Wake notice). */
export function renderWakeNotice(asleepAt: number, wokeAt: number, missingSessionId?: string): string {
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

export function sleepWakePersonaPath(root: string, space: string, lifecycleUid: string): string {
  const dir = ensureDirNoSymlink(root, ".cotal", "run", "sleep-wake", space);
  return resolve(dir, `${lifecycleUid}.md`);
}

export function sessionExistsOnHost(sessionId: string): boolean {
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (!home) return true;
  const piSessions = join(home, ".pi", "agent", "sessions");
  if (!existsSync(piSessions)) return false;
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(full)) return true;
      } else if (entry.isFile() && entry.name.includes(sessionId) && entry.name.endsWith(".jsonl")) {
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
    status: "asleep",
    uptimeMs: Math.max(0, observedAt - startedAtMs),
    mesh: (seen?.status ?? "asleep") as Presence["status"],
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
      return { ok: false, reply: { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: rejectionText(error), outcome: "not-executed" } };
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
      return { ok: false, reply: { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: text, outcome: "not-executed" } };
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
): Promise<AsleepSeatRecord> {
  const id = record.agent.identity;
  if (id.mode !== "static" || !state.auth || state.userMode) return record;
  const credsPath = resolve(id.credential.path);
  const stored = await config.secrets.get(agentSecretKeyForFile(credsPath, config.space));
  if (stored === undefined) return record;
  if (inspectCredHealth(stored).state === "healthy") return record;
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
  config: Readonly<ManagerConfig>;
  state: ManagerStartState;
  parts: ManagerParts;
}

/** Relaunch a sleeping `sleepPolicy === "stop"` seat with its wake notice injected into a transient persona snapshot. */
export async function relaunchSleepingSeat(
  deps: WokenLaunchDeps,
  record: AsleepSeatRecord,
  sessionFile: string | undefined,
  wokeAt: number,
): Promise<{ ok: true; sessionId: string; conversation: "same" | "fresh"; lifecycleUid: string } | { ok: false; error: string }> {
  const sleepInfo = record.sleep;
  const origSource = record.agent.launch.source;
  const baseText = readFileSync(origSource.configPath, "utf8");
  let conversation: "same" | "fresh" = "same";
  let persisted = sleepInfo.sessionDigest !== undefined;
  if (sessionFile !== undefined) {
    if (!existsSync(sessionFile)) {
      conversation = "fresh";
      persisted = false;
    } else {
      persisted = true;
    }
  } else if (persisted && !sessionExistsOnHost(sleepInfo.sessionId)) {
    conversation = "fresh";
    persisted = false;
  }

  const tempPersonaPath = sleepWakePersonaPath(deps.config.workspaceRoot, deps.config.space, record.agent.identity.lifecycleUid);
  try {
    const notice = renderWakeNotice(sleepInfo.at, wokeAt, conversation === "fresh" ? sleepInfo.sessionId : undefined);
    writeFileSync(tempPersonaPath, `${baseText.trimEnd()}${notice}`, { mode: 0o600 });
    const tempSha = sha256File(tempPersonaPath);
    const wakeEntry: ManagerResumeAgent = structuredClone({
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

    const reply = await spawnWokenProcess(deps, record, wakeEntry, origSource, persisted);
    rmSync(tempPersonaPath, { force: true });
    if (!reply.ok) {
      return { ok: false, error: reply.error ?? `could not wake ${record.agent.name}` };
    }
    const managed = deps.m["agents"].get(record.agent.name)!;
    managed.launch.source = structuredClone(origSource);
    if (managed.restart) managed.restart.opts.configPath = origSource.configPath;
    return {
      ok: true,
      sessionId: managed.launch.sessionId ?? sleepInfo.sessionId,
      conversation,
      lifecycleUid: managed.lifecycleUid,
    };
  } catch (error) {
    rmSync(tempPersonaPath, { force: true });
    return { ok: false, error: rejectionText(error) };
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
  await deps.parts.connectorInventory.refreshConnectors(connector.name, true);
  const harness = deps.parts.harnessResolution.launchHarness(connector);
  if ("refusal" in harness) return { ok: false as const, error: harness.refusal };
  let launchOptions: Record<string, unknown> | undefined;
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
  }
  const runtime = deps.m["runtimeFor"](wakeEntry.launch.runtime);
  const modeRefusal = seatModeRefusal(connector, runtime, launchOptions, harness.binaries);
  if (modeRefusal) return { ok: false as const, error: modeRefusal };
  const authority = await deps.m["validateRetainedAuthority"](record.agent);
  const config = loadCotalConfig(deps.config.workspaceRoot, isTrustedProject);
  const retainedSession = wakeEntry.launch.sessionId;
  const useReopen = retainedSession !== undefined && (exact || persistedSession);
  const launchOpts: LaunchOpts = {
    ...deps.m["hostLaunchFields"](config, wakeEntry.launch.connector, wakeEntry.launch.shareTools, harness),
    name: wakeEntry.name,
    displayName: wakeEntry.displayName,
    role: wakeEntry.role,
    id: authority.id,
    creds: authority.creds,
    userAuth: authority.userAuth,
    lifecycleUid: wakeEntry.identity.lifecycleUid,
    acceptedToken: wakeEntry.identity.mode === "static" ? wakeEntry.identity.issued?.acceptedToken : undefined,
    configPath: wakeEntry.launch.source.configPath,
    model: wakeEntry.launch.model,
    variant: wakeEntry.launch.variant,
    modes: wakeEntry.launch.modes,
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
  };
  const spec = connector.buildLaunch(launchOpts);
  spec.env = { ...spec.env, COTAL_MANAGER_INSTANCE: deps.state.managerInstanceId!, ...modelPolicyEnv(config, launchOpts.role), COTAL_HOST: hostname() };
  return { ok: true as const, connector, runtime, launchOpts, spec, retainedSession };
}

async function spawnWokenProcess(
  deps: WokenLaunchDeps,
  record: AsleepSeatRecord,
  wakeEntry: ManagerResumeAgent,
  origSource: ManagerResumeAgent["launch"]["source"],
  persistedSession: boolean,
): Promise<ControlReply> {
  const built = await resolveWakeLaunchSpec(deps, record, wakeEntry, origSource, persistedSession);
  if (!built.ok) return { ok: false, error: built.error };
  const { connector, runtime, launchOpts, spec, retainedSession } = built;
  const principal = principalKey(seatOwnerOf(record), seatActorOf(record)).key;
  const joinedAfter = deps.m["ep"].getRoster()
    .filter((p) => p.card.id === principal && p.lifecycleUid === wakeEntry.identity.lifecycleUid)
    .reduce((max, p) => Math.max(max, p.ts), 0) + 1;

  deps.parts.namesCapacity.reserve(wakeEntry.name, seatOwnerOf(record));
  try {
    let adoptedSeed: string | undefined;
    if (record.agent.identity.mode === "static") {
      const stored = await deps.config.secrets.get(agentSecretKeyForFile(resolve(record.agent.identity.credential.path), deps.config.space));
      if (stored) adoptedSeed = identityFromCreds(stored).seed;
    }
    const readinessTimeoutMs = connector.readinessTimeoutMs ?? deps.config.readinessTimeoutMs;
    const resumeId = seatIdOf(record);
    const custody = isCustodialRuntime(runtime) ? runtime.reserve() : undefined;
    if (custody) await deps.m["recordSlotCustody"]({ name: wakeEntry.name, id: resumeId, lifecycleUid: wakeEntry.identity.lifecycleUid }, custody);
    const handle = await deps.m["spawnCustodied"](runtime, wakeEntry.name, spec, wakeEntry.launch.cwd, custody);
    const idObj = record.agent.identity;
    const managed: ManagedAgent = {
      name: wakeEntry.name,
      ...(wakeEntry.displayName !== undefined ? { displayName: wakeEntry.displayName } : {}),
      role: wakeEntry.role,
      agent: wakeEntry.launch.connector,
      id: resumeId,
      seed: adoptedSeed,
      ...(idObj.mode === "static" && idObj.issued ? { issued: idObj.issued } : {}),
      lifecycleUid: idObj.lifecycleUid,
      secretPaths: idObj.mode === "user"
        ? { actorToken: idObj.actorToken.path, sentinelCreds: idObj.sentinelCredential.path, health: idObj.health.path }
        : idObj.mode === "static"
          ? { creds: idObj.credential.path }
          : undefined,
      userOwner: idObj.mode === "user" ? idObj.owner : undefined,
      spawner: wakeEntry.spawner,
      authorityParent: wakeEntry.authorityParent,
      startedAt: Date.now(),
      handle,
      control: spec.control,
      launch: {
        runtime: wakeEntry.launch.runtime,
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
    await deps.m["recordSlotRuntime"](managed);
    const readiness = await deps.m["awaitReadiness"](managed, readinessTimeoutMs, { joinedAfter, reapOnExit: false });
    if (!readiness.ok) {
      managed.terminalizing = true;
      try { managed.handle.stop({ graceful: false }); } catch { /* ignore */ }
      if (managed.handle.waitForExit) await managed.handle.waitForExit().catch(() => {});
      deps.m["agents"].delete(wakeEntry.name);
      return { ok: false, error: readiness.detail };
    }
    if (managed.restart) {
      await deps.m["armSessionRecovery"](managed);
      managed.launch.sessionId = deps.m["readManagedSession"](managed);
    }
    managed.suppressCleanup = false;
    deps.m["watchExit"](managed);
    return { ok: true, data: { name: managed.name } };
  } finally {
    deps.parts.namesCapacity.release(wakeEntry.name);
  }
}
