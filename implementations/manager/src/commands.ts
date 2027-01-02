import { createHash } from "node:crypto";
import type { ApplicationPathRead } from "./connector-inventory.js";
import { SERVICE_SESSION_ANCHORS_FIELD, drainAndClose } from "@cotal-ai/core";
import { existsSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { Kvm } from "@nats-io/kv";
import * as prompts from "@clack/prompts";
import {
  dialerFor,
  isReachable,
  epAuthBucket,
  recordsBucket,
  mintCreds,
  newIdentity,
  remoteManagerActors,
  remoteManagerRegistrationProof,
  resolveAuthProvider,
  standaloneConnectOpts,
  DEFAULT_SERVER,
  DEFAULT_SPACE,
  isAuthRejection,
  registry,
  parseCommandArgs,
  token,
  writePrivateRecord,
  type Command,
  type FlagSpec,
  type ParsedArgs,
  type RemoteManagerMaintenanceRequest,
  type CommandExample,
  rejectionText,
} from "@cotal-ai/core";
import {
  accountInventory, assertManagerName, authDir, canonicalLocalProcessPath, canonicalRoot, claimServicePid, consumeManagerShutdownIntent, findCotalRoot, getSpaceAuth, hasUserAuthState, isWorkspaceTargetError, listenForLocalStop, loadManagerInstanceIdentity, loadSpaceAccountAuth, parsePositiveIntegerFlag, parseSeatCapFlag, publishManagerSpareCapability, readManagerName, readManagerSeatCap, reclaimDeadPreUpgradeRecord, recordManagerName, recordManagerSeatCap, removePidPair, resolveMeshTarget, userAuthStateDir, workspaceSecretStore, writePidPair,
  c, MANAGER_DELIVERY_AWARE_MARKER, MANAGER_PIDFILE, stderrLines, UNTRUSTED_CERTIFICATE, untilInputEnds,
  brokerAddressForDisplay, brokerUrlCredentialRefusal, brokerUrlHasUserinfo, CommandFailure, exitCode, inputDisabledByFlag, isCommandFailure, jsonFlag, plainFlag, presentationOf, renderReport, resolveNativeServiceTarget, writeResult, type Report,
  refreshRegistrationPolicy, publishServiceIdleExit, publishServiceStartup, serviceStartupPath, publishServiceStopReceipt, publishServedContract, protectedCredentialReference, readLocalRecordSource, type NativeServiceStopRequest,
  ConfirmationRequired, findMesh, folderSpace, folderSpaceHeld, getCurrent, targetErrorCode, targetErrorSpace, workspaceErrorParts, type MeshEntry, type MeshTargetError, type SeatCap,
  deprecatedDaemonEntry, DEPRECATED_MANAGER_ENTRY, loadRoster, migrateProjectTrust,
  managerMaxAgentsFlag, parseManagerMaxAgentsFlag, inspectManagerMaxAgents, recordManagerMaxAgents,
  readManagerMaxSessions, recordManagerMaxSessions, startedMaxSessions,
  brokerRevocationForDaemonEndpoint, DAEMON_ENDPOINT_BOOTSTRAPS, keepRunningVersion,
} from "@cotal-ai/workspace";
import { Manager, type ManagerStopOptions } from "./manager.js";
import { parentGenerationHandler, type ManagerPerson } from "./parent-generation.js";
import { preservationOf } from "./preservation.js";
import { managerSetCommand } from "./manager-set-command.js";
import { answerConnectorQuestion } from "./hosted-connector-observation.js";
import { acceptManagerServiceStop, armManagerServiceObserver, bindManagerServiceIdentity, managerServiceChild, managerServiceStopRequested, type ManagerServiceChild } from "./service-child.js";
import { MANAGER_ENDPOINT } from "./manager-service-contract.js";
import { makeManagerEndpointHolderEvictor } from "./endpoint-evict.js";
import { makeManagerHolderLivenessProbe } from "./holder-liveness.js";
import { GateReconcileRefused, reconcileEndpointGate } from "./reconcile-gate.js";
import { endpointDeregisterAction } from "./operator-deregister.js";
import { loadLaunchSpec } from "./launch.js";
import { startOwnAgents, teamStart, type OwnStart } from "./own-starts.js";
import { type RuntimeMode } from "./runtime/index.js";
import { custodyRoot } from "./runtime/custodial-pty.js";
import { runStopHeld, validateSeatsFlags } from "./seats-stop-held.js";
import { drainSeats } from "@cotal-ai/seat";
import { readLocalManagerStatuses, seatsOutsideCustodyLines } from "@cotal-ai/workspace/control";
import { currentRegistrationProof, prepareRemoteManager, materialCredential, remoteStandingBundleRenewal, remoteManagedAgentEnrollmentMaterial, remoteManagedAgentEnrollmentRequest, remoteManagedAgentPrepareRetirementRequest, remoteManagedAgentRetirementPrepared, remoteManagerAdminAuthorizationRequest, remoteManagerAdminAuthorized, remoteManagerParticipationAuthorizationRequest, remoteManagerParticipationAuthorized, remoteManagerAuthorityRequest, remoteManagerGoalIndexEntries, remoteManagerGoalIndexScanRequest, remoteManagerMaintenanceRequest, remoteManagerMaintenanceResult, remotePresenceKeeperAuthority, remoteRetainedAgentValidationRequest, retainedAgentAuthority, remoteRunHosting } from "./remote-authority.js";
import { remoteManagerSkillsAuthorizationRequest, remoteManagerSkillsAuthorized } from "./remote-authority.js";
import { registerRemoteManagerAuthority } from "./remote-register.js";
import { managerClusterArtifacts } from "./manager-service-contract.js";
import { ManagerSessionSigner } from "./session-signer.js";
import { stampConsole } from "./stamp-console.js";
import { hostedManagerGrantReader, managerCapabilityActivationConfirmed } from "./current-grant.js";

type Values = Record<string, string | undefined>;

/** Read the resume commit token from its protected handoff file once, check it against the
 *  digest named on argv, then unlink it. Errors name the field only; the value is never echoed. */
function readResumeCommitFile(path: string, sha256: string): string {
  if (!path.startsWith("/") || path.length > 4096 || /[\u0000-\u001f\u007f]/u.test(path) || !/^[0-9a-f]{64}$/.test(sha256)) throw new CommandFailure("refused", "USAGE_INVALID", "--resume-commit-file needs an absolute protected path and --resume-commit-sha256 its full digest");
  protectedCredentialReference(path);
  const bytes = readLocalRecordSource(path, 128, true);
  if (bytes === undefined) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the --resume-commit-file handoff is absent; it was not regenerated");
  const value = bytes.toString("utf8");
  if (!/^[a-f0-9]{64}$/.test(value) || createHash("sha256").update(value).digest("hex") !== sha256) throw new CommandFailure("refused", "CONFLICT", "the --resume-commit-file handoff does not match --resume-commit-sha256; its contents were not echoed");
  rmSync(path);
  return value;
}

/** The resume commit token from one input form only. `supervise` keeps the deprecated argv
 *  token for older callers; the native child accepts only the file form. */
function resumeCommitToken(v: Values, allowArgv: boolean): string | undefined {
  const file = v["resume-commit-file"] !== undefined || v["resume-commit-sha256"] !== undefined;
  if (file && v["resume-commit-token"] !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "use either --resume-commit-token or --resume-commit-file with --resume-commit-sha256, not both");
  if (!allowArgv && v["resume-commit-token"] !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "the native manager child takes the resume commit token only as a protected file");
  if (!file) return v["resume-commit-token"];
  if (v["resume-commit-file"] === undefined || v["resume-commit-sha256"] === undefined) throw new CommandFailure("refused", "USAGE_INVALID", "--resume-commit-file and --resume-commit-sha256 are required together");
  return readResumeCommitFile(v["resume-commit-file"], v["resume-commit-sha256"]);
}

/** Mark this process as a build that leaves delivery to its own daemon, and return the removal. Only
 *  the marker of this same process is removed: a successor may have written its own meanwhile. */
function markDeliveryAware(ctx: { root: string; space: string }): () => void {
  const path = canonicalLocalProcessPath(MANAGER_DELIVERY_AWARE_MARKER, ctx);
  const mine = String(process.pid);
  // A symlink at the marker is refused.
  writePrivateRecord(path, mine);
  return () => {
    try { if (readFileSync(path, "utf8").trim() === mine) rmSync(path, { force: true }); }
    catch { /* already gone, or unreadable: leaving a record we cannot prove is ours is the safe error */ }
  };
}

/** Take the starting slot of a managed child, with the marker beside it. A start can wait minutes for
 *  the delivery daemon, and `cotal up` starts that daemon only beside a marked manager. */
export function claimStartingManager(ctx: { root: string; space: string }): () => void {
  const release = claimServicePid(ctx, MANAGER_PIDFILE);
  let unmark: () => void;
  try { unmark = markDeliveryAware(ctx); }
  catch (error) { release(); throw error; }
  return () => { unmark(); release(); };
}

/**
 * RECORD THIS PROCESS as the running manager, and un-record it on a clean exit.
 *
 * The daemon writes its OWN pid because it is the only participant that knows it. Until now the
 * record was written by whoever SPAWNED a manager (`cotal up`'s detached re-exec), so every other
 * route to a running manager — a container entrypoint, cron, an operator typing `cotal supervise` —
 * left `.cotal/manager.pid` untouched. On a box where a supervisor is respawned by anything but the
 * CLI, the file then holds the pid of a manager that died some time ago while the live one runs
 * unlisted, and every reader of that file is answering about a process that no longer exists.
 *
 * The returned release is pid-CHECKED. A manager that exits must not delete a record that already
 * belongs to its successor (a fast restart writes the new pid before the old process finishes
 * unwinding), so the record is removed only while it still names this process — the same rule the
 * rest of the pidfile contract keeps: never delete a record you cannot prove is yours.
 *
 * A folder with no `.cotal/` is not a workspace and gets no record: creating one here would plant a
 * stray workspace root wherever a manager happened to be started.
 */
export function recordManagerPid(root: string, space: string): () => void {
  const dir = join(root, ".cotal");
  if (!existsSync(dir)) {
    console.error(c.dim(`• no ${dir} here, so this manager is not recorded in a pidfile (nothing local will find it by pid)`));
    return () => {};
  }
  // The names are `{space}` TEMPLATES, so they go through the local-process expansion rather than
  // `join`: a `join(dir, MANAGER_PIDFILE)` would now write a file literally called
  // `manager.{space}.pid` that no reader resolves. The CANONICAL path, and the pre-upgrade record is
  // reclaimed first so an upgraded root does not end up holding both names.
  const ctx = { root, space };
  reclaimDeadPreUpgradeRecord(MANAGER_PIDFILE, ctx);
  reclaimDeadPreUpgradeRecord(MANAGER_DELIVERY_AWARE_MARKER, ctx);
  const pidPath = canonicalLocalProcessPath(MANAGER_PIDFILE, ctx);
  const mine = String(process.pid);
  // #969/#1238: publish the pair by rename so a later teardown never sees a torn pairing.
  // Both records are created 0o600 under fresh names and renamed into place (writePidPair).
  writePidPair(pidPath, process.pid);
  // Written together and removed together: the marker proves the LIVE pid is a non-hosting build,
  // and it is only meaningful while it names that same pid.
  const unmark = markDeliveryAware(ctx);
  return () => {
    unmark();
    try { removePidPair(pidPath, mine); }
    catch { /* already gone, or unreadable: leaving a record we cannot prove is ours is the safe error */ }
  };
}

/** The space to operate on: explicit `--space`, else this folder's `.cotal/auth` space, else the
 *  default — so a manually-run manager matches the folder's mesh instead of assuming the default. */
function spaceFor(v: Values, root = findCotalRoot()): string {
  if (v.space !== undefined) return v.space;
  const dir = authDir(root);
  const { spaces, corrupt } = accountInventory(dir);
  if (corrupt.length)
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the account records under ${dir} cannot all be read`, {
      target: { root }, remedy: "restore the unreadable account records from backup, or name a space with `--space <name>`",
    });
  if (spaces.length > 1)
    throw new CommandFailure("refused", "TARGET_AMBIGUOUS", `the broker in ${root} holds multiple space accounts`, {
      target: { root, spaces }, remedy: "name one of this folder's spaces with `--space <name>`",
    });
  return spaces[0] ?? DEFAULT_SPACE;
}

/** The space and root a `supervise` runs for. `--space` or `COTAL_SPACE` names the space, and the
 *  manager then runs in this folder's root. Otherwise the space is the one every other command
 *  targets here, this folder's registered space or else the `cotal use` selection, and the manager
 *  runs in the root that space is registered at, so its identity and name are the same whichever
 *  folder it is started from. A space a folder only holds on disk, such as a stopped one or one a
 *  `cotal up` in a parent folder left, does not take the run from the selection. With nothing
 *  selected that held space takes the run, so a prepared or stopped one is refused as not started.
 *  With none, {@link superviseTarget} supervises the space this folder hosts, and refuses a folder
 *  that hosts none. */
function superviseSelection(v: Values): { values: Values; root: string } {
  const root = findCotalRoot();
  if (v.space !== undefined || process.env.COTAL_SPACE !== undefined) return { values: v, root };
  const space = folderSpace(process.cwd()) ?? getCurrent() ?? folderSpaceHeld(process.cwd())?.space;
  if (space === undefined) return { values: v, root };
  return { values: { ...v, space }, root: findMesh(space)?.root ?? root };
}

/**
 * Resolve the public supervisor's target without ever recasting a registered participant as the
 * hosting root. A local user-auth marker is the host proof; only when it is absent can a matching
 * registry record contribute the remote broker address. An explicit `--server` may repeat that
 * address, but never override it silently — a supervisor that accepted a mismatched dial would
 * describe one mesh while attempting to control another.
 *
 * This intentionally stops BEFORE manager construction for registered remote user meshes. The
 * current Manager is a host signer: it mints endpoint-service and provisioning credentials from
 * `getSpaceAuth`. A participant's registry material has only a user bearer/sentinel, not that
 * signer. Do not turn this into a partial startup that later fails on a broker permission error;
 * the public command owns the honest, actionable refusal below.
 */
export function superviseTarget(v: Values, root = findCotalRoot()): { space: string; server: string; remoteUser: boolean; tlsRequired: boolean; eventsRequired: boolean; policy?: MeshEntry["policy"]; agentBearerExchangeUrl?: string } {
  // COTAL_SPACE / COTAL_SERVER stand in for the flags when the manager runs as a service: a
  // service unit's ExecStart stays bare (command lines are a publication surface on a multi-user
  // host) and the mesh facts arrive through a 0600 EnvironmentFile instead. An explicit flag
  // still wins over the environment, so nothing changes for an operator typing the command.
  const ve: Values = { ...v, space: v.space ?? process.env.COTAL_SPACE, server: v.server ?? process.env.COTAL_SERVER };
  const localSpace = spaceFor(ve, root);
  if (hasUserAuthState(root, localSpace)) {
    // Preserve the historical host path's missing/stale-registry diagnostics in Manager.start():
    // a local marker proves this machine HOSTS the state, but not that its registry is healthy.
    // When the record resolves, however, it is the broker authority and an explicit mismatch is
    // rejected here before a process can describe one mesh while dialing another.
    try {
      const target = resolveMeshTarget(root, { space: localSpace });
      if (ve.server !== undefined && ve.server !== target.server)
        throw new Error(`--server ${ve.server} does not match hosting space "${localSpace}" at ${target.server} - supervise refuses to split its local auth state from its broker`);
      return { space: localSpace, server: target.server, remoteUser: false, tlsRequired: target.tlsRequired, eventsRequired: target.policy?.events === "required", ...(target.policy ? { policy: target.policy } : {}) };
    } catch (error) {
      // A space this folder prepared whose stack here is stopped, or not started, is refused as such.
      if (!isWorkspaceTargetError(error) || error.code === "not-started") throw error;
      return { space: localSpace, server: ve.server ?? DEFAULT_SERVER, remoteUser: false, tlsRequired: false, eventsRequired: false };
    }
  }

  try {
    const target = resolveMeshTarget(root, { space: localSpace });
    if (target.mode === "user" && target.userAuth?.remote === true) {
      if (ve.server !== undefined && ve.server !== target.server)
        throw new Error(`--server ${ve.server} does not match registered space "${target.space}" at ${target.server} - supervise refuses to use a different broker than the meshes entry`);
      return {
        space: target.space, server: target.server, remoteUser: true, tlsRequired: target.tlsRequired,
        eventsRequired: target.policy?.events === "required",
        ...(target.policy ? { policy: target.policy } : {}),
        agentBearerExchangeUrl: target.userAuth.endpoints?.url,
      };
    }
    // The marker is absent, but this is a local/static/open record or a malformed user entry. Let
    // the normal manager validation retain its mode-specific diagnostics rather than rewording a
    // state this helper has not proved is the registered-participant case.
    if (ve.server !== undefined && ve.server !== target.server)
      throw new Error(`--server ${ve.server} does not match registered space "${target.space}" at ${target.server} - supervise refuses to use a different broker than the meshes entry`);
    return { space: target.space, server: target.server, remoteUser: false, tlsRequired: target.tlsRequired, eventsRequired: target.policy?.events === "required", ...(target.policy ? { policy: target.policy } : {}) };
  } catch (error) {
    // `resolveMeshTarget(...,{space})` distinguishes every known registry fault. Only an absent
    // record gets the host-or-join wording; a corrupt/ambiguous record remains its own loud error.
    if (isWorkspaceTargetError(error) && error.code === "unknown-space") {
      // A hosting root that predates a registry entry (or whose entry was pruned) still holds this
      // space's account record on disk, beside any other space it hosts: `.cotal/auth` is the host
      // proof `resolveMeshTarget` cannot see without a record. The broker address then comes from
      // the flag/env, exactly what a service unit's EnvironmentFile supplies.
      if (loadSpaceAccountAuth(authDir(root), localSpace))
        return { space: localSpace, server: ve.server ?? DEFAULT_SERVER, remoteUser: false, tlsRequired: false, eventsRequired: false };
      // Nothing named or selected a space and this folder hosts none, so the default name is no one's
      // space and the refusal does not name it. It words that state as `cotal manager start` does, and
      // leads with the commands that start a hosted space's manager from any folder: `supervise
      // --space` runs in this folder, which holds no signer for a space another folder hosts.
      if (ve.space === undefined)
        throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no space is selected, and this folder is not a space's project, so no manager started", {
          target: { root },
          remedy: "for a space a folder on this machine hosts, run `cotal manager start --space <name>` or select it with `cotal use <name>`; for a space no folder here hosts, run `cotal supervise --space <name>`; to host one here, run `cotal up`",
        });
      throw new Error(`neither hosting '${localSpace}' (no \`cotal up\` root here) nor registered to it (no meshes entry) — \`cotal up\` to host, or \`cotal meshes add\` to join`);
    }
    throw error;
  }
}

