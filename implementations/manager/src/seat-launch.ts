import type { ExecutionConnector } from "./execution-connector.js";
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { agentFilePath, ARTIFACTS_CAPABILITY, ARTIFACTS_READ_CAPABILITY, assertLifecycleToken, assertValidChannel, DEFAULT_SERVER, digestIdToken, EpEnvelopeError, eventChannel, eventChannelPrincipal, grantOverreach, grantParts, heldFileCapability, holdsNoPresenceKey, isIssuedCaller, issuedSpawnerStanding, MAX_SCHEDULE_MS, mayFetchArtifacts, parsePersonaEndpoints, parsePersonaTags, parsePrincipalKey, personaDir, personaLinkTarget, principalKey, registry, rejectionText, renderOnceTask, resolveAuthProvider, resolveReadAcl, runDriverCaller, shownSpawner, withIssuerSession, type AgentDef, type Connector, type ControlReply, type CotalEndpoint, type DelegatedGrant, type EpCaller, type EpCapability, type GrantOverreach, type InlinePersona, type IssuedStore, type IssuedSubjectPermissions, type LaunchOpts, type LifecycleStateTransport, type MeshLaunchAgent, type RunAdmission, type RunRevocation } from "@cotal-ai/core";
import { decideFullAccess, type LaunchCaller } from "./full-access.js";
import type { ChannelMode } from "./plugin-channel-mode.js";
import { CLI_USER_ACTOR, loadTrustCheckedPersona, manifestExtensionNames, manifestPersonaLaunchOptionsRefusal, migrateDefaultPersonaFile, PersonaSourceError, resolveAgentType, stackJournalPath, userAuthStateDir } from "@cotal-ai/workspace";
import type { KV } from "@nats-io/kv";
import { inlinePersonaDir } from "./launch.js";
import { HarnessSessions, isSessionHandle, seatModeRefusal } from "./harness-sessions.js";
import { SessionTransfers } from "./session-transfers.js";
import { listDirectory } from "./list-dir.js";
import { MANAGER_ENDPOINT } from "./manager-service-contract.js";
import type { Manager } from "./manager.js";
import type { ManagerParts } from "./manager-parts.js";
import type { RunHosting } from "./run-hosting.js";
import type { ExecutionRuntime } from "./runtime/index.js";
import { HostedPtyRuntime } from "./runtime/hosted-pty.js";
import { SeatStart } from "./seat-start.js";
import { hostedInteractiveGrant, launchCredentialRefusal } from "./starter-channel-access.js";
import type { ManagedAgent, SpawnHooks, StartAgentOpts } from "./seat-types.js";
import { onceTurnNote, turnHoldToken } from "./turn-relay.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerStartState } from "./manager-start-state.js";

/** The goal index's bound on a relay note (core `GOAL_INDEX_NOTE_MAX`). A once task's note must
 *  fit it, and is refused at admission when it cannot. */
const TURN_NOTE_MAX = 65536;

const LISTS = ["subscribe", "allowSubscribe", "allowPublish", "capabilities", "callerCapabilities", "shareTools"] as const;

/** The caller keeps the arrays it passed, so a launch form is admitted with its own copies: a later
 *  write to the caller's array cannot change what the manager grants, shares or preserves. A value that
 *  is no array is left as it is, and refused where it is read. */
export function ownLists<T extends { [K in (typeof LISTS)[number]]?: readonly string[] }>(form: T): T {
  const own: { [K in (typeof LISTS)[number]]?: readonly string[] } = { ...form };
  for (const list of LISTS) if (Array.isArray(own[list])) own[list] = [...own[list]];
  return own as T;
}

/** The inline record is admitted the same way, one level deeper: the record itself, its lists, and
 *  each `endpoints` entry with its commands. It is still untrusted here, so a shape the validator
 *  will refuse is copied as far as it goes and refused where it is read. */
export function ownPersona(record: InlinePersona): InlinePersona {
  if (record === null || typeof record !== "object" || Array.isArray(record)) return record;
  const owned = ownLists({ ...record });
  if (Array.isArray(record.tags)) owned.tags = [...record.tags];
  const endpoints: unknown = owned.endpoints;
  if (Array.isArray(endpoints))
    owned.endpoints = endpoints.map((e: unknown) => {
      if (e === null || typeof e !== "object" || Array.isArray(e)) return e;
      const entry = { ...(e as Record<string, unknown>) };
      if (Array.isArray(entry.commands)) entry.commands = [...entry.commands];
      return entry;
    }) as InlinePersona["endpoints"];
  return owned;
}

/** What bounds the grant a spawn hands its helper on a static mesh (SPEC 13.15). Nothing for the
 *  manager's own composition root, an operator instrument or a spawner holding the admin set; no
 *  grant at all for a caller whose evidence does not resolve; no spawn at all for a run that was
 *  revoked or whose revocation marker cannot be read; a run's admitted ceiling for its spawns;
 *  otherwise the caller's evidence. `issued` is the standing for which the caller's own issued evidence
 *  exempts it. */
export type StaticSpawnBound =
  | { kind: "exempt"; issued?: "instrument" | "admin" }
  | { kind: "none"; reason: string }
  | { kind: "refused"; reason: string }
  | { kind: "bounded"; caller: EpCaller; ceiling: IssuedSubjectPermissions; run?: string };

/** The workflow run a spawn acts for (SPEC 14.8): the run this manager drives under the spawn's
 *  caller, or, on a static mesh, a run hosted elsewhere whose spawn reached this manager, read from
 *  its admission. That run's revocation marker is read with the admission; a hosted run's is read at
 *  the bound. */
export type SpawnRun = { admission: RunAdmission; hosted: boolean } | { refused: string };

/** Why a revoked run starts no helper, the same words wherever the marker is read. */
function revokedRunRefusal(runId: string, revoked: RunRevocation): string {
  return `run ${runId} was revoked by ${revoked.by} (${revoked.reason}); a revoked run starts no helper (SPEC 14.8)`;
}

function personaPermissionProblem(path: string, error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM")
    return `cannot read persona: ${path} (${code}) on the manager's host. Check that the manager's account can read the file and traverse its parent directories.`;
}

const INLINE_PERSONA_KEYS = ["prompt", "role", "model", "variant", "description", "subscribe", "allowSubscribe", "allowPublish", "capabilities", "endpoints", "tags", "save"];

/** Read an inline persona into the definition a catalog file would load as, refusing what a file
 *  load refuses plus any shape the closed record does not take. The body is literal text: nothing in
 *  it becomes a field, so a body that starts with `---` stays body. */
function inlinePersonaDef(name: string, raw: unknown): { def: AgentDef; save: boolean } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("persona: expected an object");
  const rec = raw as Record<string, unknown>;
  const extra = Object.keys(rec).filter((k) => !INLINE_PERSONA_KEYS.includes(k));
  if (extra.length) throw new Error(`persona: unknown key ${extra[0]}; it takes ${INLINE_PERSONA_KEYS.join(", ")}`);
  const text = (k: string): string | undefined => {
    const v = rec[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !v.trim()) throw new Error(`persona.${k}: expected a non-blank string`);
    return v;
  };
  const list = (k: string): string[] | undefined => {
    const v = rec[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`persona.${k}: expected an array of strings`);
    return [...v] as string[];
  };
  const prompt = text("prompt");
  if (prompt === undefined) throw new Error("persona.prompt: required; it is the persona body");
  if (rec.save !== undefined && typeof rec.save !== "boolean") throw new Error("persona.save: expected a boolean");
  const def: AgentDef = {
    name,
    persona: prompt.trim(),
    role: text("role"),
    model: text("model"),
    variant: text("variant"),
    description: text("description"),
    subscribe: list("subscribe"),
    allowSubscribe: list("allowSubscribe"),
    allowPublish: list("allowPublish"),
    capabilities: list("capabilities"),
    endpoints: parsePersonaEndpoints(rec.endpoints, "persona"),
    tags: parsePersonaTags(rec.tags),
  };
  // The checks a file load makes on these fields: channel names, and the read set within the read ACL.
  try {
    for (const ch of [...(def.subscribe ?? []), ...(def.allowSubscribe ?? []), ...(def.allowPublish ?? [])]) assertValidChannel(ch);
    resolveReadAcl(def.subscribe ?? [], def.allowSubscribe);
  } catch (e) {
    throw new Error(`persona: ${rejectionText(e)}`);
  }
  return { def, save: rec.save === true };
}

/** The refusal of a saved persona that another identity owns. An identity of the same person learns which one saved it.
 *  Anybody else learns no more than for a name the catalog lacks. */
function withheldPersona(ref: string, savedBy: string, askedBy: string): string {
  const saved = parsePrincipalKey(savedBy);
  if (saved === null || saved.owner !== parsePrincipalKey(askedBy)?.owner) return `no persona "${ref}"`;
  const who = saved.actor === CLI_USER_ACTOR ? "your terminal" : `"${saved.actor}"`;
  return `persona "${ref}" was saved under your sign-in by ${who}, and only ${who} or an admin may start it. Start it from there, or save it again under another name`;
}

/** The refusal a user-auth mesh gives a persona that names `endpoints`. */
export function userMeshEndpointsRefusal(door: "spawn" | "define-persona"): string {
  return `${door}: this mesh has per-user auth, where endpoint access comes from the service owner's grants and a persona cannot hand it on (SPEC 13.15). ` +
    "Drop `endpoints` from the persona, and ask the operator to grant the helper with `cotal service-endpoint grant` once it runs.";
}

/**
 * Event channels in `channels` that do NOT belong to `{owner, actor}`.
 *
 * ONE HELPER FOR EVERY SEAM THAT ARMS AN ACL, and that is the whole design. The rule first existed
 * only at the spawn accept seam, and a security review found the hole that shape guarantees: resume
 * re-arms a managed row straight from the inventory document, and `renewManagedStaticCred` re-mints
 * the JWT from that row, so an admin-supplied inventory could carry a foreign concrete event channel
 * past a fence that only ever looked at spawns. A rule with one call site is a rule that covers one
 * door.
 *
 * IT COMPARES PRINCIPALS, NOT STRINGS. `eventChannelPrincipal` decodes the channel back to the
 * `{owner, actor}` it names, so this is mode-independent: static keys the actor on the allocated
 * nkey and user mode keys it on the alias, and neither needs its own branch here.
 *
 * STATED LIMIT, unchanged and asserted by a cell: the decode refuses anything that is not exactly
 * two principal tokens, so a WILDCARD is not an event channel to it. `events.<owner>.>` and
 * `events.>` pass untouched and are governed by ordinary ACL authority. This closes the concrete
 * form, which is what a caller writes when it knows which agent it wants to read, and not the
 * wildcard form, which is what an operator writes deliberately for an observer.
 */
export function foreignEventChannels(channels: readonly string[], owner: string, actor: string): string[] {
  return channels.filter((ch) => {
    const p = eventChannelPrincipal(ch);
    return p !== null && !(p.owner === owner && p.actor === actor);
  });
}

/** What {@link SeatLaunch} reads from the Manager. Every entry is read at use, so a field the
 *  Manager assigns after construction is always current, and a Manager method a test replaces is
 *  the one that runs. */
export interface SeatLaunchDeps {
  installedExtensions: () => boolean;
  ep: () => CotalEndpoint;
  agentFor: (name: string) => ManagedAgent | undefined;
  runHosting: () => RunHosting | undefined;
  requiredRuntime: () => ExecutionRuntime;
  meshMode: () => "open" | "static" | "user";
  executionRefusal: () => string;
  nameError: (name: string) => string | undefined;
  canReadPersona: (owner: string | undefined, caller: string, admin: boolean) => boolean;
  epAdminReach: (caller: EpCaller) => Promise<boolean>;
  startAgent: (opts: StartAgentOpts) => Promise<ControlReply>;
  awaitHandleExit: (...args: Parameters<Manager["awaitHandleExit"]>) => ReturnType<Manager["awaitHandleExit"]>;
  awaitReadiness: (...args: Parameters<Manager["awaitReadiness"]>) => ReturnType<Manager["awaitReadiness"]>;
  awaitStartupOutcome: (...args: Parameters<Manager["awaitStartupOutcome"]>) => ReturnType<Manager["awaitStartupOutcome"]>;
  capabilityRefusal: (...args: Parameters<Manager["capabilityRefusal"]>) => ReturnType<Manager["capabilityRefusal"]>;
  delegatedLaunched: () => Manager["delegatedLaunched"];
  dropInlineSnapshot: (...args: Parameters<Manager["dropInlineSnapshot"]>) => ReturnType<Manager["dropInlineSnapshot"]>;
  endOnceBeforeServe: (...args: Parameters<Manager["endOnceBeforeServe"]>) => ReturnType<Manager["endOnceBeforeServe"]>;
  eventsRefusal: (...args: Parameters<Manager["eventsRefusal"]>) => ReturnType<Manager["eventsRefusal"]>;
  fileDigest: (...args: Parameters<Manager["fileDigest"]>) => ReturnType<Manager["fileDigest"]>;
  /** {@link decideFullAccess}. */
  fullAccess: (connector: ExecutionConnector, launch: Parameters<typeof decideFullAccess>[2], asked: LaunchCaller) => Promise<true | undefined>;
  hostLaunchFields: (...args: Parameters<Manager["hostLaunchFields"]>) => ReturnType<Manager["hostLaunchFields"]>;
  launchOwner: (...args: Parameters<Manager["launchOwner"]>) => ReturnType<Manager["launchOwner"]>;
  leaseStopping: () => Manager["leaseStopping"];
  loadSeatRuntime: (...args: Parameters<Manager["loadSeatRuntime"]>) => ReturnType<Manager["loadSeatRuntime"]>;
  namesCapacity: () => Manager["namesCapacity"];
  openOnceDelivery: (...args: Parameters<Manager["openOnceDelivery"]>) => ReturnType<Manager["openOnceDelivery"]>;
  place: (...args: Parameters<Manager["place"]>) => ReturnType<Manager["place"]>;
  provisionUserAgent: (...args: Parameters<Manager["provisionUserAgent"]>) => ReturnType<Manager["provisionUserAgent"]>;
  readerRemedy: (...args: Parameters<Manager["readerRemedy"]>) => ReturnType<Manager["readerRemedy"]>;
  resolveConnector: (...args: Parameters<Manager["resolveConnector"]>) => ReturnType<Manager["resolveConnector"]>;
  retirement: () => Manager["retirement"];
  runtimeFor: (...args: Parameters<Manager["runtimeFor"]>) => ReturnType<Manager["runtimeFor"]>;
  seatCustody: () => Manager["seatCustody"];
  sessionRecovery: () => Manager["sessionRecovery"];
  shredUserSecrets: (...args: Parameters<Manager["shredUserSecrets"]>) => ReturnType<Manager["shredUserSecrets"]>;
  staticLifecycle: () => Manager["staticLifecycle"];
  stopAndTrack: (...args: Parameters<Manager["stopAndTrack"]>) => ReturnType<Manager["stopAndTrack"]>;
  trackDeprovision: (...args: Parameters<Manager["trackDeprovision"]>) => ReturnType<Manager["trackDeprovision"]>;
  transcripts: () => Manager["transcripts"];
  userProvision: () => Manager["userProvision"];
  watchExit: (...args: Parameters<Manager["watchExit"]>) => ReturnType<Manager["watchExit"]>;
  watchOnceExit: (...args: Parameters<Manager["watchOnceExit"]>) => ReturnType<Manager["watchOnceExit"]>;
  withIssuer: <T>(fn: (i: { store: IssuedStore; accepted: KV }) => Promise<T>) => Promise<T>;
  withLifecycleExecutor: <T>(pin: { owner: string; actor: string; lifecycleUid: string; alias: string }, fn: (t: LifecycleStateTransport) => Promise<T>) => Promise<T>;
  withProvisioner: <T>(fn: (prov: CotalEndpoint) => Promise<T>) => Promise<T>;
}