function superviseExecution(v: Values): "runtime" | "none" {
  if (v.execution !== undefined && v.execution !== "runtime" && v.execution !== "none")
    throw new CommandFailure("refused", "USAGE_INVALID", '--execution must be "runtime" or "none"');
  if (v.execution === "none" && ["runtime", "spawn", "roster", "launch", "resume-attempt", "resume-commit-token", "resume-commit-file", "resume-commit-sha256"].some((key) => v[key] !== undefined))
    throw new CommandFailure("refused", "USAGE_INVALID", "execution: none forbids runtime and startup workload flags");
  return v.execution ?? "runtime";
}

/** Where a manager that the broker trusts starts: the folder that hosts `space`, when the registry
 *  names one other than `root`, else the folder whose `cotal up` started the broker. */
function hostFolderStep(space: string, root: string, broker: string): string {
  const host = findMesh(space);
  return host !== undefined && host.root !== root
    ? `start the manager from ${host.root}, the folder that hosts space "${space}": \`cd ${host.root} && cotal manager start\`${host.mode === "user" ? `. A manager on another machine joins a user-auth space as a signed-in participant (\`cotal meshes add\`, then \`cotal login\`) once its host grants the supervise scope` : ""}`
    : `start the manager from the folder whose \`cotal up\` started the broker at ${broker}`;
}

/** The broker's refusal of the credential a starting manager presented, as a classified refusal:
 *  which credential, which broker, and where a manager that broker trusts starts. A local manager
 *  signs with the space signer of the root it runs in, so a root whose signer the broker does
 *  not trust, or that has none, is told to start it from the folder that hosts the space. */
async function refusedManagerCredential(error: Error, space: string, root: string, server: string, remote: boolean): Promise<CommandFailure> {
  const broker = brokerAddressForDisplay(server) ?? "the broker";
  const target = { space, root, broker };
  const native = { code: error.name, detail: error.message };
  if (remote)
    return new CommandFailure("refused", "PERMISSION_DENIED", `the broker at ${broker} refused the manager-service credential the host issued for space "${space}", so no manager started`, { target, native, remedy: "sign in again with `cotal login`, then start the manager again; the space host must still grant your sign-in the supervise scope" });
  const credential = await getSpaceAuth(workspaceSecretStore(root), space)
    ? `the manager credential this folder's signer for space "${space}" minted (${root})`
    : `a manager with no credential, because this folder holds no signer for space "${space}" (${root})`;
  return new CommandFailure("refused", "PERMISSION_DENIED", `the broker at ${broker} refused ${credential}, so no manager started`, { target, native, remedy: hostFolderStep(space, root, broker) });
}

/** A target this folder cannot start a manager for, as the refusal its code and next step name,
 *  before anything is written or dialed. A space whose own stack here is stopped names how to start
 *  it, and a broker named with `--server` also gets the folder whose `cotal up` started it. */
function managerTargetRefusal(error: MeshTargetError, v: Values, root: string): CommandFailure {
  const server = v.server ?? process.env.COTAL_SERVER;
  const space = targetErrorSpace(error.details) ?? spaceFor(v, root);
  const { message, remedy } = workspaceErrorParts({ kind: "target", error });
  const elsewhere = server === undefined ? undefined : hostFolderStep(space, root, brokerAddressForDisplay(server) ?? "the broker");
  const next = [remedy, elsewhere].filter((step) => step !== undefined).join(", or ");
  return new CommandFailure("refused", targetErrorCode(error.code), `${message}, so no manager started`, { target: { space, root }, ...(next ? { remedy: next } : {}) });
}

/** A static or user-auth space that another folder hosts, named before this folder writes a manager
 *  identity: this folder holds no signer for it, so a manager started here would have no credential. */
function foreignHostRefusal(space: string, root: string, server: string): CommandFailure | undefined {
  const host = findMesh(space);
  if (host === undefined || host.mode === "open" || host.userAuth?.remote === true || canonicalRoot(host.root) === canonicalRoot(root)) return undefined;
  if (host.mode === "user" ? hasUserAuthState(root, space) : loadSpaceAccountAuth(authDir(root), space)) return undefined;
  return new CommandFailure("refused", "PERMISSION_DENIED", `this folder holds no signer for ${host.mode === "user" ? "user-auth " : ""}space "${space}" (${root}), so no manager started`, { target: { space, root }, remedy: hostFolderStep(space, root, brokerAddressForDisplay(server) ?? "the broker") });
}

/** The next step for a native manager child whose startup did not confirm, in the words the
 *  service controller uses for a native start it could not confirm. */
const UNCONFIRMED_START = "inspect the original full instance and its launch request before another start";

/** The next step when a startup failure ends in a certificate this host does not trust, as the
 *  `--tls-cert` row of docs/cli.mdx gives it. */
const TRUST_CA = "trust the certificate's CA, or a self-signed certificate itself, by setting `NODE_EXTRA_CA_CERTS` to that PEM file for the command that starts the manager, then start it again";

/** A native manager child's startup that did not confirm, wrapping `cause`, with one next step: the
 *  cause's own when it names one, {@link TRUST_CA} when its chain ends in a certificate this host
 *  does not trust, else {@link UNCONFIRMED_START}. */
function unconfirmedStart(cause: unknown, message = "the native manager child did not confirm startup"): CommandFailure {
  let last = cause;
  while (last instanceof Error && last.cause !== undefined) last = last.cause;
  const code = (last as NodeJS.ErrnoException | null | undefined)?.code;
  const remedy = typeof code === "string" && UNTRUSTED_CERTIFICATE.has(code) ? TRUST_CA : UNCONFIRMED_START;
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", message, { cause, ...(isCommandFailure(cause) && cause.remedy ? {} : { remedy }) });
}

/** Run a manager daemon in this process (the long-lived supervisor), then block.
 *  `pty` ships with the manager; every other runtime needs a registered provider. The published
 *  CLI lazy-loads installed providers, while library roots import their integrations explicitly.
 *
 *  The operator CLIENTS of this daemon — detached launch (`cotal spawn --detach`), `stop`, `ps`,
 *  `attach` — live in `@cotal-ai/cli`: they are thin control-plane
 *  request/reply commands, not daemon code. This package registers only the daemon runner. */
// `--runtime` forces the manager runtime; honored only on the `supervise` path (default
// pty). `cmux` gives each teammate its own cmux tab — `cotal supervise --runtime cmux` is
// the cmux-tab manager.
/** Leave the idle-exit receipt once the idle stop completed. A failed write is reported, never turned
 *  into a failed stop: the stop itself completed. */
function recordIdleExit(service: ManagerServiceChild): void {
  try { publishServiceIdleExit(service.context, service.idleExitSeconds!); }
  catch (e) { console.error(c.yellow(`! the idle-exit receipt was not written, so status shows this exit with no recorded stop: ${rejectionText(e)}`)); }
}

/** The machine daemon's parent-channel question: is this Manager's serve connection up? */
function answerConnectionQuestion(frame: { kind?: unknown; attemptId?: unknown }, mgr: { serveBound(): boolean }, send: (frame: object) => void): boolean {
  if (frame.kind !== "machine-connection" || typeof frame.attemptId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(frame.attemptId)) return false;
  send({ kind: "machine-connection-result", attemptId: frame.attemptId, ok: true, bound: mgr.serveBound() });
  return true;
}

type ShutdownOrigin = NodeJS.Signals | "idle" | "hosted" | undefined;

function shutdownDecision(mgr: Manager, context: { root: string; space: string }, service: ManagerServiceChild | undefined, signal: ShutdownOrigin, hostedRequested?: boolean):
  { withAgents: boolean; request?: NativeServiceStopRequest; unasked?: ManagerStopOptions["unasked"] } | undefined {
  if (signal === "idle") {
    console.error(`• manager: no agents for ${service?.idleExitSeconds} s; stopping (space ${context.space})`);
    return { withAgents: false, unasked: "idle" };
  }
  if (signal === "hosted") return { withAgents: false, unasked: hostedRequested === true ? undefined : "signal" };
  if (service) {
    if ((signal === "SIGTERM" || signal === "SIGHUP") && !managerServiceStopRequested(service)) {
      console.error(`• manager: received ${signal} with no stop request; stopping with the default agent policy (space ${context.space})`);
      return { withAgents: false, unasked: "signal" };
    }
    try {
      const request = acceptManagerServiceStop(mgr, service);
      return { withAgents: request.withAgents, request };
    } catch {
      console.error(c.yellow("! the managed manager stop handoff was not accepted; inspect its original request and phase records"));
      return undefined;
    }
  }
  const decision = consumeManagerShutdownIntent(context);
  if (decision.warning) console.error(c.yellow(`! ${decision.warning}`));
  return { withAgents: decision.withAgents, unasked: signal !== undefined && signal !== "SIGINT" && !decision.requested ? "signal" : undefined };
}

/** Answer only on the owning daemon's private parent channel. */
function serveParentGeneration(mgr: Manager, control: MachineManagerControl, stop: (requested: boolean | undefined) => void): void {
  control.terminals?.((request, socket) => mgr.openDirectTerminal(request, socket));
  const generation = parentGenerationHandler(mgr, control.send, control.runsFor);
  control.receive((raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const frame = raw as { kind?: unknown; attemptId?: unknown; op?: unknown; requested?: unknown };
    if (frame.kind === "manager-unit-stop") {
      stop(typeof frame.requested === "boolean" ? frame.requested : undefined);
      return;
    }
    if (frame.kind === "machine-agents" && typeof frame.attemptId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(frame.attemptId)) {
      try { control.send({ kind: "machine-agents-result", attemptId: frame.attemptId, ok: true, agents: mgr.hostedAgents(), ...mgr.hostedEndings() }); }
      catch { control.send({ kind: "machine-agents-result", attemptId: frame.attemptId, ok: false }); }
      return;
    }
    if (frame.kind === "machine-agent-stop" && typeof frame.attemptId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(frame.attemptId)) {
      const answer = { kind: "machine-agent-stop-result", attemptId: frame.attemptId };
      void mgr.stopHostedAgent((raw as { target?: unknown }).target, control.ownsLocalStop).then(
        stopped => control.send({ ...answer, ok: true, stopped }), () => control.send({ ...answer, ok: false }));
      return;
    }
    if (answerConnectionQuestion(frame, mgr, control.send) || answerConnectorQuestion(frame, mgr, control.send)) return;
    void generation(frame);
  });
}

export interface MachineManagerControl {
  readonly ownsLocalStop?: (owner: string, instanceId: string) => boolean;
  /** The person this Manager was registered for, while their account is signed in on this computer. */
  readonly runsFor?: () => ManagerPerson | undefined;
  readonly readAgentApps?: import("./manager.js").ManagerOptions["readAgentApps"];
  readonly manageAgentApp?: import("./manager.js").ManagerOptions["manageAgentApp"];
  readonly send: (frame: object) => void;
  readonly receive: (handler: (frame: unknown) => void) => void;
  /** Hands on each request of this account for an agent's terminal, with the connection that will carry it. */
  readonly terminals?: (open: (...args: Parameters<Manager["openDirectTerminal"]>) => void) => void;
  /** Why this stop is the last one: the computer leaves the space, or it leaves without telling the space. */
  readonly withdrawal?: () => "space" | "local" | undefined;
  readonly beforeIdentityCreate?: () => void;
  /** The space ended this Manager's instance with the person's access. Runs while the identity file still names it. */
  readonly identityEnded?: () => Promise<void>;
  /** The identity file names the new instance. */
  readonly identityReplaced?: () => Promise<void>;
  /** Whether a new instance asks after this refusal, because the person chose to register this computer again. */
  readonly identityAsksAnew?: (error: unknown) => boolean;
}

/** The machine daemon's private composition path can supply its same-user PATH reader. */
export function runMachineManager(args: ParsedArgs, readApplicationPath: () => Promise<ApplicationPathRead>, control: MachineManagerControl): Promise<void> {
  return runManager(args, "auto", undefined, readApplicationPath, control);
}

function recordManagerStartSettings(context: { root: string; space: string }, flags: Values, name: string | undefined, seatCap: SeatCap | undefined): void {
  if (flags.name !== undefined && name !== undefined) {
    try { if (readManagerName(context) !== name) recordManagerName(context, name); }
    catch (e) { console.error(c.yellow(`! the manager name was not recorded, so the next start does not keep it: ${(e as Error).message}`)); }
  }
  if (flags["seat-cap"] !== undefined && seatCap !== undefined) {
    try { if (readManagerSeatCap(context) !== seatCap) recordManagerSeatCap(context, seatCap); }
    catch (e) { console.error(c.yellow(`! the manager seat cap was not recorded, so the next start does not keep it: ${(e as Error).message}`)); }
  }
}

/** The session ceiling this start named, and the one this root's Manager serves for it. */
function managerStartSessions(context: { root: string; space: string }, raw: string | undefined): { maxSessions?: number; savedMaxSessions?: number } {
  const maxSessions = parsePositiveIntegerFlag("--max-sessions", raw);
  try { return { maxSessions, savedMaxSessions: startedMaxSessions(context, maxSessions) }; }
  catch (e) {
    console.error(c.yellow(`! the saved session limit does not apply: ${rejectionText(e)}`));
    return { maxSessions };
  }
}

/** Keep the ceiling this start named, for a later start that names none. */
function recordStartSessions(context: { root: string; space: string }, start: number | undefined): void {
  if (start === undefined) return;
  try { if (readManagerMaxSessions(context)?.start !== start) recordManagerMaxSessions(context, { maxSessions: start, start }); }
  catch (e) { console.error(c.yellow(`! the session limit was not recorded, so a start that names none does not keep it: ${rejectionText(e)}`)); }
}

function managerStartLimit(context: { root: string; space: string }, raw: string | undefined) {
  const record = inspectManagerMaxAgents(context);
  const requested = parseManagerMaxAgentsFlag(raw);
  const maxAgentsWarning = requested === undefined ? record.warning : undefined;
  if (maxAgentsWarning) console.error(c.yellow(`! ${maxAgentsWarning}`));
  return { requested, record, maxAgents: requested ?? record.recorded, maxAgentsWarning };
}

function saveManagerStartLimit(mgr: Manager, context: { root: string; space: string }, limit: ReturnType<typeof managerStartLimit>): void {
  if (limit.requested === undefined || limit.requested === limit.record.recorded) return;
  try { recordManagerMaxAgents(context, limit.requested); }
  catch (error) {
    const warning = `The Manager could not save the slot limit at ${limit.record.path}: ${rejectionText(error)}. Start with \`cotal up --max-agents <n>\` to retry the write.`;
    mgr.reportMaxAgentsWriteWarning(warning);
    console.error(c.yellow(`! ${warning}`));
  }
}