/** Builds the {@link SeatLaunchDeps} for a Manager. It reads Manager members by name at each use, so a
 *  field the Manager assigns later is current and a member a test replaces on the instance is the one that runs. */
export function seatLaunchDeps(m: Manager): SeatLaunchDeps {
  return {
    installedExtensions: () => m["installedExtensions"],
    ep: () => m["ep"],
    agentFor: (name) => m["agents"].get(name),
    runHosting: () => m["runHosting"],
    requiredRuntime: () => m["requiredRuntime"],
    meshMode: () => m["meshMode"],
    executionRefusal: () => m["executionRefusal"](),
    nameError: (name) => m["nameError"](name),
    canReadPersona: (owner, caller, admin) => m["canReadPersona"](owner, caller, admin),
    epAdminReach: (caller) => m["epAdminReach"](caller),
    startAgent: (opts) => m["startAgent"](opts),

    awaitHandleExit: (...args) => m["awaitHandleExit"](...args),
    awaitReadiness: (...args) => m["awaitReadiness"](...args),
    awaitStartupOutcome: (...args) => m["awaitStartupOutcome"](...args),
    capabilityRefusal: (...args) => m["capabilityRefusal"](...args),
    delegatedLaunched: () => m["delegatedLaunched"],
    dropInlineSnapshot: (...args) => m["dropInlineSnapshot"](...args),
    endOnceBeforeServe: (...args) => m["endOnceBeforeServe"](...args),
    eventsRefusal: (...args) => m["eventsRefusal"](...args),
    fileDigest: (...args) => m["fileDigest"](...args),
    fullAccess: (connector, launch, asked) => decideFullAccess(m, connector, launch, asked),
    hostLaunchFields: (...args) => m["hostLaunchFields"](...args),
    launchOwner: (...args) => m["launchOwner"](...args),
    leaseStopping: () => m["leaseStopping"],
    loadSeatRuntime: (...args) => m["loadSeatRuntime"](...args),
    namesCapacity: () => m["namesCapacity"],
    openOnceDelivery: (...args) => m["openOnceDelivery"](...args),
    place: (...args) => m["place"](...args),
    provisionUserAgent: (...args) => m["provisionUserAgent"](...args),
    readerRemedy: (...args) => m["readerRemedy"](...args),
    resolveConnector: (...args) => m["resolveConnector"](...args),
    retirement: () => m["retirement"],
    runtimeFor: (...args) => m["runtimeFor"](...args),
    seatCustody: () => m["seatCustody"],
    sessionRecovery: () => m["sessionRecovery"],
    shredUserSecrets: (...args) => m["shredUserSecrets"](...args),
    staticLifecycle: () => m["staticLifecycle"],
    stopAndTrack: (...args) => m["stopAndTrack"](...args),
    trackDeprovision: (...args) => m["trackDeprovision"](...args),
    transcripts: () => m["transcripts"],
    userProvision: () => m["userProvision"],
    watchExit: (...args) => m["watchExit"](...args),
    watchOnceExit: (...args) => m["watchOnceExit"](...args),
    withIssuer: (fn) => m["withIssuer"](fn),
    withLifecycleExecutor: (pin, fn) => m["withLifecycleExecutor"](pin, fn),
    withProvisioner: (fn) => m["withProvisioner"](fn),
  };
}

/** The launch pipeline's leaf steps: spawn-directory checks, the connector inventory reads, the
 *  once-spawn and spawn-grant refusals, and the persona a spawn resolves to. */