async function runManager(args: ParsedArgs, defaultRuntime: RuntimeMode, service?: ManagerServiceChild, readApplicationPath?: () => Promise<ApplicationPathRead>, control?: MachineManagerControl): Promise<void> {
  stampConsole();
  const { values: v, root: managerRoot } = service ? { values: args.values as Values, root: service.root } : superviseSelection(args.values as Values);
  const execution = superviseExecution(v);
  let runtime: RuntimeMode | undefined = execution === "none" ? undefined : defaultRuntime;
  if (defaultRuntime === "auto" && v.runtime) {
    runtime = v.runtime as RuntimeMode;
  }
  let target: ReturnType<typeof superviseTarget>;
  try {
    target = superviseTarget(v, managerRoot);
    if (execution === "none" && target.remoteUser)
      throw new Error("execution: none on supervise requires a genuine hosting user-auth root, not a participant registration");
  } catch (e) {
    if (service) throw unconfirmedStart(e);
    if (isWorkspaceTargetError(e)) throw managerTargetRefusal(e, v, managerRoot);
    if (isCommandFailure(e)) throw e;
    console.error(c.red(`✗ ${rejectionText(e)}`));
    process.exit(1);
  }
  const { space, server } = target;
  const foreign = service || target.remoteUser ? undefined : foreignHostRefusal(space, managerRoot, server);
  if (foreign) throw foreign;
  if (execution !== "none") migrateProjectTrust();
  const managerContext = { root: managerRoot, space };
  // The machine daemon's child has no native service receipt, but must take the same local
  // custody before it can register over a live instance. Retain it through serving and teardown.
  const releaseStartingCustody = service || (control && target.remoteUser)
    ? claimStartingManager(managerContext) : undefined;
  let remoteAuthority: NonNullable<ConstructorParameters<typeof Manager>[0]["remoteAuthority"]> | undefined;
  if (target.remoteUser) {
    try {
      const root = managerRoot;
      const provider = resolveAuthProvider();
      // Every provider call shares this one context: a call that resolved the root again could land on
      // a different `.cotal/` than the one the identity below is loaded from.
      const providerCall = { store: workspaceSecretStore(root), dir: userAuthStateDir(root, space) };
      // For the requests up to activation only. Renewals and everything the running Manager asks use providerCall.
      const startCall = { ...providerCall, starting: true };
      if (!provider.managerServiceAuthority)
        throw new Error(`the registered auth provider "${provider.name}" does not implement the typed manager-service authority protocol`);
      if (!provider.maintainRemoteManager)
        throw new Error(`the registered auth provider "${provider.name}" does not implement host-owned manager registration maintenance`);
      if (!provider.validateRemoteRetainedAgent)
        throw new Error(`the registered auth provider "${provider.name}" does not implement the typed remote retained-agent validation protocol`);
      if (!provider.scanRemoteManagerGoalIndex)
        throw new Error(`the registered auth provider "${provider.name}" does not implement the host-owned manager goal-index scan protocol`);
      if (!provider.authorizeRemoteManagerAdmin)
        throw new Error(`the registered auth provider "${provider.name}" does not implement the host-owned manager admin authorization protocol`);
      if (!provider.requestRemoteRunAdmission || !provider.requestRemoteRunAttempt)
        throw new Error(`the registered auth provider "${provider.name}" does not implement both closed hosted-run admission and issuance calls`);
      const agentBearerExchangeUrl = target.agentBearerExchangeUrl;
      if (typeof agentBearerExchangeUrl !== "string" || !agentBearerExchangeUrl)
        throw new Error(`registered space "${space}" has no pinned public exchange URL for retained managed agents`);
      // The account whose sign-in proved this request, also when another one replaces it meanwhile.
      let account: string[] | undefined, accountServer: string[] | undefined;
      const started = await prepareRemoteManager({ root, space, beforeCreate: control?.beforeIdentityCreate,
        prepare: (identity) => {
          console.error(`manager startup: requesting remote authority for ${identity.instanceId}`);
          return provider.managerServiceAuthority!({ ...startCall, request: remoteManagerAuthorityRequest(identity, "cli", "prepare"), signedInAs: (keys, server) => { account = keys; accountServer = server; } });
        },
        ended: async () => {
          console.error("This space doesn't take this computer's earlier registration. The computer registers as a new Manager.");
          await control?.identityEnded?.();
        },
        replaced: control?.identityReplaced, asksAnew: control?.identityAsksAnew,
      });
      const { state } = started;
      let { material } = started;
      const actors = remoteManagerActors(state.instanceId);
      if (material.owner.length === 0 || material.instanceId !== state.instanceId || material.lifecycleUid !== state.lifecycleUid ||
          JSON.stringify(material.actors) !== JSON.stringify(actors))
        throw new Error("the host returned manager-service material for different lifecycle coordinates");
      const maintain = async (operation: RemoteManagerMaintenanceRequest["operation"], targetInstanceId: string, principals?: string[]) => {
        const maintenanceRequest = remoteManagerMaintenanceRequest(state, "cli", operation, targetInstanceId, principals);
        const response = await provider.maintainRemoteManager!({ ...startCall, request: maintenanceRequest });
        return remoteManagerMaintenanceResult(response, maintenanceRequest, material.owner);
      };
      // The session signing key exists before registration, so the first status a verifier can
      // read at this epoch already names its anchor.
      const sessionSigner = new ManagerSessionSigner(state.identities.sessionLedger.id);
      const firstAnchors = sessionSigner.anchors();
      const registered = await registerRemoteManagerAuthority({
        space,
        server,
        workspaceRoot: root,
        owner: material.owner,
        instanceId: state.instanceId,
        serveActor: actors.serve,
        status: { [SERVICE_SESSION_ANCHORS_FIELD]: firstAnchors },
        prepareCreds: materialCredential(material, "executor", state.identities.executor),
        refreshPrepareCreds: async () => {
          const refreshed = await provider.managerServiceAuthority!({
            ...startCall, request: remoteManagerAuthorityRequest(state, "cli", "prepare"),
          });
          if (refreshed.owner !== material.owner || refreshed.instanceId !== state.instanceId ||
              refreshed.lifecycleUid !== state.lifecycleUid || JSON.stringify(refreshed.actors) !== JSON.stringify(actors))
            throw new Error("the host returned manager-service material for different lifecycle coordinates");
          const creds = materialCredential(refreshed, "executor", state.identities.executor);
          material = refreshed;
          return creds;
        },
        tlsRequired: target.tlsRequired, onBrokerUnavailable: control && (async () => { control.send({ kind: "manager-start-failure", code: "space-unavailable" }); }),
        evict: async (principals) => (await maintain("evict-family-principal", state.instanceId, [...principals])).evictions!.map((e) => e.verifiedGone),
        reconcileForeignRegistration: async (instanceId) => { await maintain("reconcile-registration", instanceId); },
      });
      sessionSigner.notePublished(firstAnchors);
      const artifacts = managerClusterArtifacts();
      // Registration already published every command-schema artifact through the scoped executor.
      // Activation carries only the canonical cluster document and its closure manifest: these are
      // the bounded values the host validates to reconstruct the serve grant. Re-sending the full
      // schema closure here exceeded the typed protocol's 64-artifact cap as the command set grew.
      const contractArtifacts = [artifacts.document, artifacts.manifest];
      const registrationProof = remoteManagerRegistrationProof(material.owner, state, contractArtifacts);
      console.error(`manager startup: activating registered instance ${state.instanceId}`);
      const offeredCapabilityAuthorization = material.managerCapabilityAuthorizationVersion === 1 && provider.authorizeRemoteManagerCapability !== undefined;
      const activateRequest = remoteManagerAuthorityRequest(state, "cli", "activate", {
        registrationProof, contractArtifacts, ...(offeredCapabilityAuthorization ? { managerCapabilityAuthorizationVersion: 1 } : {}),
      });
      const activate = await provider.managerServiceAuthority({
        ...startCall,
        request: activateRequest,
      });
      const retainedRegistrationProof = currentRegistrationProof(activate);
      const supervisorCreds = materialCredential(material, "supervisor", state.identities.supervisor);
      // The closed all-duty family renewal over the same registration, proof and store. Without it
      // the manager renews its executor alone and the serve, goal-writer and session-ledger
      // connections die at their expiry.
      const standing = remoteStandingBundleRenewal({
        state, owner: material.owner, registrationProof: retainedRegistrationProof, supervisorCreds,
        call: (renewalRequest) => provider.managerServiceAuthority!({ ...providerCall, request: renewalRequest }),
      });
      const keeperAuthority = remotePresenceKeeperAuthority({
        state, owner: material.owner,
        call: (keeperRequest) => provider.managerServiceAuthority!({ ...providerCall, request: keeperRequest }),
        maintain: (maintenanceRequest) => provider.maintainRemoteManager!({ ...providerCall, request: maintenanceRequest }),
      });
      remoteAuthority = {
        ...standing,
        ...keeperAuthority,
        owner: material.owner,
        account, accountServer,
        actors,
        signInActor: activateRequest.actor,
        instanceId: state.instanceId,
        lifecycleUid: state.lifecycleUid,
        identities: state.identities,
        supervisorCreds,
        ...(managerCapabilityActivationConfirmed(activateRequest, activate, material.owner)
          ? { readCurrentGrant: hostedManagerGrantReader({ state, actor: activateRequest.actor, owner: material.owner,
            accountPublicKey: standing.accountPublicKey, registrationProof: retainedRegistrationProof,
            request: (request, signal, budgetMs) => provider.authorizeRemoteManagerCapability!({ ...providerCall, request, signal, budgetMs }),
          }) } : {}),
        executorCreds: materialCredential(material, "executor", state.identities.executor),
        renewExecutor: async () => {
          const renewed = await provider.managerServiceAuthority!({
            ...providerCall,
            request: remoteManagerAuthorityRequest(state, "cli", "renew", { registrationProof: retainedRegistrationProof }),
          });
          return materialCredential(renewed, "executor", state.identities.executor);
        },
        serveCreds: materialCredential(activate, "serve", state.identities.serve),
        goalWriterCreds: materialCredential(activate, "goalWriter", state.identities.goalWriter),
        sessionLedgerCreds: materialCredential(activate, "sessionLedger", state.identities.sessionLedger),
        sessionSigner,
        runHosting: remoteRunHosting({
          state, owner: material.owner, registrationProof: retainedRegistrationProof,
          accountPublicKey: standing.accountPublicKey, processEpoch: registered.processEpoch,
          requestRunAdmission: (request) => provider.requestRemoteRunAdmission!({ ...providerCall, request }),
          requestRunSubmission: async (request) => {
            if (!provider.requestRemoteRunSubmission) throw new Error("auth provider does not implement keyed submission protocol");
            return provider.requestRemoteRunSubmission({ ...providerCall, request });
          },
          requestRunAttempt: (request) => provider.requestRemoteRunAttempt!({ ...providerCall, request }),
          requestRunCancel: async (request) => {
            if (!provider.requestRemoteRunCancel) throw new Error("auth provider does not implement the observed run-cancel protocol");
            return provider.requestRemoteRunCancel({ ...providerCall, request });
          },
          requestRunRevoke: async (request) => {
            if (provider.requestRemoteRunRevoke === undefined) throw new Error(`the registered auth provider "${provider.name}" does not implement closed hosted-run revoke`);
            return provider.requestRemoteRunRevoke({ ...providerCall, request });
          },
          call: (request) => provider.managerServiceAuthority!({ ...providerCall, request }),
        }),
        serveGrant: registered.serveGrant,
        agentBearerExchangeUrl,
        mintSessionServing: async (session) => {
          const sessionMaterial = await provider.managerServiceAuthority!({
            ...providerCall,
            request: remoteManagerAuthorityRequest(state, "cli", "session", {
              registrationProof: remoteManagerRegistrationProof(material.owner, state),
              session: {
                id: session.identity.id,
                endpoint: session.endpoint,
                sessionId: session.sessionId,
                epoch: session.epoch,
                exp: session.exp,
              },
            }),
          });
          return materialCredential(sessionMaterial, "sessionServing", session.identity);
        },
        mintRetirementRequester: async ({ identity, target: retirementTarget, opId, serveEpoch }) => {
          const retirementMaterial = await provider.managerServiceAuthority!({
            ...providerCall,
            request: remoteManagerAuthorityRequest(state, "cli", "retire", {
              registrationProof: remoteManagerRegistrationProof(material.owner, state),
              retirement: {
                id: identity.id,
                target: retirementTarget,
                opId,
                serveEpoch,
              },
            }),
          });
          if (retirementMaterial.retirement?.opId !== opId ||
              JSON.stringify(retirementMaterial.retirement?.target) !== JSON.stringify(retirementTarget) ||
              retirementMaterial.retirement?.serveEpoch !== serveEpoch)
            throw new Error("manager-service retirement material does not echo the requested target, operation, and serve epoch");
          return materialCredential(retirementMaterial, "retirementRequester", identity);
        },
        mintTransferReader: async (identity) => {
          const readerMaterial = await provider.managerServiceAuthority!({
            ...providerCall,
            request: remoteManagerAuthorityRequest(state, "cli", "transferReader", {
              registrationProof: retainedRegistrationProof,
              transferReader: { id: identity.id },
            }),
          });
          return materialCredential(readerMaterial, "transferReader", identity);
        },
        // #1972: the host-owned halves of the managed agent lifecycle. Both ride the one verified
        // manager-authority transport, and both are present only when the registered provider
        // implements them — a provider without the hosted storage composition leaves the hook absent,
        // and the manager then refuses a detached user-mode spawn rather than authoring a local grant
        // the host knows nothing about.
        ...(provider.enrollRemoteManagedAgent
          ? {
              enrollManagedAgent: async ({ target, spawn, requestId }) => {
                const request = remoteManagedAgentEnrollmentRequest(
                  state,
                  "cli",
                  retainedRegistrationProof,
                  registered.processEpoch,
                  target,
                  spawn,
                  requestId,
                );
                const result = await provider.enrollRemoteManagedAgent!({ ...providerCall, request });
                return remoteManagedAgentEnrollmentMaterial(result, request);
              },
            }
          : {}),
        ...(provider.exchangeAgentToken ? { exchangeAgentToken: (args) => provider.exchangeAgentToken!({ ...args, space: target.space }) } : {}),
        prepareAgentRetirement: async ({ target: retirementTarget, opId }) => {
          if (!provider.prepareRemoteManagedAgentRetirement)
            throw new Error(`the registered auth provider "${provider.name}" does not implement host-owned managed agent retirement preparation, so remote participant supervision cannot terminally retire a hosted managed agent`);
          const request = remoteManagedAgentPrepareRetirementRequest(
            state,
            "cli",
            retainedRegistrationProof,
            registered.processEpoch,
            retirementTarget,
            opId,
          );
          const result = await provider.prepareRemoteManagedAgentRetirement({ ...providerCall, request });
          remoteManagedAgentRetirementPrepared(result, request);
        },
        validateRetainedAgent: async ({ owner: targetOwner, actor, lifecycleUid, actorToken, sentinelCreds, includeRootExpiresAt }) => {
          const request = remoteRetainedAgentValidationRequest(
            state,
            "cli",
            retainedRegistrationProof,
            registered.processEpoch,
            { owner: targetOwner, actor, lifecycleUid },
            actorToken,
            sentinelCreds,
            includeRootExpiresAt,
          );
          const result = await provider.validateRemoteRetainedAgent!({ ...providerCall, request });
          return retainedAgentAuthority(result, request);
        },
        scanGoalIndex: async () => {
          const request = remoteManagerGoalIndexScanRequest(
            state,
            "cli",
            retainedRegistrationProof,
            registered.processEpoch,
          );
          const result = await provider.scanRemoteManagerGoalIndex!({ ...providerCall, request });
          return remoteManagerGoalIndexEntries(result, request, material.owner);
        },
        authorizeParticipation: async (caller) => {
          if (!provider.authorizeRemoteManagerParticipation)
            throw new Error(`the registered auth provider "${provider.name}" does not implement native workflow participation authorization`);
          const request = remoteManagerParticipationAuthorizationRequest(
            state,
            "cli",
            retainedRegistrationProof,
            registered.processEpoch,
            caller,
          );
          const result = await provider.authorizeRemoteManagerParticipation({ ...providerCall, request });
          return remoteManagerParticipationAuthorized(result, request, material.owner);
        },
        authorizeAdmin: async (caller) => {
          const request = remoteManagerAdminAuthorizationRequest(
            state,
            "cli",
            retainedRegistrationProof,
            registered.processEpoch,
            caller,
          );
          const result = await provider.authorizeRemoteManagerAdmin!({ ...providerCall, request });
          return remoteManagerAdminAuthorized(result, request, material.owner);
        },
        ...(provider.authorizeRemoteManagerSkills ? { authorizeSkills: async (subject: string) => {
          const request = remoteManagerSkillsAuthorizationRequest(state, retainedRegistrationProof, registered.processEpoch, subject);
          const result = await provider.authorizeRemoteManagerSkills!({ ...providerCall, request });
          return remoteManagerSkillsAuthorized(result, request, material.owner);
        } } : {}),
      };
    } catch (e) {
      if (service) throw unconfirmedStart(e, "the native manager child did not confirm hosted authority preparation; it was not retried");
      console.error(c.red(
        `✗ remote supervision for space "${space}" was refused: ${rejectionText(e)}. ` +
        `Foreground \`cotal spawn\` remains available; detached/managed agents require a live host-approved manager-service authority.`,
      ));
      process.exit(1);
    }
  }
  // Parse the roster + launch spec before touching the network — a malformed file should fail fast,
  // before the manager comes up or any agent is spawned.
  const roster = service ? service.roster ?? [] : v.roster ? loadRoster(v.roster) : [];
  const launchSpec = service ? service.launchSpec : v.launch ? loadLaunchSpec(v.launch) : undefined;
  if (v["resume-attempt"] && (v.roster || v.launch || v.spawn)) {
    console.error(c.red("✗ --resume-attempt cannot be combined with --roster, --launch, or --spawn; retained agents resume only through the attempt-bound admin control op"));
    process.exit(1);
  }
  if ((v["resume-commit-token"] || v["resume-commit-file"] || v["resume-commit-sha256"]) && !v["resume-attempt"]) {
    console.error(c.red("✗ a resume commit token requires --resume-attempt"));
    process.exit(1);
  }
  let resumeDurableCommitToken: string | undefined;
  try { resumeDurableCommitToken = resumeCommitToken(v, !service); }
  catch (e) {
    if (service) throw e;
    console.error(c.red(`✗ ${rejectionText(e)}`));
    process.exit(1);
  }
  // The registration policy is read AFTER every local refusal above and before the first dial: a
  // pre-policy manual entry learns it from its pinned exchange, and a refusal there must never
  // pre-empt the `--server` mismatch or the missing-login sentence the operator can act on.
  let eventsRequired = target.eventsRequired;
  let eventPayloadsWithheld = target.policy?.eventPayloads === "withheld";
  try {
    const policy = await refreshRegistrationPolicy(target);
    eventsRequired = policy?.events === "required";
    eventPayloadsWithheld = policy?.eventPayloads === "withheld";
  } catch (e) {
    if (service) throw unconfirmedStart(e);
    console.error(c.red(`✗ ${rejectionText(e)}`));
    process.exit(1);
  }
  if (!(await isReachable(server))) {
    console.error(c.red(`Can't reach NATS at ${server}. Run: \`cotal up\``));
    process.exit(1);
  }
  const consolePort = v["console-port"] ? Number(v["console-port"]) : undefined;
  // The broker ws listener port (loopback) `cotal up` allocated — the console's mesh
  // session client builds its wsUrl from it. Absent ⇒ no console session client (POST /session 503s).
  const wsPort = v["ws-port"] ? Number(v["ws-port"]) : undefined;
  // Where the console face binds. Absent → loopback, so a bare `cotal supervise` keeps a
  // machine-local console. `cotal up` passes the address it bound the broker to when the operator
  // asked for an exposed console; the terminal itself rides the mesh either way.
  const attachHost = v["console-host"];
  let sessions: ReturnType<typeof managerStartSessions>;
  try {
    sessions = managerStartSessions({ root: managerRoot, space }, v["max-sessions"]);
  } catch (e) {
    if (service) throw unconfirmedStart(e);
    console.error(c.red(`✗ ${rejectionText(e)}`));
    process.exit(1);
  }
  // The per-owner seat ceiling, resolved like the name below: the flag wins, else what this root
  // recorded at an earlier start, else the shipped default. Reading the record is what makes a
  // bare restart, a repair, or a `spawn -f` that relaunches the manager keep a cap the operator
  // set, instead of silently reopening the host to one owner.
  let seatCap: SeatCap | undefined;
  try {
    seatCap = parseSeatCapFlag("--seat-cap", v["seat-cap"]) ?? readManagerSeatCap({ root: managerRoot, space });
  } catch (e) {
    if (service) throw unconfirmedStart(e);
    const next = isCommandFailure(e) && e.remedy ? `\n  Next: ${e.remedy}` : "";
    console.error(c.red(`✗ ${rejectionText(e)}`) + next);
    process.exit(1);
  }
  // A name given here is recorded for this root's manager once it is up, so a restart keeps it.
  // Without one, the name an earlier start recorded applies.
  let name: string | undefined;
  try {
    name = v.name !== undefined ? assertManagerName(v.name) : readManagerName({ root: managerRoot, space });
  } catch (e) {
    if (service) throw unconfirmedStart(e);
    console.error(c.red(`✗ ${(e as Error).message}`));
    process.exit(1);
  }
  // Construction resolves the runtime (createRuntime) — which fails loud on an unusable env, e.g. the
  // pty runtime under Bun. Render that as one actionable line, not a raw stack (this also lands in
  // `.cotal/manager.log` for a detached `cotal up` daemon).
  let mgr: Manager;
  const managerLimit = managerStartLimit({ root: managerRoot, space }, v["max-agents"]);
  let maxAgentsReady = false;
  const waitingStarts = new Map<string, string | undefined>();
  try {
    // The published-binary supervisor resolves connectors from the operator manifest (seeded +
    // `ext add`ed), NOT from static imports — `bin/cotal.ts` no longer registers any. A direct
    // library `Manager` keeps the registry-only default (opt-in preserved).
    mgr = new Manager({
      space,
      servers: server,
      eventsRequired,
      eventPayloadsWithheld,
      runtime,
      execution,
      consolePort,
      wsPort,
      attachHost,
      ...sessions,
      ...(seatCap !== undefined ? { seatCap } : {}),
      maxAgents: managerLimit.maxAgents, maxAgentsWarning: managerLimit.maxAgentsWarning, maxAgentsReady: () => maxAgentsReady,
      waitingStarts,
      ...(name !== undefined ? { name } : {}),
      ...(service?.idleExitSeconds !== undefined ? { idleExit: { afterMs: service.idleExitSeconds * 1000, onStop: () => shutdown("idle") } } : {}),
      installedExtensions: true,
      ...(readApplicationPath ? { readApplicationPath } : {}),
      ...(control?.readAgentApps ? { readAgentApps: control.readAgentApps } : {}),
      ...(control?.manageAgentApp ? { manageAgentApp: control.manageAgentApp } : {}),
      ...(control ? { machineSetupCommand: v["machine-setup-command"] } : {}),
      ...(typeof v["expected-connector-generation"] === "string" ? { expectedConnectorGeneration: v["expected-connector-generation"] } : {}),
      resumeAttemptId: v["resume-attempt"],
      resumeDurableCommitToken,
      remoteAuthority,
      // Only the daemon's own unit launch sets this: a Manager in a unit of its own, whose stop ends that unit.
      ...(control && args.values["hosted-custody"] === true ? { hostedCustody: true } : {}),
      // The root resolved above holds the manager's identity, records and signer. For a registered
      // or selected space that is its registered root, whichever folder the run started from.
      workspaceRoot: managerRoot,
      ...(service ? { onServiceIdentity: bindManagerServiceIdentity(service) } : {}),
    });
  } catch (e) {
    if (service) throw unconfirmedStart(e);
    console.error(c.red(`✗ ${rejectionText(e)}`));
    process.exit(1);
  }
  // Until the settled record exists, a release only drops a managed child's exact starting slot.
  // A failed start or a stop that wins the start leaves no settled legacy record behind.
  let releaseSettledRecord: (() => void) | undefined;
  const releasePidRecord = () => { releaseSettledRecord?.(); releaseStartingCustody?.(); };
  // Signals and cooperative requests share the sparing default. Only the process-bound
  // `cotal down --with-agents` intent authorizes an agent reap; a managed child accepts its
  // request-bound native stop handoff, or a plain SIGTERM when none is published.
  let shuttingDown = false;
  // A start that failed under a pending stop leaves the exit to its own error once that stop settles.
  let startFailed = false;
  let stopped: Promise<void> | undefined;
  let disposeObserver: (() => void) | undefined;
  const shutdown = (signal?: ShutdownOrigin, hostedRequested?: boolean) => {
    if (shuttingDown) return;
    const decision = shutdownDecision(mgr, managerContext, service, signal, hostedRequested);
    if (!decision) return;
    const { withAgents, request, unasked } = decision;
    shuttingDown = true;
    preservationOf(mgr)?.stopReleasedAdoptionRetry();
    disposeObserver?.();
    let withdrawal: "space" | "local" | undefined;
    try { withdrawal = control?.withdrawal?.(); }
    catch { withdrawal = "local"; } // An unreadable withdrawal cannot authorize remote retirement.
    stopped = mgr.stop({ withAgents, local: withdrawal === "local", withdrawn: withdrawal === "space", unasked })
    .then(() => {
      publishManagerSpareCapability(managerContext, false);
      releasePidRecord();
      if (service && request) publishServiceStopReceipt(service.context, request, "completed");
      if (service && signal === "idle") recordIdleExit(service);
      if (!startFailed) process.exit(0);
    })
    .catch((e) => {
      // The record is NOT released here: the stop did not complete, so a seat may still be running
      // under this instance's lease. A record removed under a failed stop is the orphan defect the
      // pidfile contract exists to prevent. The process still exits: stop() has closed what it could,
      // and the shuttingDown latch would otherwise leave it deaf to every later signal (#2290).
      if (service) {
        if (request) {
          try { publishServiceStopReceipt(service.context, request, "failed"); }
          catch { /* Missing terminal evidence stays unknown to the original controller. */ }
        }
        console.error(c.red("✗ the native managed manager stop did not confirm completion; its phase evidence was retained"));
      } else console.error(c.red(`✗ ${rejectionText(e)}`));
      if (!startFailed) process.exit(1);
    });
  };
  if (control) serveParentGeneration(mgr, control, (requested) => shutdown("hosted", requested));
  const disposeLocalStop = process.platform === "win32"
    ? listenForLocalStop(canonicalLocalProcessPath(MANAGER_PIDFILE, managerContext), () => {
      console.error(`• manager: received local stop request, exiting (space ${space})`);
      shutdown();
    })
    : undefined;
  // Listen before start: start() acquires the liveness lease early, and a signal that took Node's
  // default action there would strand the row for its whole TTL. stop() waits for start to settle.
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.platform !== "win32") process.on("SIGHUP", shutdown);
  try { await mgr.start(); }
  catch (error) {
    disposeLocalStop?.();
    // The CLI exits as soon as this throws. A stop requested during start runs only after start
    // settles, so wait for it to release the lease first; the start error still decides the exit.
    startFailed = true;
    await stopped;
    throw !service && isAuthRejection(error) ? await refusedManagerCredential(error as Error, space, managerRoot, server, target.remoteUser) : error;
  } finally {
    // Closure delegation is for machine-hosted startup, not the Manager's serving lifetime.
    if (args.values["machine-parent"] === true && process.env.COTAL_UPDATE_CLOSURE_TRANSACTION === "1") {
      delete process.env.COTAL_UPDATE_CLOSURE_OWNER;
      delete process.env.COTAL_UPDATE_CLOSURE_NONCE;
      delete process.env.COTAL_UPDATE_CLOSURE_START;
      delete process.env.COTAL_UPDATE_CLOSURE_TRANSACTION;
    }
  }
  // A stop that arrived during start owns the exit; this process never announces itself ready.
  if (shuttingDown) return;
  saveManagerStartLimit(mgr, managerContext, managerLimit);
  recordStartSessions(managerContext, sessions.maxSessions);
  maxAgentsReady = true;
  // The control capability precedes the settled record. A managed child already owns the
  // starting PID slot; this records the same process now that its endpoint is ready.
  releaseSettledRecord = recordManagerPid(managerRoot, space);
  void keepRunningVersion((line) => console.error(`• manager: ${line}`));
  publishManagerSpareCapability(managerContext, mgr.spareSeats);
  if (remoteAuthority) control?.send({ kind: "manager-ready", instanceId: remoteAuthority.instanceId });
  recordManagerStartSettings(managerContext, v, name, seatCap);
  if (!service) console.log(
    c.green("✓ manager up") +
      c.dim(` (space ${space} · ${name !== undefined ? `${name} · ` : ""}${mgr.runtimeKind})`) +
      `\n  console: ${mgr.consoleUrl}` +
      c.dim("\n  spawn: `cotal spawn --detach <persona>`   ·   stop: `cotal stop --name <n>`   (Ctrl-C to shut down)"),
  );
  if (service) {
    // The served-contract binding precedes the serving receipt, so a serving child always has it.
    const served = managerClusterArtifacts();
    publishServedContract(service.context, { endpoint: MANAGER_ENDPOINT, clusterDigest: served.closureDigest, document: served.document });
    publishServiceStartup(serviceStartupPath(service.context), { phase: "manager-serving", ...service.context });
    disposeObserver = armManagerServiceObserver(mgr, service);
  }
  // Every agent the Manager starts by itself goes through the same spawn path as a detached spawn. A failed entry is
  // logged but non-fatal, so healthy agents stay up and the operator can fix it without the supervisor crash-looping.
  await startOwnAgents([
    ...roster.map((entry): OwnStart => ({
      ref: entry.name, owner: "owner" in entry ? entry.owner : undefined, stagger: false, start: (identity) => mgr.startAgent(identity === undefined ? entry : { ...entry, identity }),
      started: (name) => c.green(`✓ started ${c.bold(name)}`) + c.dim(` (${entry.agent})`), refused: (error) => `${entry.name}: ${error}`,
    })),
    // Pre-spawn teammates the manager owns (e.g. the demo's david/sven), so they're despawnable.
    ...(v.spawn ? v.spawn.split(",").map((s) => s.trim()).filter(Boolean) : []).map((ref): OwnStart => ({
      ref, stagger: true, start: (identity) => identity === undefined ? mgr.startByName(ref) : mgr.startAgent({ name: ref, identity }),
      started: (name) => c.green(`✓ spawned ${name}`), refused: (error) => `couldn't spawn ${ref}: ${error ?? "unknown error"}`,
    })),
    // Declarative manifest boot (`cotal up -f` / `spawn -f`): materialize each resolved agent's
    // transient persona, then spawn it with its resolved ACLs/identity. Its declared name is never numbered.
    ...(launchSpec?.agents ?? []).map((agent) => teamStart(managerRoot, launchSpec!, agent, (opts, hooks) => mgr.startAgent(opts, undefined, hooks))),
  ], (name) => mgr.waitForPresence(name), undefined, waitingStarts);
  await new Promise<void>(() => {});
}

function validateMaintenanceArguments(args: ParsedArgs, mode: "reconcile" | "seats"): void {
  presentationOf(args.values);
  if (args.positionals.length) throw new CommandFailure("refused", "USAGE_INVALID", `manager ${mode} takes named options, not additional positional targets`);
  if (mode === "seats") validateSeatsFlags(args);
  for (const key of mode === "reconcile" ? ["endpoint", "instance"] : []) {
    const value = args.values[key];
    if (value !== undefined && (typeof value !== "string" || !value || value.length > 200 || token(value) !== value)) throw new CommandFailure("refused", "USAGE_INVALID", `--${key} needs one full native token; prefixes and normalized replacements are not used`);
  }
}

async function confirmMaintenance(args: ParsedArgs, target: unknown, review: Report, question: string): Promise<boolean> {
  if (args.values.yes === true) return true;
  const presentation = presentationOf(args.values);
  if (presentation === "json" || !process.stdin.isTTY || !process.stdout.isTTY || inputDisabledByFlag() || process.env.COTAL_NO_PROMPT === "1") throw new ConfirmationRequired("manager maintenance requires --yes outside an interactive terminal", { target, remedy: "inspect the same operation with --dry-run before confirming its scope, then run it with --yes" });
  console.log(renderReport(review, presentation, process.stdout));
  const answer = await untilInputEnds((signal) => prompts.confirm({ message: question, initialValue: false, signal }));
  if (!prompts.isCancel(answer) && answer) return true;
  writeResult(presentation, { command: "manager", target, result: { kind: "manager-maintenance-cancelled", changed: false }, noOp: true }, (): Report => ({ sections: [{ title: "Manager maintenance cancelled", blocks: [{ kind: "lines", lines: ["The maintenance action was not submitted. No repair or seat drain was performed."] }] }] }));
  return false;
}