export class SeatLaunch {
  /** The agent-start path. Shares this component's deps, and calls back into it for its leaf steps. */
  private readonly seatStart: SeatStart;
  /** The `harness-sessions` read and the handles a spawn's `resume` resolves. */
  readonly harnessSessions: HarnessSessions;
  /** Saved sessions on their way from and to other computers. */
  readonly sessionTransfers: SessionTransfers;

  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: SeatLaunchDeps, private readonly parts: Pick<ManagerParts, "brokerTransport" | "connectorInventory" | "harnessResolution" | "namesCapacity" | "personaCatalog" | "servePlane">, private readonly state: ManagerStartState) {
    this.harnessSessions = new HarnessSessions(parts, {
      // Read at use: the Manager fills its config after it builds its parts.
      workspaceRoot: () => config.workspaceRoot,
      // Only a Manager registered for one signed-in owner runs for that person alone.
      owner: () => config.remoteAuthority?.owner,
      userMode: () => state.userMode,
      runtime: () => deps.requiredRuntime(),
      resolveSpawnCwd: (value) => this.resolveSpawnCwd(value),
      liveControl: (pin, owner, agent, cwd) => {
        const seat = deps.agentFor(pin.actor);
        if (seat?.userOwner !== owner || seat.agent !== agent || seat.lifecycleUid !== pin.uid || seat.launch.cwd !== cwd ||
          seat.handedOff || seat.terminalizing || seat.suppressCleanup || seat.restart?.recovering || seat.handle.status() !== "running") return undefined;
        return seat.control;
      },
    });
    this.sessionTransfers = new SessionTransfers({
      sessions: this.harnessSessions,
      instanceId: () => this.managerInstanceId,
      names: () => config.remoteAuthority && { space: config.space, servers: config.servers, authority: config.remoteAuthority, retirement: deps.retirement().pending },
    });
    this.seatStart = new SeatStart(config, deps, parts, {
      sessionChoice: (...args) => this.sessionChoice(...args),
      checkSpawnCwd: (...args) => this.checkSpawnCwd(...args),
      harnessUnavailableError: (...args) => this.harnessUnavailableError(...args),
      onceRefusal: (...args) => this.onceRefusal(...args),
      spawnerName: (...args) => this.spawnerName(...args),
      spawnPersona: (...args) => this.spawnPersona(...args),
      spawnRun: (...args) => this.spawnRun(...args),
      staticSpawnBound: (...args) => this.staticSpawnBound(...args),
      spawnBoundRefusal: (...args) => this.spawnBoundRefusal(...args),
      managedStaticInstanceReads: (...args) => this.managedStaticInstanceReads(...args),
      defaultCapabilities: (...args) => this.defaultCapabilities(...args),
      runFileCapability: (...args) => this.runFileCapability(...args),
      teamCapabilities: async (agent, ...starter) => {
        const { capabilities, lost } = await this.teamCapabilities(agent, ...starter);
        if (lost !== undefined) console.error(`! ${agent.name}: ${lost}`);
        return capabilities;
      },
    }, state);
  }
  private get managerInstanceId(): string { return this.state.managerInstanceId!; }
  private get auth() { return this.state.auth; }
  private get userMode() { return this.state.userMode; }

  /** The realpath, directory and search-permission checks a placed spawn directory must pass on this manager's host,
   * shared by the served `resolve-cwd` command and the `spawn` admission check (#385 item 2): one
   * function, so the two doors never drift. Creates nothing and never substitutes the workspace root. */
  checkSpawnCwd(resolved: string): { cwd: string; host: string } | { refusal: string } {
    let cwd = resolved;
    try {
      cwd = realpathSync(resolved);
    } catch (error) {
      return { refusal: `path cannot be resolved: ${rejectionText(error)}` };
    }
    try {
      if (!statSync(cwd).isDirectory()) return { refusal: "path is not a directory" };
      if (process.platform !== "win32") accessSync(cwd, constants.X_OK);
    } catch (error) {
      return { refusal: rejectionText(error) };
    }
    return { cwd, host: hostname() };
  }

  /** Refuse host directory reads before lookup when seats cannot use this host. */
  assertHostDirectoryExecution(): void {
    if (this.config.execution === "none") throw new EpEnvelopeError("unimplemented", this.deps.executionRefusal());
    if (this.config.execution === "runtime" && this.deps.requiredRuntime().spawnDelegated)
      throw new EpEnvelopeError("failed-precondition", `runtime "${this.deps.requiredRuntime().kind}" starts seats outside this host, so it cannot resolve a directory on this host's filesystem (cwd); the seat runs in its runtime resource's own directory`);
  }

  async listSpawnDirectory(args: Record<string, unknown>): ReturnType<typeof listDirectory> {
    this.assertHostDirectoryExecution();
    const { cwd } = this.resolveSpawnCwd(args.path ?? homedir());
    try {
      return await listDirectory(cwd, args.includeHidden === true, typeof args.limit === "number" ? args.limit : 200);
    } catch (error) {
      throw new EpEnvelopeError("failed-precondition", `directory cannot be listed on this host: ${JSON.stringify(cwd)} (${rejectionText(error)})`);
    }
  }

  /** Resolve a placed spawn directory without creating or substituting a workspace. */
  resolveSpawnCwd(value: unknown): { cwd: string; host: string } {
    this.assertHostDirectoryExecution();
    const asked = typeof value === "string" ? value : String(value ?? "");
    if (!isAbsolute(asked)) {
      throw new EpEnvelopeError("failed-precondition", "cwd does not resolve on this host: expected an absolute path",
        [{ kind: "ai.cotal.manager.absolute-directory-required" }], "not-executed");
    }
    const result = this.checkSpawnCwd(asked);
    if ("refusal" in result)
      throw new EpEnvelopeError("failed-precondition", `cwd does not resolve on this host: ${JSON.stringify(asked)} (${result.refusal})`);
    return result;
  }

  /** Connector names the manager can spawn WITHOUT importing: the manifest on the published binary,
   *  else whatever a composition root registered. Drives the `models` catalog enumeration. */
  connectorNames(): string[] {
    return this.deps.installedExtensions() ? manifestExtensionNames("connector") : registry.all<Connector>("connector").map((c) => c.name);
  }

  /** True when at least one declared connector is available. Empty inventory (or a failed
   *  inventory load) skips the class `one` subscribe for spawn/launch so this member cannot
   *  consume an unpinned request a sibling could serve. */
  classSpawnEnabled(): boolean {
    if (this.config.execution === "none") return false;
    return this.parts.connectorInventory.connectorStatuses.some((row) => row.state === "available");
  }

  omitClassCommands(): readonly string[] | undefined {
    return this.classSpawnEnabled() ? undefined : ["spawn", "launch"];
  }

  /** Named harness-unavailable refusal. Wire `spawn`/`launch` refusals name `--on` so a caller on
   *  the class rail or a pinned instance can act on this host or pin another manager in the space;
   *  the standing serve credential cannot enumerate sibling `svc.*.status` inventories, so the
   *  residual is the flag, not a list of capable instance ids. Direct in-process `startAgent` calls
   *  (`route` undefined) keep the local reason only. */
  harnessUnavailableError(reason: string, route?: "one" | "all" | "inst"): string {
    if (route === undefined) return reason;
    const clean = reason.replace(/\.+$/, "");
    if (route === "inst") {
      const pathFailure = this.parts.connectorInventory.applicationPathReadFailure;
      if (pathFailure && reason.endsWith(`; ${pathFailure}`)) return pathFailure;
      if (clean.startsWith("Claude wake channel setup failed:"))
        return `${clean}, or pin another manager in this space with --on <instance> (the whole id, as ps prints it)`;
      if (clean.includes("(restart this Manager to use it)"))
        return `${clean}. Restart this Manager to use the copy now on PATH, or pin another manager in this space with --on <instance> (the whole id, as ps prints it)`;
      if (clean.includes(" - not found"))
        return `${clean}. Restore the harness on this host, or pin another manager in this space with --on <instance> (the whole id, as ps prints it)`;
    }
    return `${clean}. This manager cannot launch that harness. The space may have other managers; pin one with --on <instance> (the whole id, as ps prints it)`;
  }

  /** The refusal for a `once` spawn this manager cannot run as one task: every check is made before
   *  anything is allocated, so a refused spawn leaves nothing behind. */
  async onceRefusal(connector: ExecutionConnector, runtime: ExecutionRuntime, launch: Pick<StartAgentOpts, "once" | "supervise" | "launchOptions" | "prompt" | "autoName">, spawner: string | undefined, hooks: SpawnHooks | undefined): Promise<string | undefined> {
    if (!hooks?.onOnce) return "once: a once task rides the spawn action, which this launch door is not";
    if (launch.prompt === undefined || launch.prompt.trim() === "") return "once: needs a prompt, which is the task";
    if (launch.supervise !== undefined) return "once: a once seat is never restarted, so it cannot carry supervise";
    // The task reaches the seat as a relayed turn, never as a message, so the seat would wait to be labelled forever.
    if (launch.autoName) return "once: a once seat cannot label itself from its first message (autoName)";
    if (!connector.supportsTurnRelay)
      return `once: the ${connector.name} connector cannot take a once task${connector.turnRelayRefusal ? `: ${connector.turnRelayRefusal}` : ""}`;
    // A hosted runtime starts a once seat in this process, where its startup outcome is reported.
    if (connector.onceNeedsConfirmed !== undefined && !runtime.reportsStartupOutcome && !(runtime instanceof HostedPtyRuntime))
      return `once: runtime "${runtime.kind}" does not report how a seat's startup ended, which a once seat on the ${connector.name} connector needs`;
    if (runtime.spawnDelegated) return `once: runtime "${runtime.kind}" starts seats outside this host, where this manager cannot prove the seat's exit`;
    const operator = await connector.waitsForOperator?.(launch.launchOptions);
    if (operator !== undefined) return `once: these launch options make the seat wait at ${operator} before it starts, so nothing could take its task`;
    // The task's relay record, measured with the widest deadline it could carry.
    const { note, payload } = onceTurnNote({
      prompt: launch.prompt, spawner: this.spawnerName(spawner),
      ...(launch.once!.deadlineMs !== undefined ? { deadlineAt: MAX_SCHEDULE_MS, holdToken: turnHoldToken("") } : {}),
      holdEpoch: this.parts.servePlane.serviceServe?.grant.epoch ?? 0,
      ...(connector.retireAfterExit ? { retire: connector.name } : {}),
      // The longest id token core accepts (endpoint-subjects `assertIdToken`).
      spawn: "x".repeat(64),
    });
    if (note.length > TURN_NOTE_MAX) return `once: the prompt is too long for one task (its relay record is ${note.length} characters, over ${TURN_NOTE_MAX})`;
    if (connector.turnFrameLimit !== undefined) {
      // The text the seat shows, rendered by the seat's own function with the widest values it could
      // carry: the task's goal id is a digest token, and a deadline renders as one ISO instant.
      const text = renderOnceTask({ goalId: digestIdToken("once"), payload, spawner: this.spawnerName(spawner), ...(launch.once!.deadlineMs !== undefined ? { deadlineAt: MAX_SCHEDULE_MS } : {}) });
      if (text.length > connector.turnFrameLimit)
        return `once: the prompt is too long for one ${connector.name} turn (the task renders to ${text.length} characters, over ${connector.turnFrameLimit})`;
    }
    return undefined;
  }

  /** How a once task names who sent it: the spawner's roster name, or its principal when that name is missing or only whitespace. */
  spawnerName(spawner: string | undefined): string {
    const id = spawner ?? this.deps.ep().ref().id;
    return shownSpawner(this.deps.ep().getRoster().find((p) => p.card.id === id)?.card.name, id);
  }

  /** The persona file a spawn loads and the harness it resolves, shared by `spawn` and the served
   *  `resolve-agent` read: a detached resume locates the session it carries with the connector this
   *  names, so the two doors must not drift (#2899). */
  async spawnPersona(
    opts: Pick<StartAgentOpts, "name" | "config" | "identity" | "agent" | "defaultAgent" | "resolved" | "persona">,
    spawner: string | undefined,
    authenticatedCaller: EpCaller | undefined,
    migrateShippedDefault = false,
  ): Promise<
    | { ref: string; configPath: string; def: AgentDef | undefined; agent: string; inline?: undefined }
    | { ref: string; configPath?: undefined; def: AgentDef; agent: string; inline: { save: boolean } }
    | { error: string; code?: "bad-request" }
  > {
    // Both config-taking wire commands and direct/roster starts enter here before interpreting
    // a path. A resolved manifest is host-built authority over its own materialized resource,
    // never a wire-supplied config override (the public schemas accept no `resolved` field).
    if (this.config.execution === "runtime" && this.deps.requiredRuntime().spawnDelegated && opts.config !== undefined && !opts.resolved)
      return { error: "delegated execution cannot use a manager-host persona config path; select a named persona" };
    // The spawn argument is a persona REF — a filename in `.cotal/agents` (the unique spawn KEY), or
    // a path via `--config`. It is NOT the mesh identity: the identity comes from inside the file
    // (`name:`), so a persona can be filed descriptively (review-critic.md) yet present under a
    // free-form name (socrates) — the same model `cotal spawn` already uses. You always spawn by
    // filename (unique on disk); two files can't collide on the key.
    const ref = opts.name.trim();
    if (!ref) return { error: "name required" };
    // An inline persona is its own definition, read here like a file so every later check sees a
    // def. It has no file until its snapshot is written, once the seat's lifecycle uid is final.
    if (opts.persona !== undefined) {
      if (opts.resolved || opts.config !== undefined || opts.identity !== undefined)
        return { error: "persona: an inline persona names the helper itself, so it takes no config, identity or manifest launch", code: "bad-request" };
      const refErr = this.deps.nameError(ref);
      if (refErr) return { error: refErr };
      let inline: { def: AgentDef; save: boolean };
      try {
        inline = inlinePersonaDef(ref, opts.persona);
      } catch (e) {
        return { error: rejectionText(e), code: "bad-request" };
      }
      // A save under a name the catalog already holds is refused here, before anything is allocated,
      // so the refusal starts nothing. The create-only write after the grant settles a race.
      if (inline.save) {
        const target = agentFilePath(this.config.workspaceRoot, ref);
        let taken = true;
        try {
          lstatSync(target);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { error: `persona.save: ${rejectionText(e)}` };
          taken = false;
        }
        if (taken)
          return { error: `persona.save: the catalog already holds a persona named "${ref}" (${target}). Spawn that persona by name, or pick another name to save this one under` };
      }
      return { ref, def: inline.def, agent: resolveAgentType({ flag: opts.agent, pin: undefined, callerDefault: opts.defaultAgent }), inline: { save: inline.save } };
    }
    // A catalog key ending in .md is still one filename stem. Only config selects a file path.
    const dottedCatalogKey = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.md$/.test(ref);
    if (!opts.config && !dottedCatalogKey) {
      const refErr = this.deps.nameError(ref);
      if (refErr) return { error: refErr };
    }

    // Resolve the persona file (fail loud — NO silent default-ACL fallback). A missing persona used
    // to mint DEFAULT creds (read `general` only, default-deny publish, no capabilities), so a
    // typo'd / renamed / spawned-by-display-name agent became live with silently-wrong ACLs — a
    // behavioral/security bug. Fail loud instead, matching `cotal spawn` (loadAgentFile throws).
    // This runs BEFORE the spawn path resolves its connector: the file's `agent:` pin participates in
    // the harness choice (flag > file > COTAL_DEFAULT_AGENT > default, #869), which is impossible if
    // the connector is materialized first.
    const configPath = opts.config ? agentFilePath(this.config.workspaceRoot, opts.config) : join(personaDir(this.config.workspaceRoot), `${ref}.md`);
    try { statSync(configPath); }
    catch (error) {
      const permission = personaPermissionProblem(configPath, error);
      if (permission !== undefined) return { error: permission };
      const code = (error as NodeJS.ErrnoException).code;
      const link = code === "ENOENT" || code === "ENOTDIR" ? personaLinkTarget(configPath) : undefined;
      if (link !== undefined)
        return { error: `the persona at ${configPath} is a symbolic link to a missing target: ${link}. Restore the link's target on the manager's host, or move the link aside and put a regular persona file in its place.` };
      return { error: opts.config ? `agent file not found: ${configPath}`
        : `no persona "${ref}" in the catalog of manager ${this.managerInstanceId} on host ${hostname()}: ${configPath} not found; create it there` };
    }
    // An inline snapshot belongs to its own seat's lifecycle, which removes it at retirement and
    // refuses a restart once it changed, so no other launch may read it. Compared after symlinks
    // resolve, for a config path and a catalog entry alike.
    if (!opts.resolved && this.insideInlineDir(configPath))
      return { error: `${configPath} is an inline persona's snapshot, which belongs to the seat it was written for; spawn a saved persona by name, or pass the persona inline` };

    // Load the persona ONCE, here, ahead of the connector choice. The file's `agent:` pin feeds the
    // harness resolution below; the spawn path's identity/ACL profile block consumes the SAME def (no
    // second load). A manifest launch (`resolved`) materializes its own transient persona and the
    // file is NOT its authority, so its def (and its agent pin) is deliberately not consulted here —
    // the manifest's own `agent:` field drove the launch object already.
    let def: AgentDef | undefined;
    if (opts.resolved) {
      const refusal = manifestPersonaLaunchOptionsRefusal(opts.resolved.personaPath, opts.resolved.launchOptions);
      if (refusal) return { error: refusal };
    } else {
      try {
        if (migrateShippedDefault && !opts.config && ref === "default") migrateDefaultPersonaFile(configPath, { keepExistingOnWriteFailure: true });
        const checked = loadTrustCheckedPersona(configPath, "launch");
        if (checked.refusal) return { error: checked.refusal };
        def = checked.def;
      } catch (e) {
        return { error: personaPermissionProblem(configPath, e) ?? rejectionText(e), ...(e instanceof PersonaSourceError ? { code: "bad-request" as const } : {}) };
      }
      // Shared operator files remain launchable. Owned content follows the catalog's visibility
      // decision before connector loading or any allocation. A hosted run acts for its admission;
      // only a complete authenticated caller can request the current ledger's admin decision.
      if (this.userMode && def.owner !== undefined) {
        const acting = authenticatedCaller === undefined ? undefined
          : this.deps.runHosting()?.admittedCaller(authenticatedCaller) ?? authenticatedCaller;
        const personaCaller = acting === undefined ? spawner ?? "" : principalKey(acting.owner, acting.actor).key;
        const admin = authenticatedCaller !== undefined && await this.deps.epAdminReach(authenticatedCaller).catch((error: unknown) => { throw launchCredentialRefusal(error); });
        if (!this.deps.canReadPersona(def.owner, personaCaller, admin))
          return { error: withheldPersona(ref, def.owner, personaCaller) };
      }
    }
    return { ref, configPath, def, agent: resolveAgentType({ flag: opts.agent, pin: def?.agent, callerDefault: opts.defaultAgent }) };
  }

  /** Whether a persona path resolves into the inline snapshot directory, the directory itself
   *  included. A directory that does not exist holds nothing. */
  insideInlineDir(path: string): boolean {
    const dir = inlinePersonaDir(this.config.workspaceRoot);
    if (!existsSync(dir)) return false;
    const real = realpathSync(path);
    const realDir = realpathSync(dir);
    return real === realDir || real.startsWith(realDir + sep);
  }

  /** The run a spawn acts for (SPEC 14.8). The run this manager drives under `caller` answers from
   *  memory. On a static mesh, a spawn from a run hosted elsewhere names its run, whether the program
   *  placed it here or the class queue delivered it, and its caller must be that run's driver, whose
   *  triple derives from the run id; the run's admission and revocation marker are then read
   *  leader-served, so the helper is bounded as the hosting manager bounds it. Elsewhere the run id
   *  is not read: a user-auth run's issuing host bounds the helper, and an open mesh bounds none.
   *  `undefined` for a spawn that acts for no run. */
  async spawnRun(caller: EpCaller | undefined, runId: string | undefined): Promise<SpawnRun | undefined> {
    const hosted = caller !== undefined ? this.deps.runHosting()?.runAdmission(caller) : undefined;
    if (hosted !== undefined) {
      if (runId !== undefined && runId !== hosted.runId) return { refused: `it names run ${runId}, but its caller drives run ${hosted.runId}` };
      return { admission: hosted, hosted: true };
    }
    if (runId === undefined || this.deps.meshMode() !== "static") return undefined;
    let driver: EpCaller | undefined;
    try {
      driver = caller !== undefined ? runDriverCaller(runId, caller.owner) : undefined;
    } catch (e) {
      return { refused: `runId ${JSON.stringify(runId)} is not a run id (${rejectionText(e)})` };
    }
    if (driver === undefined || driver.actor !== caller!.actor || driver.uid !== caller!.uid)
      return { refused: `it names run ${runId}, but its caller is not that run's driver` };
    if (this.deps.runHosting() === undefined) return { refused: `run ${runId} asked this manager for a helper, but this manager hosts no runs, so it cannot read the run's admission` };
    let view: { admission: RunAdmission; revoked: RunRevocation | undefined };
    try {
      view = await this.deps.runHosting()!.admission(runId);
    } catch (e) {
      return { refused: `run ${runId}'s admission and revocation marker could not be read (${rejectionText(e)}), so it starts no helper (SPEC 14.8)` };
    }
    if (view.revoked !== undefined) return { refused: revokedRunRefusal(runId, view.revoked) };
    return { admission: view.admission, hosted: false };
  }

  /**
   * Resolve what bounds a spawn's grant on a STATIC mesh: the caller's issued evidence, read the way
   * keyed runs read it. A user-auth mesh bounds the mint on its ledger instead, and an open mesh
   * mints no grant, so both return `exempt`. So does a call with no authenticated caller, which is
   * the manager's own composition root (roster boot, a manifest `launch`, which a static mesh mints
   * only into operator instruments). A workflow run's spawn, whether this manager hosts the run or
   * its spawn reached this manager from another host ({@link spawnRun}), is bounded by the run's admission (SPEC 14.8):
   * the ceiling it recorded, at the starter's coordinate, unless the starter was exempt then. That
   * ceiling is the starter's evidence as resolved at admission, or for a local run the channels the
   * operator named. Any other caller with no issued generation, or whose evidence does not resolve,
   * hands on no grant. The evidence's own standing decides the rest.
   */
  async staticSpawnBound(caller: EpCaller | undefined, run: Extract<SpawnRun, { admission: RunAdmission }> | undefined, mediated = false): Promise<StaticSpawnBound> {
    if (this.deps.meshMode() !== "static" || caller === undefined) return { kind: "exempt" };
    // The driver's own credential is not the run's authority, and the starter's evidence may have
    // expired or changed since: the admission recorded both the ceiling and the verdict.
    if (run !== undefined) {
      const admission = run.admission;
      // Read leader-served before each of the run's spawns, so a run revoked mid-step starts no
      // helper, and a marker this manager cannot read refuses the spawn too. The marker of a run
      // hosted elsewhere was read with its admission.
      let refusal: string | undefined;
      if (run.hosted)
        try {
          const revoked = (await this.deps.runHosting()!.admission(admission.runId)).revoked;
          if (revoked !== undefined) refusal = revokedRunRefusal(admission.runId, revoked);
        } catch (e) {
          refusal = `run ${admission.runId}'s revocation marker could not be read (${rejectionText(e)}), so it starts no helper (SPEC 14.8)`;
        }
      if (refusal !== undefined) return { kind: "refused", reason: refusal };
      if (admission.spawnExempt) return { kind: "exempt" };
      // The helper is projected at the admitted coordinate, which needs a lifecycle token. A local
      // admission written before its uid was one records the CLI's own holder id, and bounds nothing.
      try {
        assertLifecycleToken(admission.caller.uid);
      } catch {
        return { kind: "refused", reason: `run ${admission.runId}'s admission records caller uid ${JSON.stringify(admission.caller.uid)}, which is not a lifecycle token, so its helpers cannot be measured and it starts none. Start the run again (SPEC 14.8)` };
      }
      return { kind: "bounded", caller: admission.caller, ceiling: admission.ceiling, run: admission.runId };
    }
    if (!isIssuedCaller(caller))
      return { kind: "none", reason: "its credential carries no issued generation (an unissued mint or a legacy rail)" };
    const ref = { space: this.config.space, owner: caller.owner, actor: caller.actor, uid: caller.uid, generation: caller.generation };
    try {
      const { evidence } = await withIssuerSession({ servers: this.config.servers ?? DEFAULT_SERVER, space: this.config.space, auth: this.auth!, tls: false }, (s) =>
        s.store.resolve(ref, s.sourceIsLive));
      const issued = issuedSpawnerStanding(evidence);
      return mediated || issued === "bounded" ? { kind: "bounded", caller, ceiling: evidence.permissions } : { kind: "exempt", issued };
    } catch (e) {
      return { kind: "none", reason: `its issued evidence does not resolve: ${rejectionText(e)}` };
    }
  }

  /** The refusal for a grant its static spawner does not hold, or `undefined` when it holds all of
   *  it. Each part is named, so the caller can drop exactly what overreached. `armsEvents` is whether
   *  the helper's own event plane will be minted: that row is keyed on a principal allocated later,
   *  so it is measured as the spawner's own, the rule the ledger applies. `door` names the command
   *  being bounded: a persona definition is bounded against its definer as a spawn is. */
  spawnBoundRefusal(bound: StaticSpawnBound, grant: DelegatedGrant, armsEvents: boolean, channelMode: ChannelMode, door: "spawn" | "define-persona" = "spawn"): string | undefined {
    if (bound.kind === "exempt") return undefined;
    if (bound.kind === "refused") return `${door}: ${bound.reason}`;
    let over: GrantOverreach[];
    let eventsOver: boolean;
    try {
      over = bound.kind === "none" ? grantParts(grant) : grantOverreach(this.config.space, bound.caller, bound.ceiling, grant, channelMode.enabled);
      eventsOver = armsEvents && (bound.kind === "none"
        || grantOverreach(this.config.space, bound.caller, bound.ceiling, { allowPublish: [eventChannel({ owner: bound.caller.owner, actor: bound.caller.actor })] }, channelMode.enabled).length > 0);
    } catch (e) {
      return `${door}: ${rejectionText(e)}`;
    }
    if (!over.length && !eventsOver) return undefined;
    const named = [
      // A role is handed on by a spawner whose credential binds that role's task queue: its own
      // role, or a `role:<r>` token in its capabilities.
      ...over.map((o) => o.field === "role" ? `role ${o.value} (a spawner hands on a role it was given as its own or as the \`role:${o.value}\` capability)` : `${o.field} ${o.value}`),
      ...(eventsOver ? ["events (the helper's own event plane; pass events: false to spawn without it)"] : []),
    ].join(", ");
    if (door === "define-persona")
      return bound.kind === "none"
        ? `define-persona: the definer holds no issued evidence (SPEC 13.15), so its persona can grant nothing: ${bound.reason}. This persona asks for ${named}. ` +
            `Define it without these, or start the definer under a manager (\`cotal spawn --detach\`), whose seats carry issued evidence.`
        : `define-persona: this persona grants more than the definer holds: ${named}. A definer hands on only what its own issued credential carries (SPEC 13.15). ` +
            `Drop these from the persona, or have the operator widen the definer's own persona.`;
    if (bound.kind === "bounded" && bound.run !== undefined)
      return `spawn: this spawn hands its helper more than run ${bound.run}'s starter held when the run was admitted: ${named}. ` +
        `A run hands on only what its admission recorded: its starter's issued credential, or for a \`--local\` run the channels named by \`--admit-read\` and \`--admit-publish\` (SPEC 14.8). ` +
        `Drop these from the persona or the spawn, or start the run from a caller that holds them.`;
    return bound.kind === "none"
      ? `spawn: the spawner holds no issued evidence (SPEC 13.15), so it hands on no grant: ${bound.reason}. This spawn asks for ${named}. ` +
          `Spawn a persona that names none of these, or start the spawner under a manager (\`cotal spawn --detach\`), whose seats carry issued evidence.`
      : `spawn: this spawn hands its helper more than the spawner holds: ${named}. A spawner hands on only what its own issued credential carries (SPEC 13.15). ` +
          `Drop these from the persona or the spawn, or have the operator widen the spawner's own persona.`;
  }

  /** Ordinary static control seats can read their holding instance. A run's recorded ceiling is
   *  authoritative, so its helpers receive no additional instance reads. */
  managedStaticInstanceReads(capabilities: readonly string[] | undefined): EpCapability[] {
    if (this.deps.meshMode() !== "static" || !this.managerInstanceId || !capabilities?.some(c => c === "spawn" || c === "run" || c === "admin")) return [];
    return ["describe", "inspect"].map(command => ({
      endpoint: MANAGER_ENDPOINT, command, instanceId: this.managerInstanceId, instanceOnly: true,
    }));
  }

  /** The file permission a new agent takes from its starter, `artifacts` or `artifacts-read`. An agent that starts a
   *  helper reports what it holds, and that report only asks. The starter's own authority decides, as for every
   *  other part of the grant: its issued evidence on a static mesh and the local ledger on a signed-in one, read
   *  here, and on a hosted one the host, which refuses a request the spawner's grant does not cover. A person
   *  reports nothing: their grant is read here on every mesh, and where it cannot be read the new agent gets none.
   *  For an agent, a ledger that cannot be read throws. */
  async defaultCapabilities(reported: readonly string[] | undefined, bound: StaticSpawnBound, spawner: string | undefined, channelMode: ChannelMode, caller?: EpCaller): Promise<string[] | undefined> {
    if (this.deps.meshMode() === "open") return undefined;
    if (reported === undefined) {
      const held = await this.personFileCapability(bound, spawner, channelMode, caller);
      return held === undefined ? undefined : [held];
    }
    if (!mayFetchArtifacts(reported)) return undefined;
    const asked = reported!.includes(ARTIFACTS_CAPABILITY) ? [ARTIFACTS_CAPABILITY, ARTIFACTS_READ_CAPABILITY] : [ARTIFACTS_READ_CAPABILITY];
    const most = (may: (token: string) => boolean) => { const token = asked.find(may); return token === undefined ? undefined : [token]; };
    if (bound.kind === "bounded") return most((token) => grantOverreach(this.config.space, bound.caller, bound.ceiling, { capabilities: [token] }, channelMode.enabled).length === 0);
    if (bound.kind !== "exempt") return undefined;
    if (this.deps.meshMode() === "static") return most(() => bound.issued !== undefined);
    if (this.config.remoteAuthority) return most(() => true);
    const p = spawner === undefined ? null : parsePrincipalKey(spawner);
    const { space } = this.config;
    const held = p ? (await resolveAuthProvider().actorGrant({ dir: userAuthStateDir(this.config.workspaceRoot, space), owner: p.owner, actor: p.actor,
      standing: { space, pluginChannelsEnabled: channelMode.enabled } }))?.scope ?? [] : [];
    return most((token) => ["admin", ARTIFACTS_CAPABILITY, token].some((scope) => held.includes(scope)));
  }

  /** The file permission a workflow's helper takes from the run's starter: what the starter held when the run was
   *  admitted and, where this Manager can read it, still holds. On a hosted space only the host can read an agent's
   *  grant, and it checks both when it enrolls the helper. A person's grant that cannot be read gives none.
   *  `asked` only narrows: the run asks for less after the host refused more. */
  async runFileCapability(admission: RunAdmission, bound: StaticSpawnBound, channelMode: ChannelMode, asked?: readonly string[]): Promise<string | undefined> {
    const held = await this.runStarterFiles(admission, bound, channelMode), limit = asked === undefined ? held : heldFileCapability(asked);
    return limit === ARTIFACTS_CAPABILITY ? held : held && limit;
  }

  private async runStarterFiles({ caller, delegation, ceiling, spawnExempt }: RunAdmission, bound: StaticSpawnBound, channelMode: ChannelMode): Promise<string | undefined> {
    const mode = this.deps.meshMode(), hosted = this.config.remoteAuthority;
    if (mode === "static") {
      if (bound.kind !== "exempt" && bound.kind !== "bounded") return undefined;
      // The operator hands on both. An agent with `admin` is exempt as well, but hands on only what its own rows carry.
      if (spawnExempt && holdsNoPresenceKey(this.config.space, caller, ceiling)) return ARTIFACTS_CAPABILITY;
      return [ARTIFACTS_CAPABILITY, ARTIFACTS_READ_CAPABILITY].find((token) =>
        grantOverreach(this.config.space, caller, ceiling, { capabilities: [token] }, channelMode.enabled).length === 0);
    }
    const admitted = mode === "open" ? undefined : heldFileCapability(delegation?.scope ?? []);
    if (admitted === undefined || (hosted && caller.actor !== CLI_USER_ACTOR)) return admitted;
    const now = await this.currentFileCapability(caller, channelMode);
    return now === ARTIFACTS_CAPABILITY ? admitted : now;
  }

  /** The file permission in the current grant of `starter`, a person on a hosted space and anyone on another
   *  signed-in one. Undefined where it holds none, where the grant cannot be read, and for a managed agent that
   *  bears the name of the person's own row. */
  private async currentFileCapability(starter: { owner: string; actor: string }, channelMode: ChannelMode): Promise<string | undefined> {
    try { return (await this.readFileCapability(starter, channelMode)).held; } catch { return undefined; }
  }

  /** {@link currentFileCapability} with the lifecycle of the grant it read. Throws where the grant cannot be read. */
  private async readFileCapability(starter: { owner: string; actor: string }, channelMode: ChannelMode): Promise<{ held?: string; grant?: string }> {
    const hosted = this.config.remoteAuthority, { space } = this.config;
    if (hosted && starter.owner !== hosted.owner) return {};
    if (hosted) return { held: heldFileCapability((await hostedInteractiveGrant(space, hosted))?.scope ?? []) };
    const grant = await resolveAuthProvider().actorGrant({ dir: userAuthStateDir(this.config.workspaceRoot, space), owner: starter.owner, actor: starter.actor,
      standing: { space, pluginChannelsEnabled: channelMode.enabled } });
    if (!grant || (starter.actor === CLI_USER_ACTOR && grant.kind !== "interactive")) return {};
    return { held: heldFileCapability(grant.scope), ...(grant.lifecycleUid !== undefined ? { grant: grant.lifecycleUid } : {}) };
  }

  /** The capabilities of a team's agent whose file permission came from the person who started the team (`filesFromStarter`):
   *  the smaller of what its launch file says and what that same grant holds now. A list that names the permission itself
   *  carries no such mark and is not read here. `lost` says why the agent starts with less. */
  async teamCapabilities(agent: MeshLaunchAgent, owner: string | undefined, channelMode: ChannelMode): Promise<{ capabilities: string[] | undefined; lost?: string }> {
    const { capabilities, filesFromStarter } = agent, given = heldFileCapability(capabilities ?? []);
    if (filesFromStarter === undefined || given === undefined) return { capabilities };
    const others = capabilities!.filter((c) => c !== given), without = (lost: string) => ({ capabilities: others.length ? others : undefined, lost });
    let now: { held?: string; grant?: string };
    try { now = owner === undefined ? {} : await this.readFileCapability({ owner, actor: CLI_USER_ACTOR }, channelMode); }
    catch (e) { return without(`it starts without the file permission it had from the person who started the team: their grant could not be read (${rejectionText(e)}). A later restart reads it again`); }
    // In a folder that holds a controller stack, as after `cotal team boot`, `cotal up -f` refuses.
    if (now.grant !== filesFromStarter)
      return without(`it starts without the file permission it had from the person who started the team: the grant they started it with has ended or was replaced. ${existsSync(stackJournalPath(this.config.workspaceRoot))
        ? "Start the team again with `cotal down` and `cotal team boot` with its file to hand on what they hold now"
        : "Start the team again with `cotal down` and `cotal up -f` to hand on what they hold now"}`);
    if (now.held === undefined) return without("it starts without the file permission it had from the person who started the team: they hold none now");
    if (now.held === given || now.held === ARTIFACTS_CAPABILITY) return { capabilities };
    return { capabilities: [...new Set([...others, now.held])], lost: "it can open files and not send any: the person who started the team can only open them now" };
  }

  /** What a person who starts an agent holds: the operator of a static mesh everything, anyone else what their
   *  current grant says. Undefined for every other starter, and where the grant cannot be read. */
  private async personFileCapability(bound: StaticSpawnBound, spawner: string | undefined, channelMode: ChannelMode, caller: EpCaller | undefined): Promise<string | undefined> {
    if (this.deps.meshMode() === "static") return bound.kind === "exempt" && bound.issued === "instrument" ? ARTIFACTS_CAPABILITY : undefined;
    const p = spawner === undefined ? null : parsePrincipalKey(spawner);
    if (bound.kind !== "exempt" || p?.actor !== CLI_USER_ACTOR || caller?.actor !== CLI_USER_ACTOR || caller.owner !== p.owner) return undefined;
    return await this.currentFileCapability(p, channelMode);
  }

  /** Spawn a teammate by persona ref (`name` loads `.cotal/agents/<name>.md`; the peer presents
   *  under that file's own `name:`), as if a peer asked via the control plane. Used to pre-spawn the
   *  demo's experts at startup so the manager owns them. */
  async startByName(name: string): Promise<ControlReply> {
    return this.deps.startAgent({ name });
  }

  /** Resolve once `name` shows up on the mesh roster (presence registered), or after `timeoutMs`.
   *  Lets the pre-spawn loop stagger heavy agent cold-starts so they don't all boot at once.
   *  Best-effort, keyed on the manager-owned (auto-numbered, unique) spawn name — NOT identity
   *  resolution: a same-named *unmanaged* peer already present could satisfy this early. That's
   *  acceptable for cold-start staggering; it never routes anything. */
  async waitForPresence(name: string, timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.deps.ep().getRoster().some((p) => p.card.name === name && p.status !== "asleep")) return true;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    return false;
  }

  /** {@link SeatStart.startActive}. */
  startActive(...args: Parameters<SeatStart["startActive"]>): ReturnType<SeatStart["startActive"]> { return this.seatStart.startActive(...args); }

  /** Why a launch cannot run its seat mode or saved session, checked before anything is provisioned:
   *  a `launchOptions["seat-mode"]` the connector does not offer on this runtime is refused, and a
   *  `resume` that names an `ncs1_` handle is refused unless it resolves. A resolved handle is written
   *  back to `opts.resume` as the session id it stands for. The host fields carry its validated
   *  source to the connector. A plain `resume` passes through unchanged. */
  async sessionChoice(connector: ExecutionConnector, runtime: ExecutionRuntime, opts: Pick<StartAgentOpts, "resume" | "resumeClaim" | "served">, launchOptions: Record<string, unknown> | undefined, cwd: string, harness: Pick<LaunchOpts, "resolvedBinaries" | "resolvedPath" | "envAllow" | "resumeSource">, caller: EpCaller | undefined): Promise<string | undefined> {
    const modeRefused = await seatModeRefusal(connector, runtime, launchOptions, harness.resolvedBinaries, harness.resolvedPath);
    if (modeRefused) return modeRefused;
    const id = opts.resume;
    if (!isSessionHandle(opts.resume)) {
      if (!id || !connector.sessions?.captureResume) return undefined;
      if (opts.resumeClaim !== undefined) return "resume: a local session ID does not take a carried transcript";
      const source = await this.harnessSessions.resolveResume(id, { caller, connector, cwd, ...harness });
      if ("refusal" in source) return source.refusal;
      harness.resumeSource = source;
      return undefined;
    }
    if (opts.resumeClaim !== undefined) return "resume: a saved-session handle names a session on this host, so it carries no resumeClaim";
    if (!connector.sessions && !connector.supportsSnapshotFork) return `resume: ${connector.name} lists no saved sessions, so it takes no saved-session handle`;
    const resolved = await this.harnessSessions.resolve(opts.resume, { caller, connector, cwd, requestId: opts.served, ...harness });
    if ("refusal" in resolved) return resolved.refusal;
    opts.resume = resolved.sessionId;
    harness.resumeSource = resolved.source;
    return undefined;
  }
}