/**
 * `cotal manager reconcile` — the guarded exit from an issuance gate left FROZEN by a crashed
 * re-registration whose freeze-holder is dead (#391).
 *
 * WHY THIS IS A CLI COMMAND AND NOT AN ADMIN VERB ON THE MANAGER ENDPOINT: the wedged state IS
 * "the manager cannot complete registration", so anything the manager endpoint serves is
 * unreachable in exactly the state it would exist to repair. This runs operator-locally against
 * the auth KV and the delivery daemon, needing nothing from the wedged endpoint.
 *
 * Read-only until the guard passes: it observes and probes before it constructs the barrier.
 */
async function runReconcileGate(args: ParsedArgs): Promise<void> {
  validateMaintenanceArguments(args, "reconcile");
  const v = args.values as Values;
  const presentation = presentationOf(args.values), root = findCotalRoot(), space = spaceFor(v, root);
  const selected = resolveNativeServiceTarget(root, space, v.server);
  const endpoint = v.endpoint ?? MANAGER_ENDPOINT;
  const instanceId = v.instance ?? loadManagerInstanceIdentity(root, space)?.instanceId;
  if (!instanceId || instanceId.length > 200 || token(instanceId) !== instanceId) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no full persisted manager instance resolves this repair target", { target: { root, space, endpoint }, remedy: "choose --instance with the full native service instance ID from this root" });
  const target = { root: selected.root, space: selected.space, endpoint, instanceId };
  const review: Report = { space: selected.space, sections: [{ title: "Review issuance-gate repair", blocks: [{ kind: "fields", rows: [["Space", space], ["Signing root", root], ["Endpoint", endpoint], ["Full instance", instanceId], ["Broker", brokerAddressForDisplay(selected.server) ?? "private broker address"], ["Frozen registration", "not checked"], ["Holder liveness", "not checked"], ["Effects", "revoke and verify-evict the dead registration family, then reopen its pinned gate"]] }, { kind: "lines", lines: ["The native guard must prove the freeze-holder gone. Unknown liveness refuses. This command does not start a manager or discard the gate. A failed repair may retain partial progress in its native cursor."] }] }] };
  if (args.values["dry-run"]) {
    writeResult(presentation, { command: "manager", target, result: { kind: "manager-gate-repair-preview", dryRun: true, submitted: false, guardEvidence: "not-checked", credentialIssued: false } }, () => review);
    return;
  }
  if (!await confirmMaintenance(args, target, review, "Attempt the displayed gate repair under its native liveness guard?")) return;
  let auth: Awaited<ReturnType<typeof getSpaceAuth>>;
  try { auth = await getSpaceAuth(workspaceSecretStore(root), space); }
  catch (error) { if (isCommandFailure(error)) throw error; throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "this root's space signing material could not be read; no gate repair was submitted", { target }); }
  if (!auth) throw new CommandFailure("refused", "PERMISSION_DENIED", "gate repair requires this root's native space signing material; no participant or broader caller was substituted", { target });
  let nc: Awaited<ReturnType<ReturnType<typeof dialerFor>>>;
  try {
    const identity = newIdentity();
    const creds = await mintCreds(auth, identity, "endpoint-serve-executor", { endpointServeExecutor: { endpoint, instanceId } });
    nc = await dialerFor(selected.server)({ servers: selected.server, ...standaloneConnectOpts({ creds, tls: selected.tlsRequired }), maxReconnectAttempts: 0 });
  } catch {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the scoped repair connection could not be established; no gate repair was submitted and no alternate broker was tried", { target });
  }
  try {
    const kv = await new Kvm(nc).open(epAuthBucket(space));
    const recordsKv = await new Kvm(nc).open(recordsBucket(space));
    const native = await reconcileEndpointGate({
      kv, space, endpoint, instanceId, recordsKv,
      probeHolder: makeManagerHolderLivenessProbe({ space, servers: selected.server, tlsRequired: selected.tlsRequired, auth, log: () => {} }),
      evictHolders: makeManagerEndpointHolderEvictor({ space, servers: selected.server, tlsRequired: selected.tlsRequired, auth, log: () => {} }),
      // A delivery-daemon endpoint's registrations revoke at the broker (SPEC 13.1); its repair runs the same
      // step, and refuses with the step's reason when it cannot. Every other endpoint repairs as before.
      ...(Object.hasOwn(DAEMON_ENDPOINT_BOOTSTRAPS, endpoint)
        ? await brokerRevocationForDaemonEndpoint({ space, servers: selected.server, tls: selected.tlsRequired, auth, log: (line) => console.error(line) }, workspaceSecretStore(root), endpoint)
        : {}),
      log: () => {},
    });
    const result = { kind: "manager-gate-repair", opId: native.opId, freezeToken: native.freezeToken, holderPrincipal: native.holderPrincipal, liveness: native.liveness.state, before: native.before, after: native.after, familyRows: native.familyRows, revokedCredentialIds: native.revoked, holdersVerifiedBeforeAttempt: native.holdersVerifiedBeforeAttempt, holdersVerifiedThisAttempt: native.holdersVerifiedThisAttempt, holdersRemaining: native.holdersRemaining, reopenedAtGeneration: native.reopenedAtGeneration, repairCursorCleanup: native.repairCursorCleanup, managerStarted: false };
    writeResult(presentation, { command: "manager", target, result, ...(native.repairCursorCleanup === "retained" ? { completeness: "partial" as const, partial: { message: "The native gate reopened, but its freeze-bound repair cursor was retained. No cursor cleanup success was inferred." } } : {}) }, (row): Report => ({ sections: [{ title: "Issuance gate reopened", blocks: [{ kind: "fields", rows: [["Space", space], ["Endpoint", endpoint], ["Full instance", instanceId], ["Native operation", row.opId], ["Holder", row.holderPrincipal], ["Liveness", row.liveness], ["Gate generation", String(row.reopenedAtGeneration)], ["Process epoch", String(row.after.processEpoch)], ["Registration revision", String(row.after.registrationRevision)], ["Revoked this attempt", String(row.revokedCredentialIds.length)], ["Verified this attempt", String(row.holdersVerifiedThisAttempt.length)], ["Already verified", String(row.holdersVerifiedBeforeAttempt.length)], ["Unverified holders", String(row.holdersRemaining.length)], ["Repair cursor", row.repairCursorCleanup], ["Manager", "not started"]] }, { kind: "lines", lines: ["This receipt describes the native gate repair. It does not establish that a manager is now running or serving."] }] }] }));
  } catch (error) {
    if (isCommandFailure(error)) throw error;
    const beforeEffects = error instanceof GateReconcileRefused && ["no-gate", "not-frozen", "wrong-op-kind", "holder-alive", "holder-unknown", "liveness-unestablishable"].includes(error.condition);
    // An open gate, or no gate, is a healthy coordinate: there is nothing to repair there.
    const nothing = error instanceof GateReconcileRefused && (error.condition === "not-frozen" || error.condition === "no-gate");
    if (nothing) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${error.condition === "not-frozen" ? `the ${endpoint} gate for instance ${instanceId} is open` : `there is no ${endpoint} gate for instance ${instanceId}`}, so there is nothing to repair`, { target: { ...target, condition: error.condition }, native: { code: error.condition, detail: error.message }, remedy: "nothing to do; if you meant another gate, name it with --endpoint and --instance" });
    // The guard's own sentence names the freeze-holder and the next step for this condition.
    if (beforeEffects) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `the native gate-repair guard refused (${error.condition}); the repair did not pass its pre-effect guard`, { target: { ...target, condition: error.condition }, native: { code: error.condition, detail: error.message }, remedy: "inspect the selected gate and the delivery liveness oracle; a timeout is not proof that its holder is gone" });
    if (error instanceof GateReconcileRefused && error.condition === "broker-revocation-refused")
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `the ${endpoint} gate stays frozen: its superseded credentials could not be revoked at the broker, so the gate was not reopened (${error.message})`, { target: { ...target, condition: error.condition }, native: { code: error.condition, detail: error.message }, remedy: "clear the cause named above, then run the repair again; or restart the stack with `cotal down` then `cotal up`, which re-runs the registration with the same step" });
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native gate repair did not confirm completion; revocation, eviction or reopen work may have occurred. No mutation was retried", { target: { ...target, ...(error instanceof GateReconcileRefused ? { condition: error.condition } : {}) }, remedy: "re-observe this gate and its operation-bound native repair cursor before another explicit repair" });
  } finally { await drainAndClose(nc); }
}

/** List local custodian records; drain only through the native creation-identity guards. */
async function runSeats(args: ParsedArgs): Promise<void> {
  validateMaintenanceArguments(args, "seats");
  if (args.values["stop-held"] !== undefined) return runStopHeld(args, custodyRoot(), confirmMaintenance);
  const root = custodyRoot(), presentation = presentationOf(args.values), drain = args.values.drain === true;
  const target = { scope: "local-custody-store", root };
  const view = (result: { entries: Array<{ id: string; name: string | null; state: string; custodianPid: number | null; childPid: number | null; detail?: string }>; preview: boolean; outsideCustody?: readonly string[] }): Report => ({ sections: [
    { title: result.preview ? "Review local seat drain" : "Retained local seats", blocks: result.entries.length ? [{ kind: "table", columns: [{ key: "name", label: "Agent" }, { key: "state", label: "Observed state" }, { key: "id", label: "Full seat identity" }, { key: "custodian", label: "Custodian PID" }, { key: "child", label: "Child PID" }, ...(result.entries.some((entry) => entry.detail) ? [{ key: "detail", label: "Held or ended" }] : [])], rows: result.entries.map((entry) => ({ ...(entry.detail ? { detail: entry.detail } : {}), name: entry.name ?? "not reported", state: { text: entry.state, tone: entry.state === "refused" ? "failed" : entry.state === "childless" ? "waiting" : "label" }, id: entry.id, custodian: entry.custodianPid === null ? "not reported" : String(entry.custodianPid), child: entry.childPid === null ? "not reported" : String(entry.childPid) })) }] : [{ kind: "lines", lines: ["No retained seat records were found in this local store."] }] },
    ...(result.outsideCustody?.length ? [{ title: "Seats outside custody", blocks: [{ kind: "lines" as const, lines: [...result.outsideCustody] }] }] : []),
    { blocks: [{ kind: "fields", rows: [["Store", root], ["Scope", "all safely childless records in this store when the native drain runs"], ["Live children", "kept"], ["Native diagnostic bodies", "omitted"]] }, { kind: "lines", lines: ["A custody record is not agent progress or mesh membership. The native drain re-reads creation identities; the review is not a reservation. A refused drain can include an unconfirmed custodian effect."] }] },
  ] });
  const project = (entries: Awaited<ReturnType<typeof drainSeats>>) => entries.map((entry) => ({ id: entry.id, name: entry.name ?? null, state: entry.state, custodianPid: entry.custodianPid ?? null, childPid: entry.childPid ?? null, ...(entry.state === "held" || entry.state === "ended" ? { instanceId: entry.instanceId, lifecycleUid: entry.lifecycleUid, releasedAt: entry.releasedAt, detail: drain && entry.state === "held" ? `${entry.detail}; --drain skips it` : entry.detail } : {}) }));
  let before: ReturnType<typeof project>;
  try { before = project(await drainSeats(root)); }
  catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    throw new CommandFailure("refused", process.platform === "linux" ? "DEPENDENCY_UNAVAILABLE" : "UNSUPPORTED", `the native local custody inventory at ${JSON.stringify(root)} could not be read${drain ? "; no drain was submitted" : ""}`, {
      target,
      cause: error,
      native: { ...(code === undefined ? {} : { code }), detail: rejectionText(error) },
      remedy: process.platform === "linux"
        ? "check that COTAL_SEAT_ROOT names the intended readable directory and that its parent directories can be entered, then retry"
        : "run this command on the Linux host that owns the local custody store",
    });
  }
  const refused = before.some((entry) => entry.state === "refused");
  if (!drain || args.values["dry-run"] || refused) {
    // A census also names each seat a local Manager's next stop ends, which has no custody record here.
    const outsideCustody = drain ? undefined : seatsOutsideCustodyLines(await readLocalManagerStatuses());
    writeResult(presentation, { command: "manager", target, result: { kind: drain ? "manager-seat-drain-preview" : "manager-seat-census", entries: before, preview: drain, drainSubmitted: false, ...(outsideCustody ? { outsideCustody } : {}) }, ...(refused ? { completeness: "partial" as const, ...(drain ? { failure: new CommandFailure("refused", "LIFECYCLE_BLOCKED", "some native custody records are unresolved; no drain was submitted", { target, remedy: "inspect those full seat IDs before requesting a drain" }) } : { partial: { message: "Some native custody records are unresolved; this is an incomplete local observation, not proof that those seats are gone." } }) } : {}) }, view);
    return;
  }
  if (!before.some((entry) => entry.state === "childless")) {
    writeResult(presentation, { command: "manager", target, result: { kind: "manager-seat-drain", entries: before, preview: false, drainSubmitted: false }, noOp: true }, view);
    return;
  }
  if (!await confirmMaintenance(args, target, view({ entries: before, preview: true }), "Drain all safely childless records in the displayed local store? Live children stay.")) return;
  let entries: ReturnType<typeof project>;
  try { entries = project(await drainSeats(root, { drain: true })); }
  catch { throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native seat drain did not return its complete census; effects were not retried", { target, remedy: "re-read the local seat census before another drain" }); }
  const incomplete = entries.some((entry) => entry.state === "refused"), changed = entries.filter((entry) => entry.state === "drained").map((entry) => ({ kind: "seat-record-drained", id: entry.id }));
  writeResult(presentation, { command: "manager", target, result: { kind: "manager-seat-drain", entries, preview: false, drainSubmitted: true }, ...(incomplete ? { completeness: "partial" as const, failure: new CommandFailure("unknown", "OPERATION_UNKNOWN", "some native drains did not confirm completion; confirmed removals are retained, but an unresolved custodian effect was not treated as unchanged", { target, changed, remedy: "re-read the full seat IDs; no drain was retried" }) } : { noOp: changed.length === 0 }) }, view);
}

/** A failure on one line: its code, message, the error it wraps and its remedy; another error's native
 *  code when it has one, its message and the error it wraps. */
function failureLine(error: unknown): string {
  if (isCommandFailure(error)) return `${error.code}: ${error.message}${error.cause === undefined ? "" : `; cause: ${failureLine(error.cause)}`}${error.remedy ? `; next: ${error.remedy}` : ""}`;
  if (!(error instanceof Error)) return rejectionText(error);
  const code = (error as NodeJS.ErrnoException).code;
  return `${typeof code === "string" ? `${code}: ` : ""}${rejectionText(error)}${error.cause === undefined ? "" : `; cause: ${failureLine(error.cause)}`}`;
}

const maintenanceOutputFlags = [jsonFlag, plainFlag,
  { name: "yes", short: "y", type: "boolean", description: "confirm the selected guarded gate repair or childless-seat drain" },
  { name: "dry-run", type: "boolean", description: "review the selected maintenance scope without submitting repair or drain effects" },
] as const satisfies readonly FlagSpec[];

/** The manager's commands: the `supervise` daemon runner, and the guarded `reconcile-gate` repair.
 *  Self-registered on import; the `cotal` binary resolves them from the registry. */
const managerCommands: Command[] = [
  {
    kind: "command",
    name: "__service-manager",
    hidden: true,
    prepareMeshTarget: false,
    group: "Manager",
    summary: "native manager child with protected launch identity and request-bound stop receipts",
    flags: [
      { name: "root", type: "string", description: "explicit registered mesh root" },
      { name: "space", type: "string", description: "explicit registered space" },
      { name: "server", type: "string", description: "registered broker URL without credentials" },
      { name: "runtime", type: "string", description: "explicit native seat runtime" },
      { name: "console-port", type: "string", description: "explicit native console port; zero allocates a port" },
      { name: "console-host", type: "string", description: "explicit native console bind host" },
      { name: "ws-port", type: "string", description: "the prepared broker websocket port" },
      { name: "max-sessions", type: "string", description: "explicit positive native session ceiling" },
      { name: "seat-cap", type: "string", description: "explicit native per-owner seat ceiling, or unlimited" },
      managerMaxAgentsFlag,
      { name: "idle-exit", type: "string", description: "stop once the manager has held no agents for this many seconds" },
      { name: "launch", type: "string", description: "private native launch spec for this selected space" },
      { name: "launch-sha256", type: "string", description: "full digest pinned by the saved service definition" },
      { name: "roster", type: "string", description: "absolute roster file whose agents start at launch" },
      { name: "name", type: "string", description: "manager name for presence and --on; recorded for this root" },
      { name: "service-instance", type: "string", description: "full controller-assigned instance ID" },
      { name: "launch-request", type: "string", description: "full original launch request ID" },
      { name: "state-directory", type: "string", description: "owned private launch state directory" },
      { name: "resume-attempt", type: "string", description: "maintenance resume attempt this launch serves" },
      { name: "resume-commit-file", type: "string", description: "protected one-read resume commit handoff file" },
      { name: "resume-commit-sha256", type: "string", description: "full digest of the resume commit handoff" },
    ],
    validate: (args) => { managerServiceChild(args); },
    requiredExtensions: (args) => typeof args.values.runtime === "string" && args.values.runtime !== "pty" ? [{ kind: "runtime", name: args.values.runtime }] : [],
    run: async (args) => {
      const service = managerServiceChild(args);
      try { await runManager(args, "auto", service); }
      catch (error) {
        // The controller quotes the last line this child logs, so that line names the cause: on one
        // line in its log in the background, and on the terminal in the foreground wrapped as the
        // CLI's own lines are.
        const line = `the manager did not start: ${failureLine(error)}`;
        writeSync(2, process.stderr.isTTY ? `${stderrLines("✗ ", line, c.red).join("\n")}\n` : `✗ ${line}\n`);
        process.exit(exitCode("unknown", "OPERATION_UNKNOWN"));
      }
    },
  },
  {
    kind: "command",
    // The manager daemon `up` launches. `supervise` is the same entry, listed in help.
    name: "__daemon-manager",
    hidden: true,
    group: "Manager",
    summary:
      "run a manager for a space in this terminal; the default runtime is pty",
    flags: [
      { name: "space", type: "string", value: "<s>", description: "space to supervise (default: env COTAL_SPACE, else this folder's space, else the one `cotal use` selected)" },
      { name: "server", type: "string", value: "<url>", description: "broker URL (default: the local mesh; env COTAL_SERVER when unset)" },
      { name: "runtime", type: "string", value: "<name>", description: "agent runtime (default pty; others come from installed extensions)" },
      { name: "execution", type: "string", value: "<runtime|none>", description: "runtime by default; none requires a fresh hosting user-auth control instance and no runtime or startup workload" },
      { name: "console-port", type: "string", value: "<n>", description: "protocol-console port" },
      { name: "console-host", type: "string", value: "<host>", description: "bind host for the console endpoint (default: loopback)" },
      { name: "ws-port", type: "string", value: "<n>", description: "broker ws listener port for the console session client" },
      { name: "max-sessions", type: "string", value: "<n>", description: "live-session ceiling (default 64; one session per console pane, so size for agents × panes)" },
      { name: "seat-cap", type: "string", value: "<n|unlimited>", description: "live seats this manager admits per owner (default unlimited); kept for later starts in this root" },
      managerMaxAgentsFlag,
      { name: "name", type: "string", value: "<name>", description: "the name who --all, the manager choice and --on use for this manager; kept for later starts in this root" },
      { name: "roster", type: "string", value: "<file>", description: "declarative roster to boot at startup" },
      { name: "launch", type: "string", value: "<spec>", description: "resolved mesh-manifest launch spec (`cotal up -f` / `spawn -f`)" },
      { name: "resume-attempt", type: "string", value: "<id>", description: "maintenance restore attempt accepted by resumePreserved" },
      { name: "resume-commit-token", type: "string", value: "<token>", description: "deprecated: durable resume commit evidence on argv; prefer --resume-commit-file" },
      { name: "resume-commit-file", type: "string", value: "<path>", description: "protected one-read resume commit handoff file" },
      { name: "resume-commit-sha256", type: "string", value: "<hex>", description: "full digest of the resume commit handoff" },
      { name: "spawn", type: "string", value: "<names>", description: "comma-separated personas to pre-spawn at startup" },
    ],
    validate: (args) => {
      superviseExecution(args.values as Values);
      parseManagerMaxAgentsFlag(args.values["max-agents"] as string | undefined);
      // COTAL_SERVER stands in for --server (see superviseTarget), so it is refused as the flag is.
      const server = process.env.COTAL_SERVER;
      if (args.values.server === undefined && server !== undefined && brokerUrlHasUserinfo(server)) throw brokerUrlCredentialRefusal("COTAL_SERVER");
    },
    requiredExtensions: (args) => {
      if (superviseExecution(args.values as Values) === "none") return [];
      const runtime = args.values.runtime;
      return typeof runtime === "string" && runtime !== "pty" ? [{ kind: "runtime", name: runtime }] : [];
    },
    run: (args) => runManager(args, "auto"),
  },
  {
    kind: "command",
    name: "reconcile-gate",
    group: "Manager",
    outputs: ["json", "plain"],
    prepareMeshTarget: false,
    validate: (args) => validateMaintenanceArguments(args, "reconcile"),
    summary:
      "reconcile an issuance gate left frozen by a crashed re-registration when boot cannot self-heal it - verifies the freeze-holder is gone, then completes the dead op (refuses if it is alive or unprovable) [--space <s>] [--server <url>] [--endpoint <e>] [--instance <id>]",
    flags: [...maintenanceOutputFlags,
      { name: "space", type: "string", value: "<s>", description: "space to reconcile in (default: this folder's auth space)" },
      { name: "server", type: "string", value: "<url>", description: "broker URL (default: the local mesh)" },
      { name: "endpoint", type: "string", value: "<e>", description: `endpoint whose gate is frozen (default: ${MANAGER_ENDPOINT})` },
      { name: "instance", type: "string", value: "<id>", description: "instance id (default: this folder's persisted manager instance)" },
    ],
    run: runReconcileGate,
  },
  {
    kind: "command",
    name: "deregister-instance",
    group: "Manager", hidden: true, reads: true, prepareMeshTarget: false,
    summary: "legacy spelling; use endpoint deregister <class> <full-instance-id>",
    outputs: ["json", "plain"],
    flags: [jsonFlag, plainFlag,
      { name: "space", type: "string", value: "<s>", description: "space the instance is registered in (default: this folder's auth space)" },
      { name: "server", type: "string", value: "<url>", description: "broker URL (default: the local mesh)" },
      { name: "endpoint", type: "string", value: "<e>", description: `endpoint the instance serves (default: ${MANAGER_ENDPOINT})` },
      { name: "instance", type: "string", value: "<id>", description: "instance id to deregister, the whole id as `cotal ps` prints it (default: this folder's persisted manager instance)" },
    ],
    validate: () => { throw new CommandFailure("refused", "USAGE_INVALID", "the legacy deregistration spelling no longer executes", { remedy: "use cotal endpoint deregister <class> <full-instance-id> [--space <space>] [--yes|--dry-run], which needs a static space's signing authority or the user-auth space's governing removal authority; an open space has no native registration authority", selfContained: true }); },
    run: async () => { throw new CommandFailure("refused", "USAGE_INVALID", "use `cotal endpoint deregister <class> <full-instance-id>` instead"); },
  },
  {
    kind: "command",
    name: "seats",
    group: "Manager",
    summary:
      "list the pty seat custodians an earlier Linux manager left on this machine - [--drain] retires each seat whose agent has exited and never signals one whose agent still runs",
    outputs: ["json", "plain"],
    reads: true,
    prepareMeshTarget: false,
    flags: [...maintenanceOutputFlags,
      { name: "drain", type: "boolean", description: "retire safely childless records in this local store; live children stay" },
      { name: "stop-held", type: "string", description: "end one held seat by its full seat identity; anything that is not a held seat is refused" },
    ],
    validate: (args) => validateMaintenanceArguments(args, "seats"),
    run: runSeats,
  },
];

const localMaintenance: { name: string; source: string; summary: string; examples: readonly CommandExample[] }[] = [
  { name: "reconcile", source: "reconcile-gate", summary: "repair an owned manager issuance gate from its mesh root", examples: [{ command: "cotal manager reconcile --dry-run", note: "show whether its issuance gate needs repair" }, { command: "cotal manager reconcile --yes", note: "repair it" }] },
  { name: "seats", source: "seats", summary: "inspect retained local seats; --drain removes only childless records", examples: [{ command: "cotal manager seats", note: "list the seats an earlier manager left" }, { command: "cotal manager seats --drain --dry-run", note: "preview draining the finished seats" }] },
];
const maintenance = localMaintenance.map((mode) => {
  const source = managerCommands.find((command) => command.name === mode.source);
  if (!source) throw new Error(`manager command ${mode.source} is not registered`);
  const command: Command = { ...source, flags: source.flags?.map((flag) => flag.name === "space" ? { ...flag, short: "s" } : flag) };
  return { ...mode, command };
}).concat({ name: "set", source: managerSetCommand.name, summary: managerSetCommand.summary, examples: managerSetCommand.examples ?? [], command: managerSetCommand });
const maintenanceFlags = new Map<string, FlagSpec>();
for (const mode of maintenance) for (const flag of mode.command.flags ?? []) {
  const shared = maintenanceOutputFlags.some((common) => common.name === flag.name);
  maintenanceFlags.set(flag.name, { ...flag, description: shared ? flag.description : `${mode.name}: ${flag.description ?? ""}` });
}

/** The manager's lifecycle, which the CLI runs as `service <verb> manager` before this group parses. */
const lifecycle = [
  { name: "start", summary: "start the manager for this folder's or the selected space; pty runtime and its registered broker by default", examples: [{ command: "cotal manager start", note: "start it with the pty runtime" }, { command: "cotal manager start --foreground", note: "keep it in this terminal" }, { command: "cotal manager start --name <name>", note: "select by name with --on only on user-auth spaces" }], usage: "cotal manager start [--runtime <name>] [--roster <file>] [--name <name>] [--idle-exit <seconds>] [--foreground] [--dry-run] [--space <s>]" },
  { name: "stop", summary: "stop it; its agents follow the runtime's default unless --with-agents", examples: [{ command: "cotal manager stop", note: "stop the manager" }, { command: "cotal manager stop --with-agents", note: "stop it and every agent it runs" }], usage: "cotal manager stop [--with-agents] [--yes|--dry-run] [--space <s>]" },
  { name: "restart", summary: "stop it, then start it again", examples: [{ command: "cotal manager restart", note: "stop the manager, then start it again" }], usage: "cotal manager restart [--with-agents] [--yes|--dry-run] [--space <s>]" },
  { name: "status", summary: "show whether it runs, and its process and endpoint", examples: [{ command: "cotal manager status", note: "show whether it runs, its process and endpoint" }], usage: "cotal manager status [--space <s>]" },
  { name: "logs", summary: "read what it logged", examples: [{ command: "cotal manager logs", note: "read what the manager logged" }, { command: "cotal manager logs --follow", note: "keep following it" }], usage: "cotal manager logs [--tail <n>] [--follow] [--space <s>]" },
  { name: "install", summary: "installing a manager unit is not supported. Use `cotal manager start --foreground` in a unit you write.", examples: [], usage: "cotal manager install [--space <s>]" },
  { name: "uninstall", summary: "remove that unit", examples: [{ command: "cotal manager uninstall", note: "remove its login unit" }], usage: "cotal manager uninstall [--yes|--dry-run] [--space <s>]" },
] as const;

function managerInvocation(args: ParsedArgs): { command: Command; args: ParsedArgs } | undefined {
  const parsed = parseCommandArgs(managerGroup, [...args.raw]);
  const mode = parsed.positionals[0];
  if (mode === undefined) {
    if (Object.keys(parsed.values).some((key) => !["json", "plain"].includes(key))) throw new CommandFailure("refused", "USAGE_INVALID", "choose a manager command, such as manager start, before its options");
    return undefined;
  }
  if (lifecycle.some((item) => item.name === mode)) throw new CommandFailure("refused", "UNSUPPORTED", `manager ${mode} runs through the cotal CLI's service controller, which this composition does not include`, { remedy: `cotal service ${mode} manager`, remedyIsCommand: true });
  const child = maintenance.find((item) => item.name === mode);
  if (!child) throw new CommandFailure("refused", "USAGE_INVALID", `manager takes ${[...lifecycle, ...maintenance].map((item) => item.name).join(", ")}`);
  const index = parsed.positionalIndices?.[0];
  if (index === undefined) throw new Error("the manager subcommand has no parsed argument index");
  const words = args.raw.filter((_, position) => position !== index);
  return { command: child.command, args: parseCommandArgs(child.command, words) };
}

const managerGroup: Command = {
  kind: "command",
  name: "manager",
  aliases: ["mgr"],
  group: "Services",
  summary: "start, stop and check the manager that runs your agents",
  usage: "cotal manager [start | stop | restart | status | logs | install | uninstall | reconcile | seats | set] [options]",
  examples: [{ command: "cotal manager start", note: "start the manager that runs your agents" }, { command: "cotal manager status", note: "check whether it runs" }, { command: "cotal manager logs --follow", note: "follow what it logs" }],
  positionals: "[start | stop | restart | status | logs | install | uninstall | reconcile | seats | set]",
  outputs: ["json", "plain"],
  flags: [...maintenanceFlags.values()],
  subcommands: [
    ...lifecycle.map((mode) => ({ name: mode.name, summary: mode.summary, usage: mode.usage, examples: mode.examples, flagNames: ["json", "plain"], outputs: mode.name === "logs" ? ["json", "ndjson", "plain"] as const : ["json", "plain"] as const })),
    ...maintenance.map((mode) => ({ name: mode.name, summary: mode.summary, examples: mode.examples, flagNames: mode.command.flags?.map((flag) => flag.name), outputs: mode.command.outputs, usage: mode.name === "set" ? managerSetCommand.usage : mode.name === "seats" ? "cotal manager seats [--drain [--yes|--dry-run]] [--json|--plain]" : "cotal manager reconcile [--space <space>] [--server <url>] [--instance <id>] [--yes|--dry-run] [--json|--plain]" })),
  ],
  reads: true,
  prepareMeshTarget: false,
  validate: (args) => { presentationOf(args.values); const invocation = managerInvocation(args); return invocation?.command.validate?.(invocation.args); },
  async run(args) {
    const invocation = managerInvocation(args);
    if (invocation) return invocation.command.run(invocation.args);
    writeResult(presentationOf(args.values), { command: "manager", target: null, result: { kind: "manager-maintenance-commands", lifecycle: lifecycle.map(({ name, summary }) => ({ name, summary })), operations: maintenance.map(({ name, summary }) => ({ name, summary })), managerStarted: false } }, (): Report => ({ sections: [
      { title: "Manager", blocks: [{ kind: "commands", items: lifecycle.map((mode) => ({ command: `cotal manager ${mode.name}`, description: mode.summary })) }] },
      { title: "Maintenance", blocks: [{ kind: "commands", items: maintenance.map((mode) => ({ command: `cotal manager ${mode.name}`, description: mode.summary })) }] },
      { blocks: [{ kind: "lines", lines: [{ text: "Bare manager starts nothing. `cotal manager start` is `cotal service start manager`; `cotal service` lists it with the other services.", tone: "hint" }] }] },
    ] }));
  },
};

const daemonManager = managerCommands.find((command) => command.name === "__daemon-manager")!;
/** The manager's daemon entry, kept for the units, scripts and containers that run it: hidden, with
 *  its parser and foreground run unchanged, and a warning naming `cotal manager start` each run. */
const supervise: Command = { ...deprecatedDaemonEntry(DEPRECATED_MANAGER_ENTRY, daemonManager), hidden: true };
registry.register(...managerCommands.map((command) => command.name === "seats" || command.name === "reconcile-gate" ? { ...command, hidden: true } : command), supervise, managerGroup, endpointDeregisterAction);
