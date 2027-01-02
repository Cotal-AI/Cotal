/** Review the selected account's spaces, and verify consent before disconnecting them for sign-out. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import {
  clearSharedServiceSessions,
  deleteIdpSpaceCatalog,
  loadIdpSession,
  normalizeIdpUrl,
  signOutIdpSession,
  thenEndCloudWindow,
  withIdpSessionDir,
  type ConversationCleanupResult,
  type ForgottenSignIn,
  type IdpSession,
} from "@cotal-ai/auth";
import {
  acquireLock,
  CommandFailure,
  COTAL_CLOUD_IDP,
  isCommandFailure,
  readMeshRegistry,
  removeCatalogAccount,
  shellPath,
  spaceFromSegment,
  spaceSegment,
  type MeshEntry,
} from "@cotal-ai/workspace";
import { clearSignedOutIdp, saveSignedOutIdp, type createAccountComputer } from "./account.js";
import { recordLogoutCleanup } from "./logout-cleanup.js";
import { createAccountReconciler, DamagedAccountSpaceState, holdOfflineAccountWithdrawal, readSavedSpaces } from "./account-reconcile.js";
import { openVerified } from "./client.js";
import { registerConversationSignOut } from "@cotal-ai/cli/app-user-identity";
import { DAEMON_PROTOCOL_VERSION, EndpointRefusal, ensureStateDir, MAX_LINE_BYTES, type DaemonPaths } from "./endpoint.js";
import { installedGenerationVersion } from "./generation.js";
import { otherRuntimeRefusal } from "./guidance.js";
import { installedDaemonActivity, preflightInstalledDaemon } from "./install.js";
import { startupRecoveryParkedReceiptFile } from "./startup-recovery.js";
import { excludeLifetime } from "./lifetime.js";
import { createHostedManagers, HostedManagerRefusal } from "./manager.js";
import { AgentsStillRun } from "./left-agents.js";
import { managerLogin, matchesManagerInvocation, readManagerWithdrawal, within, writeManagerWithdrawal } from "./manager-withdrawal.js";
import { managerCleanupFile, readManagerCleanup } from "./manager-cleanup.js";
import { encode, isAgentLifecycleUid, LOGOUT_REVIEW_CHANGED, LOGOUT_REVIEW_MISSING, type LogoutChange, type LogoutMode, type LogoutResult, type LogoutReview, type LogoutRunningAgent, type ReviewedLogout } from "./protocol.js";
import { createServiceConnections } from "./service.js";
import { accessDenied, applyLogoutAccessPlan, planOwnedFileAccess, type AccessBlock, type FileAccessResult, type FileAccessTarget, type PlannedFileAccess } from "./logout-entry-permissions.js";
import { classifyLogoutSessionReadError, logoutRetryCommand, LogoutLocalStateError, readLogoutLocalInputs, unusedBackupPath, withScopedCotalHome } from "./logout-local-inputs.js";
import { INCOMPATIBLE_SIGN_IN, readRecoverableSessionMap, removeDamagedSignIn, signOutFileIssue } from "./logout-session-cache.js";
import { setComputerRecordAside, settleComputerRecord, unusableComputerRecord } from "./computer-record.js";
export { assertLogoutDaemonDirectoryReadable, LogoutLocalStateError, unusedBackupPath } from "./logout-local-inputs.js";
export { canFixOwnedEntryModeOnPlatform, fixSingleOwnedEntryMode } from "./logout-entry-permissions.js";

export type LogoutErrorEnvelope = {
  readonly code: "AGENTS_RUNNING" | "MANAGER_UNAVAILABLE" | "DEPENDENCY_UNAVAILABLE" | "SCHEMA_INVALID" | "OPERATION_UNKNOWN" | "OPERATION_PARTIAL" | "REVIEW_REQUIRED" | "BAD_FIELD" | "LINE_TOO_LONG" | "LOGIN_IN_PROGRESS";
  readonly message: string;
  readonly remedy?: string;
  readonly outcome?: "failed" | "refused" | "unknown" | "partial";
  readonly changed?: readonly LogoutChange[];
  readonly agents?: readonly LogoutRunningAgent[];
  readonly detail?: Record<string, unknown>;
  readonly review?: LogoutReview;
  readonly repair?: { readonly targets: readonly FileAccessTarget[] };
};

type LogoutConsent = { stopAgents?: boolean; fixPermissions?: boolean; reviewed?: ReviewedLogout };

export function logoutConsentRefusal({ stopAgents, fixPermissions, reviewed }: LogoutConsent): LogoutErrorEnvelope | undefined {
  if (fixPermissions || (stopAgents && !reviewed)) return { code: "REVIEW_REQUIRED", outcome: "refused", message: LOGOUT_REVIEW_MISSING };
  if (reviewed && !stopAgents) return { code: "BAD_FIELD", outcome: "refused", message: "reviewed requires stopAgents: true" };
  return undefined;
}

export type LogoutLocalStateFile = "account-spaces" | "meshes" | "daemon" | "session";
export type LogoutLocalStateFix = "permissions" | "damaged";

export type LogoutLocalStateDetail = {
  readonly file: LogoutLocalStateFile;
  readonly fix?: LogoutLocalStateFix;
  readonly canFixPermissions?: boolean;
  readonly fixFailed?: true;
  readonly permissionsChanged?: true;
  readonly localOnlyFailed?: true;
  readonly disconnectedSpaces?: readonly string[];
  readonly stateChanged?: true;
};

function accountOwnsLogoutSpace(owner: string | undefined, idp: string, savedOwner: string | undefined, entry: MeshEntry | undefined, held: boolean): boolean {
  if (savedOwner !== undefined && savedOwner !== owner) return false;
  if (entry?.catalogOwner !== undefined && entry.catalogOwner !== owner) return false;
  if (owner !== undefined && (owner === savedOwner || owner === entry?.catalogOwner || held)) return true;
  return entry?.mode === "user" && !!entry.userAuth?.idp.url && normalizeIdpUrl(entry.userAuth.idp.url) === idp;
}

function probeCurrentLogoutLocalStateFailure(home: string, normalized: string, serviceStopped = false): LogoutErrorEnvelope | undefined {
  let session: ReturnType<typeof loadIdpSession>;
  try {
    session = loadIdpSession(home, normalized);
  } catch (error) {
    return sessionReadRefusal(home, error, serviceStopped);
  }
  let inputs: ReturnType<typeof readLogoutLocalInputs>;
  try {
    inputs = readLogoutLocalInputs(home, normalized);
  } catch (error) {
    if (error instanceof LogoutLocalStateError) {
      return localStateRefusal(error);
    }
    throw error;
  }
  return probeAccountManagerRecordFailure(home, normalized, session?.sub, inputs);
}

function collectLogoutAccess(home: string, normalized: string): { blocked: boolean; planned?: PlannedFileAccess[] } {
  const blocks: AccessBlock[] = [];
  let session: IdpSession | undefined;
  try { session = loadIdpSession(home, normalized); }
  catch (error) {
    const failure = classifyLogoutSessionReadError(home, error);
    if (failure.blocked) blocks.push(failure.blocked);
    else return { blocked: true };
  }
  if (blocks.some(row => row.path === home && row.folder)) return planLogoutAccessBlocks(home, blocks);
  const failures: AccessBlock[] = [];
  try {
    const inputs = readLogoutLocalInputs(home, normalized, failures);
    if ((!blocks.length || session) && !failures.some(row => row.path === join(home, "daemon"))
      && probeAccountManagerRecordFailure(home, normalized, session?.sub, inputs, failures)?.detail?.fix === "damaged") return { blocked: true };
  } catch (error) {
    if (!(error instanceof LogoutLocalStateError) || !error.blocked) return { blocked: true };
    failures.push(...error.blocked);
  }
  return planLogoutAccessBlocks(home, [...blocks, ...failures]);
}

function planLogoutAccessBlocks(home: string, blocks: AccessBlock[]): { blocked: boolean; planned?: PlannedFileAccess[] } {
  const planned = [...new Map(blocks.map(block => [block.path, block])).values()]
    .map(block => planOwnedFileAccess(home, block.path, block.bits, block.folder));
  if (!planned.every(row => row !== undefined)) return { blocked: true };
  const depth = ({ target }: PlannedFileAccess) => target.path === "." ? 0 : target.path.split("/").length;
  planned.sort((left, right) => depth(left) - depth(right));
  return { blocked: planned.length > 0, planned };
}

function withLogoutAccess(home: string, normalized: string, error: LogoutErrorEnvelope): LogoutErrorEnvelope {
  if (error.detail?.fix !== "permissions") return error;
  const targets = collectLogoutAccess(home, normalized).planned?.map(row => row.target);
  if (!targets?.length) return error;
  const refusal = { ...error, repair: { targets } };
  return repairAnswerFits({ ok: false, error: refusal }) ? refusal : error;
}

function probeAccountManagerRecordFailure(
  home: string,
  normalized: string,
  sub: string | undefined,
  inputs: ReturnType<typeof readLogoutLocalInputs>,
  blocked?: AccessBlock[],
): LogoutErrorEnvelope | undefined {
  const owner = sub ? ownerKeyFor(normalized, sub) : undefined;
  const entries = new Map(inputs.entries.map(entry => [entry.space, entry]));
  const candidateSpaces = new Set([...entries.keys(), ...Object.keys(inputs.savedSpaces)]);
  for (const space of [...candidateSpaces].sort()) {
    const saved = inputs.savedSpaces[space];
    if (saved?.removedAt !== undefined || !accountOwnsLogoutSpace(owner, normalized, saved?.owner, entries.get(space), false)) continue;
    const recordFailure = validateHostedSpaceRecordsForLogout(home, space, normalized, blocked);
    if (recordFailure && (!blocked || recordFailure.detail?.fix !== "permissions")) return recordFailure;
  }
  return undefined;
}

function planLocalIdpClear(home: string, normalized: string): { session?: IdpSession; clear: () => boolean } {
  const path = join(home, "idp-sessions.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { clear: () => false };
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("the sign-in store is not a regular file");
  const raw = readFileSync(path, "utf8");
  const file = readRecoverableSessionMap(raw);
  const session = file.sessions[normalized];
  return { session, clear: () => {
    if (!session) return false;
    if (readFileSync(path, "utf8") !== raw) throw new Error("the sign-in store changed during sign-out");
    delete file.sessions[normalized];
    writeSecretFileAtomic(path, JSON.stringify(file, null, 2));
    return true;
  } };
}

function localOnlyLogoutResult(opts: {
  cleared: boolean;
  disconnectedSpaces: readonly string[];
  removedRegistrations: readonly string[];
  skippedServices: readonly string[];
  conversations: ConversationCleanupResult;
}): { ok: true; result: LogoutResult } {
  const { cleared, disconnectedSpaces, removedRegistrations, skippedServices, conversations } = opts;
  if (!cleared) {
    return {
      ok: true,
      result: {
        kind: "logout",
        localLogin: "absent",
        serverRevoked: null,
        ...(disconnectedSpaces.length ? { disconnectedSpaces } : {}),
        ...(skippedServices.length ? { skippedServices } : {}),
      },
    };
  }
  return {
    ok: true,
    result: {
      kind: "logout",
      serverRevoked: false,
      localLoginCleared: true,
      removedRegistrations,
      skippedServices,
      ...(disconnectedSpaces.length ? { disconnectedSpaces } : {}),
      ...conversations,
    },
  };
}

function ownerKeyFor(idpUrl: string, sub: string): string {
  return createHash("sha256").update(`${new URL(normalizeIdpUrl(idpUrl)).origin}\0${sub}`).digest("hex");
}

function hasServiceArtifacts(home: string, space: string, services: ReturnType<typeof createServiceConnections>): boolean {
  if (services.status(space).state !== "not-requested") return true;
  const dir = join(home, "daemon", spaceSegment(space));
  return ["service-connect.json", "service-store", "register-request.json", "service-identity.json"]
    .some(name => existsSync(join(dir, name)));
}

export function readStoppedLogoutHoldings(home: string, idp: string, sub: string | undefined): {
  readonly heldSpaces: readonly string[];
  readonly hasOwnerSavedRows: boolean;
} {
  const { normalized, daemonEntries, savedSpaces, entries } = readLogoutLocalInputs(home, idp);
  const owner = sub ? ownerKeyFor(normalized, sub) : undefined;
  const accountSpaces = new Set<string>();
  const registered = new Map(entries.map(entry => [entry.space, entry]));
  let hasOwnerSavedRows = false;
  if (owner) {
    for (const [space, row] of Object.entries(savedSpaces)) {
      if (row.owner === owner && accountOwnsLogoutSpace(owner, normalized, row.owner, registered.get(space), false)) {
        hasOwnerSavedRows = true;
        if (row.removedAt === undefined) accountSpaces.add(space);
      }
    }
  }
  for (const entry of entries) {
    if (accountOwnsLogoutSpace(owner, normalized, savedSpaces[entry.space]?.owner, entry, false)) {
      accountSpaces.add(entry.space);
    }
  }
  const daemonRoot = join(home, "daemon");
  const held: string[] = [];
  for (const name of daemonEntries) {
    const space = spaceFromSegment(name);
    if (!space || !accountSpaces.has(space)) continue;
    const dir = join(daemonRoot, name);
    if (["manager-host.json", "manager-cleanup.json", "manager-refusal.json", "service-connect.json", "service-store", "register-request.json", "service-identity.json"]
      .some(artifact => existsSync(join(dir, artifact)))) {
      held.push(space);
    }
  }
  return { heldSpaces: held.sort(), hasOwnerSavedRows };
}

function classifyManagerSpaceRecordError(
  home: string,
  space: string,
  normalized: string,
  error: unknown,
  blocked?: AccessBlock[],
): LogoutErrorEnvelope {
  const retryCmd = logoutRetryCommand(normalized);
  const spaceDir = join(home, "daemon", spaceSegment(space));
  const cleanupPath = managerCleanupFile(home, space);
  const intentPath = join(spaceDir, "manager-host.json");
  const refusalPath = join(spaceDir, "manager-refusal.json");
  const msg = error instanceof Error ? error.message : String(error);
  const targetFile = msg.includes(intentPath) ? intentPath : (msg.includes(refusalPath) || msg.includes("refusal record")) ? refusalPath : cleanupPath;
  const causeCode = ((error as { cause?: NodeJS.ErrnoException })?.cause?.code ?? (error as NodeJS.ErrnoException)?.code);
  let perm = causeCode === "EACCES" || causeCode === "EPERM";
  let targetPath = targetFile;
  let expectDir = false;
  try { readdirSync(spaceDir); }
  catch (dirErr) {
    const dirCode = (dirErr as NodeJS.ErrnoException).code;
    if (dirCode === "EACCES" || dirCode === "EPERM") {
      perm = true;
      targetPath = spaceDir;
      expectDir = true;
    }
  }
  const backup = perm ? undefined : unusedBackupPath(targetFile);
  if (perm) blocked?.push({ path: targetPath, folder: expectDir, bits: expectDir ? 0o700 : 0o600 });
  return {
    code: "MANAGER_UNAVAILABLE",
    outcome: "refused",
    message: `this computer's hosted Manager record for ${space} at ${targetFile} could not be read before sign-out; nothing was disconnected or cleared`,
    remedy: perm
      ? `run \`chmod ${expectDir ? "u+rwx" : "u+r"} ${shellPath(targetPath)}\`, then retry \`${retryCmd}\``
      : `move ${targetFile} aside with \`mv ${shellPath(targetFile)} ${shellPath(backup!)}\` (or restore it from backup), then retry \`${retryCmd}\``,
    detail: { file: "daemon", fix: perm ? "permissions" : "damaged" } satisfies LogoutLocalStateDetail,
  };
}

function validateHostedSpaceRecordsForLogout(
  home: string,
  space: string,
  normalized: string,
  blocked?: AccessBlock[],
): LogoutErrorEnvelope | undefined {
  const spaceDir = join(home, "daemon", spaceSegment(space));
  try {
    const dirStat = lstatSync(spaceDir, { throwIfNoEntry: false });
    if (dirStat && !dirStat.isDirectory()) {
      return classifyManagerSpaceRecordError(home, space, normalized, new Error(`invalid hosted Manager directory: ${spaceDir}`));
    }
    if (dirStat) readdirSync(spaceDir);
  } catch (error) {
    return classifyManagerSpaceRecordError(home, space, normalized, error, blocked);
  }
  try {
    readManagerCleanup(home, space);
  } catch (error) {
    const failure = classifyManagerSpaceRecordError(home, space, normalized, error, blocked);
    if (!blocked || failure.detail?.fix !== "permissions") return failure;
  }
  for (const [name, isRefusal] of [["manager-host.json", false], ["manager-refusal.json", true]] as const) {
    const file = join(spaceDir, name);
    if (!existsSync(file)) continue;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { space?: unknown; v?: unknown; state?: unknown };
      if (!saved || saved.space !== space || (isRefusal ? saved.state !== "refused" : saved.v !== 1)) {
        throw new Error(`invalid hosted Manager record: ${file}`);
      }
    } catch (error) {
      const failure = classifyManagerSpaceRecordError(home, space, normalized, new Error(`invalid hosted Manager record: ${file}`, { cause: error }), blocked);
      if (!blocked || failure.detail?.fix !== "permissions") return failure;
    }
  }
  return undefined;
}

function targetSpacesForLogout(
  home: string,
  idp: string,
  sub: string | undefined,
  reconciler: ReturnType<typeof createAccountReconciler>,
  managers: ReturnType<typeof createHostedManagers>,
  services: ReturnType<typeof createServiceConnections>,
): string[] {
  const { normalized, daemonEntries, savedSpaces, entries } = readLogoutLocalInputs(home, idp);
  const spaces = new Set<string>();
  const bySpace = new Map(entries.map(entry => [entry.space, entry]));
  const owner = sub ? ownerKeyFor(normalized, sub) : undefined;
  const ownerSpaces = owner ? new Set(reconciler.spacesForOwner(owner)) : new Set<string>();
  const owns = (space: string) => accountOwnsLogoutSpace(owner, normalized, savedSpaces[space]?.owner, bySpace.get(space), ownerSpaces.has(space))
    && accountOwnsLogoutSpace(owner, normalized, reconciler.ownerForSpace(space), bySpace.get(space), ownerSpaces.has(space));
  if (owner) {
    for (const space of ownerSpaces) if (owns(space)) spaces.add(space);
    for (const [space, row] of Object.entries(savedSpaces)) {
      if (row.owner === owner && row.removedAt === undefined && owns(space)) spaces.add(space);
    }
    for (const entry of entries) {
      if (entry.catalogOwner === owner && owns(entry.space)) spaces.add(entry.space);
    }
  }
  for (const entry of entries) {
    if (owns(entry.space)) {
      if (spaces.has(entry.space)) continue;
      let m: ReturnType<typeof managers.status>;
      try {
        m = managers.status(entry.space);
      } catch (error) {
        throw classifyManagerSpaceRecordError(home, entry.space, normalized, error);
      }
      if (m.state !== "stopped" || m.registrationCleanup !== undefined || hasServiceArtifacts(home, entry.space, services)) {
        spaces.add(entry.space);
      }
    }
  }
  const daemonRoot = join(home, "daemon");
  for (const dirEntry of daemonEntries) {
    const space = spaceFromSegment(dirEntry);
    if (!space || spaces.has(space) || !owns(space)) continue;
    const entry = bySpace.get(space);
    const matchesUserAuth = entry?.mode === "user" && entry.userAuth?.idp.url && normalizeIdpUrl(entry.userAuth.idp.url) === normalized;
    const matchesRemovedOwner = !entry && ownerSpaces.has(space);
    if (!matchesUserAuth && !matchesRemovedOwner) continue;
    const spaceDir = join(daemonRoot, dirEntry);
    const hasManagerFiles = ["manager-host.json", "manager-cleanup.json", "manager-refusal.json"].some(f => existsSync(join(spaceDir, f)));
    if (matchesUserAuth && (hasManagerFiles || hasServiceArtifacts(home, space, services))) {
      spaces.add(space);
      continue;
    }
    if (matchesRemovedOwner && existsSync(managerCleanupFile(home, space))) {
      try {
        if (readManagerCleanup(home, space)) spaces.add(space);
      } catch (error) {
        throw classifyManagerSpaceRecordError(home, space, normalized, error);
      }
    }
  }
  return [...spaces].sort();
}

type LogoutScope = {
  home: string;
  normalized: string;
  mode: LogoutMode;
  serviceStopped?: boolean;
  managers: LogoutManagers;
  services: ReturnType<typeof createServiceConnections>;
  reconciler?: ReturnType<typeof createAccountReconciler>;
};

type LogoutManagers = ReturnType<typeof createHostedManagers> & { refreshForLogoutReview?: () => Promise<void> };

function logoutMode({ localOnly, local }: { localOnly?: boolean; local?: boolean }): LogoutMode {
  return localOnly ? "local-only" : local ? "local" : "ordinary";
}

function sessionReadRefusal(home: string, error: unknown, serviceStopped = false): LogoutErrorEnvelope {
  const { message, detail } = classifyLogoutSessionReadError(home, error);
  const issue = serviceStopped || detail.fix === "permissions" ? undefined : signOutFileIssue(home);
  if (issue) return { code: "SCHEMA_INVALID", outcome: "refused", message: issue.kind === "incompatible" ? INCOMPATIBLE_SIGN_IN : "Cotal can't sign you out, because your saved sign-in is damaged.", detail: { file: "session", signInFile: issue } };
  return { code: "SCHEMA_INVALID", outcome: "refused", message, detail };
}

function localStateRefusal(error: LogoutLocalStateError): LogoutErrorEnvelope {
  return { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: error.message, remedy: error.remedy, detail: error.detail };
}

async function logoutSpaces({ home, normalized, mode, reconciler, managers, services }: LogoutScope, session?: IdpSession): Promise<string[]> {
  const sub = session?.sub;
  const spaces = mode === "local-only"
    ? collectLocalOnlyAccountSpaces({ home, normalized, sub, reconciler })
    : targetSpacesForLogout(home, normalized, sub, reconciler!, managers, services);
  if (mode === "ordinary") return spaces;
  const retained = await managers.managerSpaces(session && sub ? managerLogin(normalized, sub, session.token) : undefined);
  return [...new Set([...spaces, ...retained])];
}

type LogoutReviewOutcome = { ok: true; result: LogoutReview } | { ok: false; error: LogoutErrorEnvelope };
type LogoutReviewObservation = ({ ok: true; result: LogoutReview; session?: IdpSession; localPlan?: ReturnType<typeof planLocalIdpClear> }) | Extract<LogoutReviewOutcome, { ok: false }>;

async function makeLogoutReview(scope: LogoutScope): Promise<LogoutReviewObservation> {
  const { home, normalized, mode, managers, serviceStopped } = scope;
  let session: IdpSession | undefined;
  let localPlan: ReturnType<typeof planLocalIdpClear> | undefined;
  if (mode === "local-only") {
    try { localPlan = planLocalIdpClear(home, normalized); session = localPlan.session; }
    catch (error) { return localSessionReadRefusal(home, error, serviceStopped); }
  } else {
    try { session = loadIdpSession(home, normalized); }
    catch (error) { return { ok: false, error: sessionReadRefusal(home, error, serviceStopped) }; }
  }
  if (session && (typeof session.sub !== "string" || !session.sub)) return { ok: false, error: {
    code: "SCHEMA_INVALID", outcome: "refused", message: "This saved sign-in is from an older version of Cotal and doesn't say which account it belongs to. Sign in again, then sign out. Nothing was stopped or signed out.",
  } };
  const account: LogoutReview["account"] = session?.sub ? { kind: "signed-in", owner: ownerKeyFor(normalized, session.sub) } : { kind: "absent" };
  try {
    await managers.refreshForLogoutReview?.();
    const spaces = await logoutSpaces(scope, session);
    if (mode !== "local-only") {
      for (const space of spaces) {
        const error = validateHostedSpaceRecordsForLogout(home, space, normalized);
        if (error) return { ok: false, error };
      }
    }
    const rows = spaces.length ? await reviewAgentRows(spaces, managers) : [];
    return { ok: true, result: { kind: "logout-review", idp: normalized, mode, account, spaces: rows }, session, localPlan };
  } catch (error) {
    return { ok: false, error: logoutInspectionRefusal(normalized, error) };
  }
}

export async function reviewAgentRows(spaces: string[], managers: LogoutScope["managers"]): Promise<LogoutReview["spaces"]> {
  const rows = await managers.agents(false).catch(() => undefined);
  // A list that couldn't be read says nothing about any space.
  if (!rows) return spaces.map(space => ({ space, agents: null }));
  const inventory = new Map(rows.map(row => [row.space, row]));
  return Promise.all(spaces.map(async space => {
    const row = inventory.get(space);
    const state = managers.status(space).state;
    const agents: NonNullable<LogoutReview["spaces"][number]["agents"]> = [];
    if (state === "starting" || state === "restarting" || row?.state === "unreadable" || (!row && (managers.hasLiveChild(space) || state === "answering" || await managers.agentsLeft(space)))) return { space, agents: null };
    const seen = new Set<string>();
    for (const agent of row?.agents ?? []) {
      if (agent.state !== "running") continue;
      const id = agent.lifecycleUid;
      if (!isAgentLifecycleUid(id) || seen.has(id)) return { space, agents: null };
      seen.add(id);
      agents.push({ id, name: agent.name, application: agent.application });
    }
    return { space, agents };
  }));
}

function logoutInspectionRefusal(normalized: string, error: unknown): LogoutErrorEnvelope {
  if (error instanceof LogoutLocalStateError) return localStateRefusal(error);
  if (error && typeof error === "object" && "code" in error && "message" in error) return error as LogoutErrorEnvelope;
  const msg = error instanceof Error ? error.message : String(error);
  return { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: `could not inspect this computer's space state before sign-out (${msg}); nothing was disconnected or cleared`, remedy: `retry \`${logoutRetryCommand(normalized)}\`` };
}

function reviewChanged(review: LogoutReview): LogoutErrorEnvelope {
  return { code: "REVIEW_REQUIRED", outcome: "refused", message: LOGOUT_REVIEW_CHANGED, review };
}

function reviewTooLarge(review: LogoutReview): LogoutErrorEnvelope | undefined {
  const maximumId = "x".repeat(64);
  const frame = encode({ v: DAEMON_PROTOCOL_VERSION, id: maximumId, ok: false, error: reviewChanged(review) });
  if (Buffer.byteLength(frame) > MAX_LINE_BYTES) return { code: "LINE_TOO_LONG", outcome: "refused", message: "The sign-out review exceeds the local response limit. Nothing was stopped or signed out." };
}

function reviewMatches(review: LogoutReview, reviewed: ReviewedLogout): boolean {
  if (review.idp !== reviewed.idp || review.mode !== reviewed.mode || review.account.kind !== reviewed.account.kind) return false;
  if (review.account.kind === "signed-in" && (reviewed.account.kind !== "signed-in" || review.account.owner !== reviewed.account.owner)) return false;
  if (review.spaces.length !== reviewed.spaces.length) return false;
  const idsBySpace = new Map(reviewed.spaces.map(row => [row.space, row.agents === null ? null : new Set(row.agents)]));
  return review.spaces.every(({ space, agents }) => {
    const ids = idsBySpace.get(space);
    return agents === null ? ids === null : !!ids && ids.size === agents.length && agents.every(agent => ids.has(agent.id));
  });
}

async function compareLogoutReview(scope: LogoutScope, reviewed: ReviewedLogout): Promise<LogoutReviewObservation> {
  const fresh = await makeLogoutReview(scope);
  if (!fresh.ok) return fresh;
  const error = reviewTooLarge(fresh.result) ?? (reviewMatches(fresh.result, reviewed) ? undefined : reviewChanged(fresh.result));
  return error ? { ok: false, error } : fresh;
}

export async function readDaemonLogoutReview(opts: Omit<LogoutScope, "normalized" | "mode"> & { idp: string; local?: boolean; localOnly?: boolean }): Promise<LogoutReviewOutcome> {
  const scope = { ...opts, normalized: normalizeIdpUrl(opts.idp), mode: logoutMode(opts) };
  const read = async (): Promise<LogoutReviewOutcome> => {
    if (opts.localOnly && !probeCurrentLogoutLocalStateFailure(opts.home, scope.normalized, opts.serviceStopped)) return localOnlyStateChanged();
    const outcome = await makeLogoutReview(scope);
    if (!outcome.ok) return { ok: false, error: withLogoutAccess(opts.home, scope.normalized, outcome.error) };
    const tooLarge = reviewTooLarge(outcome.result);
    return tooLarge ? { ok: false, error: tooLarge } : { ok: true, result: outcome.result };
  };
  // An agent host that is starting can't say yet which agents it has.
  return opts.reconciler ? opts.reconciler.queue.quiet(read) : read();
}

async function checkRunningAgentsForLogout(
  normalized: string,
  spaces: readonly string[],
  managers: ReturnType<typeof createHostedManagers>,
): Promise<LogoutErrorEnvelope | undefined> {
  const activeSpaces = spaces.filter(space => managers.hasLiveChild(space) || managers.status(space).state === "starting");
  if (!activeSpaces.length) return undefined;
  const observations = await managers.agents(false);
  const bySpace = new Map(observations.map(row => [row.space, row]));
  const running: LogoutRunningAgent[] = [];
  for (const space of activeSpaces) {
    const obs = bySpace.get(space);
    if (!obs || obs.state === "unreadable") {
      return {
        code: "MANAGER_UNAVAILABLE",
        outcome: "refused",
        message: `could not verify whether agents are running in ${space}; sign-out stopped before changing anything`,
        remedy: `check \`cotal daemon status --space ${space}\`, or pass \`--stop-agents\` to stop running agents and sign out`,
      };
    }
    for (const agent of obs.agents) {
      if (agent.state === "running") {
        running.push({ space, name: agent.name, application: agent.application });
      }
    }
  }
  if (!running.length) return undefined;
  const names = running.map(a => `${a.name} (${a.space})`).join(", ");
  const flagCmd = normalized === COTAL_CLOUD_IDP ? "cotal logout --stop-agents" : `cotal logout --idp ${normalized} --stop-agents`;
  return {
    code: "AGENTS_RUNNING",
    outcome: "refused",
    agents: running,
    message: `${running.length === 1 ? "1 agent is" : `${running.length} agents are`} running on this computer (${names}). Sign-out stopped before changing anything`,
    remedy: `stop ${running.length === 1 ? "it" : "them"} first, or run \`${flagCmd}\` to stop ${running.length === 1 ? "it" : "them"} and sign out`,
  };
}

async function runningAgentsBySpace(
  spaces: readonly string[],
  managers: ReturnType<typeof createHostedManagers>,
): Promise<Map<string, LogoutRunningAgent[]>> {
  const bySpace = new Map<string, LogoutRunningAgent[]>();
  const activeSpaces = spaces.filter(space => managers.hasLiveChild(space) || managers.status(space).state === "starting");
  if (!activeSpaces.length) return bySpace;
  const observations = await managers.agents(false);
  for (const row of observations) {
    if (!activeSpaces.includes(row.space) || row.state === "unreadable") continue;
    const list = row.agents.filter(a => a.state === "running").map(a => ({ space: row.space, name: a.name, application: a.application }));
    if (list.length) bySpace.set(row.space, list);
  }
  return bySpace;
}

function stripCommandLine(text: string): string {
  return text.replace(/\n*Next:\s*[\s\S]*$/i, "").replace(/`[^`]*`/g, "").replace(/\s{2,}/g, " ").trim();
}

function formatPriorEffects(disconnectedSpaces: readonly string[], stoppedAgents: readonly LogoutRunningAgent[]): string {
  return [
    ...(disconnectedSpaces.length ? [`disconnected spaces: ${disconnectedSpaces.join(", ")}`] : []),
    ...(stoppedAgents.length ? [`stopped agents: ${stoppedAgents.map(a => `${a.name} (${a.space})`).join(", ")}`] : []),
  ].join("; ");
}

function adaptRemedyForDaemonState(remedy: string | undefined, normalized: string, serviceStopped: boolean): string | undefined {
  if (!remedy || !serviceStopped) return remedy;
  const retryCmd = logoutRetryCommand(normalized);
  return remedy
    .replace(/(?:,\s*then\s+run|(?:\s+to)?\s+run)\s+`cotal daemon setup(?: --daemon-home (?:"[^"]*"|\S+))? --space \S+`(?:\s+to repair its hosting records)?/g, `, then retry \`${retryCmd}\``)
    .replace(/^run `cotal daemon setup(?: --daemon-home (?:"[^"]*"|\S+))? --space \S+` to repair its hosting records$/g, `repair its hosting records, then retry \`${retryCmd}\``)
    .replace(/cotal daemon (?:service-disconnect|setup|status)(?: --daemon-home (?:"[^"]*"|\S+))? --space \S+/g, retryCmd);
}

/** How long an account's spaces and saved conversations are asked before a sign-out that ends here goes on without them. The
 *  account's own server has its time after that, so a space that hangs doesn't use it up. */
const SPACES_LIMIT_MS = 15_000;

/** A space whose server may still list this computer's Manager. */
interface SkippedManager { readonly space: string; readonly text: string }

/** With `limit`, a space whose server doesn't confirm the withdrawal is left as `--local` leaves it. */
async function disconnectSpacesForLogout(
  home: string,
  normalized: string,
  local: boolean,
  serviceStopped: boolean,
  spaces: readonly string[],
  disconnectedSpaces: string[],
  stoppedAgents: LogoutRunningAgent[],
  skippedManagerServices: SkippedManager[],
  managers: ReturnType<typeof createHostedManagers>,
  services: ReturnType<typeof createServiceConnections>,
  compareReview?: () => Promise<LogoutReviewObservation>,
  limit?: AbortSignal,
): Promise<LogoutErrorEnvelope | undefined> {
  const here = new Set(local ? spaces : []);
  const retryCmd = logoutRetryCommand(normalized);
  const preAgents = await runningAgentsBySpace(spaces, managers);
  for (const space of spaces) {
    const recordErr = validateHostedSpaceRecordsForLogout(home, space, normalized);
    if (recordErr) return recordErr;
    try {
      await within(limit, () => managers.preflightDisconnect(space, { local })).catch(error => {
        if (!limit) throw error;
        here.add(space);
        return managers.preflightDisconnect(space, { local: true });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const remedy = adaptRemedyForDaemonState(error instanceof HostedManagerRefusal ? error.remedy : undefined, normalized, serviceStopped);
      const sessionInvalid = /expired or been revoked|not signed in to/.test(msg);
      return {
        code: "MANAGER_UNAVAILABLE",
        outcome: "refused",
        message: sessionInvalid
          ? `could not disconnect ${space} before sign-out (${msg}). Nothing was stopped or disconnected, and the cached login was not cleared`
          : `could not disconnect ${space} before sign-out (${msg}). Nothing was disconnected and your sign-in was kept`,
        ...(remedy ? { remedy } : {}),
        detail: { failedSpace: space, stillConnectedSpaces: [...spaces], stoppedAgents: [], rawReason: stripCommandLine(msg) },
      };
    }
  }
  if (compareReview) {
    const fresh = await compareReview();
    if (!fresh.ok) return fresh.error;
    const preflighted = new Set(spaces);
    spaces = fresh.result.spaces.map(row => row.space);
    if (spaces.some(space => !preflighted.has(space))) return reviewChanged(fresh.result);
  }
  const stillRun = new Map<string, AgentsStillRun>();
  for (const space of spaces) {
    const remaining = spaces.filter(s => s !== space && !disconnectedSpaces.includes(s));
    const remainNote = () => [
      ...(disconnectedSpaces.length ? [`already disconnected: ${disconnectedSpaces.join(", ")}`] : []),
      ...(stoppedAgents.length ? [`stopped agents: ${stoppedAgents.map(a => `${a.name} (${a.space})`).join(", ")}`] : []),
      ...(remaining.length ? [`still connected: ${remaining.join(", ")}`] : []),
      "your sign-in was kept",
    ].join(", ");
    let hadCleanup = false;
    try {
      hadCleanup = readManagerCleanup(home, space) !== undefined;
    } catch (error) {
      return classifyManagerSpaceRecordError(home, space, normalized, error);
    }
    const hadManager = managers.status(space).state !== "stopped" || hadCleanup
      || existsSync(join(home, "daemon", spaceSegment(space), "manager-host.json"));
    const hadService = hasServiceArtifacts(home, space, services);
    const spaceAgents = preAgents.get(space) ?? [];
    let mgrOut: Awaited<ReturnType<typeof managers.disconnect>>;
    try {
      mgrOut = await managers.disconnect(space, { account: true, local: here.has(space) || limit?.aborted === true, limit }).catch(error => {
        if (!(error instanceof AgentsStillRun)) throw error;
        stillRun.set(space, error);
        return undefined;
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const remedy = adaptRemedyForDaemonState(error instanceof HostedManagerRefusal ? error.remedy : undefined, normalized, serviceStopped);
      if (managers.status(space).state === "stopped" && spaceAgents.length) stoppedAgents.push(...spaceAgents);
      return {
        code: "MANAGER_UNAVAILABLE",
        outcome: "refused",
        message: `disconnecting ${space} did not finish (${msg}). Sign-out stopped (${remainNote()})`,
        ...(remedy ? { remedy } : {}),
        detail: { failedSpace: space, stillConnectedSpaces: [...remaining], stoppedAgents, rawReason: stripCommandLine(msg) },
      };
    }
    const afterManager = managers.status(space);
    if (afterManager.state === "stopped" && spaceAgents.length) stoppedAgents.push(...spaceAgents);
    if (mgrOut?.skippedRemoteInstanceId) {
      skippedManagerServices.push({ space, text: `${space}: local Manager stopped; remote registration ${mgrOut.skippedRemoteInstanceId} stays at the space authority (--local)` });
    } else if (mgrOut?.registrationMayStay) {
      skippedManagerServices.push({ space, text: `${space}: local Manager stopped; remote registration may stay at the space authority (instance not known on this computer)` });
    }
    if (!stillRun.has(space) && (afterManager.state !== "stopped" || afterManager.registrationCleanup !== undefined)) {
      const raw = afterManager.reason ?? `Manager cleanup ${afterManager.registrationCleanup ?? afterManager.state}`;
      const remedy = adaptRemedyForDaemonState(afterManager.next, normalized, serviceStopped);
      return {
        code: "MANAGER_UNAVAILABLE",
        outcome: "refused",
        message: `disconnecting ${space} left Manager cleanup ${afterManager.registrationCleanup ?? afterManager.state}. Sign-out stopped (${remainNote()})`,
        ...(remedy ? { remedy } : {}),
        detail: { failedSpace: space, stillConnectedSpaces: [...remaining], stoppedAgents, rawReason: stripCommandLine(raw) },
      };
    }
    if (hadService) {
      const svc = await services.disconnect(space);
      if (svc.state !== "disconnected") {
        const spaceDir = join(home, "daemon", spaceSegment(space));
        const defaultRemedy = serviceStopped
          ? `repair local permissions on ${shellPath(spaceDir)}, then retry \`${retryCmd}\``
          : `repair local permissions and run \`cotal daemon service-disconnect --space ${space}\`, then retry \`${retryCmd}\``;
        const remedy = adaptRemedyForDaemonState(svc.remedy, normalized, serviceStopped) ?? defaultRemedy;
        return {
          code: "DEPENDENCY_UNAVAILABLE",
          outcome: "refused",
          message: `disconnecting ${space} failed (${svc.message}). Sign-out stopped (${remainNote()})`,
          remedy,
          detail: { failedSpace: space, stillConnectedSpaces: [...remaining], stoppedAgents, rawReason: stripCommandLine(svc.message) },
        };
      }
    }
    if ((hadManager || hadService) && !stillRun.has(space)) disconnectedSpaces.push(space);
  }
  return agentsStillRun(stillRun, disconnectedSpaces, stoppedAgents, normalized, serviceStopped);
}

/** Every space was left, and in these the agents aren't known to have ended. The sign-in stays for another try. */
function agentsStillRun(spaces: ReadonlyMap<string, AgentsStillRun>, disconnectedSpaces: readonly string[], stoppedAgents: LogoutRunningAgent[], normalized: string, serviceStopped: boolean): LogoutErrorEnvelope | undefined {
  const [first] = spaces;
  if (!first) return undefined;
  const remedy = adaptRemedyForDaemonState(first[1].remedy, normalized, serviceStopped);
  return {
    code: "MANAGER_UNAVAILABLE",
    outcome: "refused",
    message: `disconnecting ${[...spaces].map(([space, { message }]) => `${space} did not finish (${message})`).join(", and ")}. Sign-out stopped (${disconnectedSpaces.length ? `already disconnected: ${disconnectedSpaces.join(", ")}, ` : ""}your sign-in was kept)`,
    ...(remedy ? { remedy } : {}),
    detail: { failedSpace: first[0], stillConnectedSpaces: [], stoppedAgents, rawReason: stripCommandLine(first[1].message) },
  };
}

export type DaemonLogoutOutcome = { ok: true; result: LogoutResult } | { ok: false; error: LogoutErrorEnvelope };

function collectLocalOnlyAccountSpaces(opts: {
  home: string;
  normalized: string;
  sub: string | undefined;
  reconciler?: ReturnType<typeof createAccountReconciler>;
}): string[] {
  const { home, normalized, sub, reconciler } = opts;
  const owner = sub ? ownerKeyFor(normalized, sub) : undefined;
  const held = new Set(owner && reconciler ? reconciler.spacesForOwner(owner) : []);
  const saved = new Map<string, string>();
  try {
    const { spaces } = readSavedSpaces(join(home, "daemon", "account-spaces.json"));
    for (const [space, row] of Object.entries(spaces)) saved.set(space, row.owner);
  } catch (error) {
    if (!(error instanceof DamagedAccountSpaceState)) throw error;
  }
  const { entries } = withScopedCotalHome(home, () => readMeshRegistry());
  const registered = new Map(entries.map(entry => [entry.space, entry]));
  return [...new Set([...held, ...saved.keys(), ...registered.keys()])].filter(space => {
    const liveOwner = reconciler?.ownerForSpace(space);
    return (liveOwner === undefined || liveOwner === owner)
      && accountOwnsLogoutSpace(owner, normalized, saved.get(space), registered.get(space), held.has(space));
  }).sort();
}

function removeLocalLogoutCatalog(home: string, owner: string, spaces: ReadonlySet<string>): string[] {
  const cleanup = withScopedCotalHome(home, () => removeCatalogAccount(owner, { readableOnly: true, spaces }));
  if (cleanup.credentialsKept.length) throw new Error("catalog credentials could not be removed");
  return cleanup.removed;
}

async function disconnectLocalLogoutSpaces(opts: {
  home: string;
  spaces: readonly string[];
  managers: LogoutManagers;
  services: ReturnType<typeof createServiceConnections>;
  disconnected: string[];
  skipped: string[];
}): Promise<void> {
  const { home, spaces, managers, services, disconnected, skipped } = opts;
  const stillRun: string[] = [];
  for (const space of spaces) {
    const dir = join(home, "daemon", spaceSegment(space));
    const artifacts = ["manager-host.json", "manager-cleanup.json", "manager-refusal.json", "service-connect.json", "service-store", "register-request.json", "service-identity.json"];
    const present = artifacts.filter(name => lstatSync(join(dir, name), { throwIfNoEntry: false }));
    const child = managers.hasLiveChild(space);
    const service = hasServiceArtifacts(home, space, services);
    try {
      if (child || present.some(name => name.startsWith("manager-"))) {
        const out = await managers.disconnect(space, { account: true, local: true }).catch(error => {
          if (!(error instanceof AgentsStillRun)) throw error;
          stillRun.push(`${space}: ${error.message}`);
          return undefined;
        });
        if (out?.skippedRemoteInstanceId) skipped.push(`${space}: local Manager stopped; its remote registration was not removed`);
        else if (out?.registrationMayStay) skipped.push(`${space}: local Manager stopped; remote registration may stay at the space authority (instance not known on this computer)`);
      }
      if (service && (await services.disconnect(space)).state !== "disconnected") throw new Error("local service records were not fully removed");
    } catch (error) {
      if ((child && !managers.hasLiveChild(space)) || present.some(name => !existsSync(join(dir, name)))) disconnected.push(space);
      throw new Error(`could not finish disconnecting ${space}`, { cause: error });
    }
    if (child || present.length || service) disconnected.push(space);
  }
  if (stillRun.length) throw new AgentsStillRun("MANAGER_UNAVAILABLE", stillRun.join("; "), "sign out again");
}

function localOnlyFailure(message: string, disconnectedSpaces: readonly string[], changed = false): { ok: false; error: LogoutErrorEnvelope } {
  const partial = changed || disconnectedSpaces.length > 0;
  const prior = disconnectedSpaces.length ? `Changed connections for ${disconnectedSpaces.join(", ")}. ` : "";
  return {
    ok: false,
    error: {
      code: partial ? "OPERATION_PARTIAL" : "DEPENDENCY_UNAVAILABLE",
      outcome: partial ? "partial" : "refused",
      message: `${prior}${message} The provider session was not revoked.`,
      detail: { file: "session", localOnlyFailed: true, disconnectedSpaces } satisfies LogoutLocalStateDetail,
    },
  };
}

function localSessionReadRefusal(home: string, error: unknown, serviceStopped = false) {
  if (!serviceStopped) {
    const refusal = sessionReadRefusal(home, error);
    if (refusal.detail?.signInFile) return { ok: false as const, error: refusal };
  }
  return localOnlyFailure("Cotal couldn't read this account's saved sign-in without risking other sign-ins.", []);
}

async function performLocalOnlyLogoutSteps(opts: ForgottenSignIn & {
  home: string;
  normalized: string;
  stopAgents: boolean;
  serviceStopped?: boolean;
  reviewed?: ReviewedLogout;
  managers: ReturnType<typeof createHostedManagers>;
  services: ReturnType<typeof createServiceConnections>;
  reconciler?: ReturnType<typeof createAccountReconciler>;
}): Promise<
  | {
      ok: true;
      cleared: boolean;
      owner?: string;
      disconnectedSpaces: string[];
      removedRegistrations: string[];
      skippedServices: string[];
      conversations: ConversationCleanupResult;
    }
  | { ok: false; error: LogoutErrorEnvelope }
> {
  const { home, normalized, stopAgents, managers, services, reconciler } = opts;
  if (!probeCurrentLogoutLocalStateFailure(home, normalized, opts.serviceStopped)) return localOnlyStateChanged();
  let plan: ReturnType<typeof planLocalIdpClear>;
  try { plan = planLocalIdpClear(home, normalized); }
  catch (error) { return localSessionReadRefusal(home, error, opts.serviceStopped); }
  const disconnectedSpaces: string[] = [];
  const skippedServices: string[] = [];
  let targetSpaces: string[] = [];
  try {
    const scope = { home, normalized, mode: "local-only" as const, managers, services, reconciler, serviceStopped: opts.serviceStopped };
    if (opts.reviewed) {
      const fresh = await compareLogoutReview(scope, opts.reviewed);
      if (!fresh.ok) return fresh;
      plan = fresh.localPlan!;
      targetSpaces = fresh.result.spaces.map(row => row.space);
    } else {
      targetSpaces = await logoutSpaces(scope, plan.session);
    }
    if (!stopAgents) {
      const refusal = await checkRunningAgentsForLogout(normalized, targetSpaces, managers);
      if (refusal) return { ok: false, error: refusal };
    }
    await disconnectLocalLogoutSpaces({ home, spaces: targetSpaces, managers, services, disconnected: disconnectedSpaces, skipped: skippedServices });
  } catch (error) {
    const why = error instanceof AgentsStillRun ? ` (${error.message})` : "";
    return localOnlyFailure(`Cotal couldn't finish disconnecting your spaces${why}, so it kept your saved sign-in.`, disconnectedSpaces);
  }
  const { session } = plan;
  const sub = session?.sub;
  const conversations = session ? { conversationCheck: "unavailable" as const } : {};
  let cleared = false;
  let serviceStores: string[] = [];
  const owner = sub ? ownerKeyFor(normalized, sub) : undefined;
  let removedRegistrations: string[] = [];
  try {
    if (session) {
      const warnings: string[] = [];
      serviceStores = clearSharedServiceSessions(home, normalized, session, warnings);
      if (warnings.length) return localOnlyFailure(
        `${serviceStores.length ? "Cotal cleared some shared Manager service sign-ins. " : ""}Cotal couldn't confirm cleanup of all shared sign-ins, so it kept your saved sign-in.`,
        disconnectedSpaces, serviceStores.length > 0,
      );
    }
    if (owner && sub) {
      removedRegistrations = removeLocalLogoutCatalog(home, owner, new Set(targetSpaces));
      deleteIdpSpaceCatalog(home, normalized, sub);
    }
    const lock = acquireLock(resolve(home, "idp-sessions.lock"), { label: "IdP session cache", waitMs: 5000 });
    try { if ((cleared = plan.clear()) && session) opts.onForgotten?.(session.token); } finally { lock.release(); }
  } catch {
    const prior = [
      serviceStores.length ? "Cotal cleared shared Manager service sign-ins." : "",
      removedRegistrations.length ? `Cotal removed these spaces from this computer: ${removedRegistrations.join(", ")}.` : "",
    ].filter(Boolean).join(" ");
    return localOnlyFailure(`${prior ? `${prior} ` : ""}Cotal couldn't confirm that local sign-out finished.`, disconnectedSpaces, session !== undefined);
  }
  return {
    ok: true,
    cleared,
    ...(owner ? { owner } : {}),
    disconnectedSpaces,
    removedRegistrations,
    skippedServices,
    conversations,
  };
}

function localOnlyStateChanged(): { ok: false; error: LogoutErrorEnvelope } {
  return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "the local files can now be read; nothing was changed", detail: { stateChanged: true } } };
}

async function executeLocalOnlyDaemonLogout(opts: ForgottenSignIn & {
  home: string;
  normalized: string;
  stopAgents: boolean;
  reviewed?: ReviewedLogout;
  managers: LogoutManagers;
  services: ReturnType<typeof createServiceConnections>;
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn">;
  notifyStatusWatchers: () => void;
}): Promise<DaemonLogoutOutcome> {
  const { home, normalized, stopAgents, managers, services, reconciler, account, notifyStatusWatchers } = opts;
  const releaseAccountLogout = await account.beginLogout(normalized);
  try {
    const step = await reconciler.serial(() => performLocalOnlyLogoutSteps({ home, normalized, stopAgents, reviewed: opts.reviewed, managers, services, reconciler, onForgotten: opts.onForgotten }));
    if (!step.ok) {
      if (step.error.detail?.disconnectedSpaces) notifyStatusWatchers();
      return step;
    }
    try {
      if (step.cleared && step.owner) reconciler.logoutOwner(step.owner);
      if (step.cleared) account.signedIn(normalized);
    } catch {
      notifyStatusWatchers();
      return localOnlyFailure("Cotal cleared your saved sign-in but couldn't finish updating the computer's saved state.", step.disconnectedSpaces, step.cleared);
    }
    notifyStatusWatchers();
    return localOnlyLogoutResult(step);
  } finally {
    releaseAccountLogout();
  }
}

/** What a sign-out left open at the spaces, for the window's sentence about it. */
type LeftOpen = Pick<Extract<LogoutResult, { readonly localLoginCleared: boolean }>, "unconfirmedSpaces" | "unconfirmedConversations" | "conversationCheck"> & { readonly conversationCleanupRetried?: true };
const leftOpen = ({ unconfirmedSpaces, unconfirmedConversations, conversationCheck, conversationCleanupRetried }: LeftOpen): Record<string, unknown> => ({
  ...(unconfirmedSpaces ? { unconfirmedSpaces } : {}), ...(unconfirmedConversations ? { unconfirmedConversations } : {}),
  ...(conversationCheck ? { conversationCheck } : {}), ...(conversationCleanupRetried ? { conversationCleanupRetried } : {}),
});

async function finalizeDaemonIdpSignOut(opts: ForgottenSignIn & {
  home: string;
  normalized: string;
  local: boolean;
  owner: string | undefined;
  sub?: string;
  finishHere?: AbortSignal;
  /** A Manager of this sign-in may go on in a space nobody was asked about, so only the server's word makes this sign-out whole. */
  managerLeft: boolean;
  /** What happens to a computer record of this account that Cotal can't use. Given only where there is one. */
  settleRecord?: (whole: boolean) => ReturnType<typeof settleComputerRecord>;
  onConversationCleanup?: () => void;
  disconnectedSpaces: readonly string[];
  stoppedAgents: readonly LogoutRunningAgent[];
  skippedManagerServices: readonly SkippedManager[];
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn">;
  notifyStatusWatchers: () => void;
}): Promise<DaemonLogoutOutcome> {
  const { home, normalized, local, owner, disconnectedSpaces, stoppedAgents, reconciler, account, notifyStatusWatchers } = opts;
  const skippedManagerServices = opts.skippedManagerServices.map(row => row.text);
  const unconfirmed = !local && opts.skippedManagerServices.length ? { unconfirmedSpaces: opts.skippedManagerServices.map(row => row.space) } : {};
  try {
    if (!local) registerConversationSignOut();
    const result = await withScopedCotalHome(home, () => signOutIdpSession({ dir: home, idp: normalized, local, finishHere: opts.finishHere, onConversationCleanup: opts.onConversationCleanup, onForgotten: opts.onForgotten }));
    if (opts.managerLeft && "skippedServices" in result && !result.serverRevoked && result.localLoginCleared)
      throw new CommandFailure("partial", "OPERATION_PARTIAL", "the cached login was cleared, but a Manager of this sign-in may still run on this computer; the provider did not confirm the sign-out", { target: { idp: normalized }, native: { detail: result }, changed: [{ kind: "local-login", idp: normalized, cleared: true }] });
    let computerRecord: Awaited<ReturnType<typeof settleComputerRecord>> | undefined;
    if ("localLogin" in result) account.signedIn(opts.finishHere && normalized, Boolean(opts.finishHere));
    else if (result.localLoginCleared) {
      if (owner) reconciler.logoutOwner(owner);
      computerRecord = await opts.settleRecord?.(!skippedManagerServices.length && !result.skippedServices.length);
      account.signedIn(normalized, !local && !result.serverRevoked);
    }
    notifyStatusWatchers();
    if ("skippedServices" in result) {
      return {
        ok: true,
        result: {
          ...result,
          skippedServices: [...result.skippedServices, ...skippedManagerServices],
          ...unconfirmed,
          ...(computerRecord ? { computerRecord } : {}),
          ...(disconnectedSpaces.length ? { disconnectedSpaces } : {}),
        },
      };
    }
    return {
      ok: true,
      result: {
        ...result,
        ...(disconnectedSpaces.length ? { disconnectedSpaces } : {}),
        ...(skippedManagerServices.length ? { skippedServices: skippedManagerServices } : {}),
      },
    };
  } catch (error: unknown) {
    const prior = formatPriorEffects(disconnectedSpaces, stoppedAgents);
    if (isCommandFailure(error) && (error.code === "SCHEMA_INVALID" || error.code === "OPERATION_UNKNOWN" || error.code === "OPERATION_PARTIAL" || error.code === "DEPENDENCY_UNAVAILABLE")) {
      const changed: LogoutChange[] = [];
      for (const change of error.changed ?? []) {
        if (!change || typeof change !== "object" || !("idp" in change) || change.idp !== normalized || !("kind" in change)) continue;
        if (change.kind === "local-login" && "cleared" in change && change.cleared === true) changed.push({ kind: "local-login", idp: normalized, cleared: true });
        else if (change.kind === "idp-session" && "revoked" in change && change.revoked === true) changed.push({ kind: "idp-session", idp: normalized, revoked: true });
      }
      if (changed.some(change => change.kind === "local-login")) {
        if (opts.sub) {
          try { recordLogoutCleanup(home, { idp: normalized, sub: opts.sub }); }
          catch { /* The sign-in is already cleared even if the repair record cannot be written. */ }
        }
        if (owner) reconciler.logoutOwner(owner);
        account.signedIn(normalized, !local && !changed.some(change => change.kind === "idp-session"));
      }
      notifyStatusWatchers();
      return {
        ok: false,
        error: {
          code: error.code,
          message: prior ? `${prior}; ${error.message}` : error.message,
          ...(error.remedy ? { remedy: error.remedy } : {}),
          outcome: error.outcome,
          ...(changed.length ? { changed } : {}),
          ...(opts.finishHere && error.code === "OPERATION_PARTIAL" ? { detail: leftOpen({ ...(error.native?.detail as Partial<LeftOpen> | undefined), ...unconfirmed }) } : {}),
        },
      };
    }
    return {
      ok: false,
      error: {
        code: "OPERATION_UNKNOWN",
        outcome: "unknown",
        message: prior ? `${prior}; the sign-out outcome could not be confirmed; no success is assumed` : "the sign-out outcome could not be confirmed; no success is assumed",
      },
    };
  }
}

export const runDaemonLogout = (opts: Parameters<typeof daemonLogout>[0]) => thenEndCloudWindow(opts.idp, onForgotten => daemonLogout({ ...opts, onForgotten }));
async function daemonLogout(opts: ForgottenSignIn & {
  home: string;
  idp: string;
  local?: boolean;
  stopAgents?: boolean;
  fixPermissions?: boolean;
  reviewed?: ReviewedLogout;
  localOnly?: boolean;
  /** The person's sign-out in the app ends here, also where the account's server doesn't confirm it. */
  finishHere?: boolean;
  deleteDamagedSession?: string;
  serviceStopped?: boolean;
  onConversationCleanup?: () => void;
  managers: LogoutManagers;
  services: ReturnType<typeof createServiceConnections>;
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn" | "setRecordAside"> & Partial<Pick<ReturnType<typeof createAccountComputer>, "refreshAfterSignInFileChange">>;
  notifyStatusWatchers: () => void;
}): Promise<DaemonLogoutOutcome> {
  const consentError = logoutConsentRefusal(opts);
  if (consentError) return { ok: false, error: consentError };
  if (opts.deleteDamagedSession !== undefined) {
    const digest = opts.deleteDamagedSession;
    if (!opts.account.refreshAfterSignInFileChange) return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "Start the background service and try again." } };
    const result = await opts.account.refreshAfterSignInFileChange(() => opts.reconciler.serial(() => removeDamagedSignIn(opts.home, digest)));
    opts.notifyStatusWatchers();
    return result;
  }
  const { home, idp, local = false, stopAgents = false, reviewed, localOnly = false, serviceStopped = false, managers, services, reconciler, account, notifyStatusWatchers } = opts;
  const normalized = normalizeIdpUrl(idp);
  if (localOnly) {
    return executeLocalOnlyDaemonLogout({ home, normalized, stopAgents, reviewed, managers, services, reconciler, account, notifyStatusWatchers, onForgotten: opts.onForgotten });
  }

  const releaseAccountLogout = await account.beginLogout(normalized);
  try {
    let session: ReturnType<typeof loadIdpSession>;
    try {
      session = loadIdpSession(home, normalized);
    } catch (error) {
      return { ok: false, error: sessionReadRefusal(home, error, serviceStopped) };
    }

    const scope = { home, normalized, mode: logoutMode(opts), reconciler, managers, services, serviceStopped };
    let spaces: string[];
    try {
      spaces = await logoutSpaces(scope, session);
    } catch (error) {
      return { ok: false, error: logoutInspectionRefusal(normalized, error) };
    }
    if (spaces.length > 0 && !stopAgents) {
      const runningError = await checkRunningAgentsForLogout(normalized, spaces, managers);
      if (runningError) return { ok: false, error: runningError };
    }
    const disconnectedSpaces: string[] = [];
    const stoppedAgents: LogoutRunningAgent[] = [];
    const skippedManagerServices: SkippedManager[] = [];
    const limit = opts.finishHere && !local ? AbortSignal.timeout(SPACES_LIMIT_MS) : undefined;
    const finish = async () => {
      const owner = session?.sub ? ownerKeyFor(normalized, session.sub) : undefined;
      const unusable = unusableComputerRecord(home, normalized, session?.sub);
      const left = (limit !== undefined || unusable !== undefined) && await managers.managerSpaces(session?.sub ? managerLogin(normalized, session.sub, session.token) : undefined)
        .then(spaces => spaces.some(space => !disconnectedSpaces.includes(space)), () => true);
      return finalizeDaemonIdpSignOut({ home, normalized, local, owner, sub: session?.sub, finishHere: limit, managerLeft: limit !== undefined && left,
        settleRecord: unusable && (whole => settleComputerRecord(unusable, whole && !left, account.setRecordAside)), disconnectedSpaces, stoppedAgents, skippedManagerServices, reconciler, account, notifyStatusWatchers, onConversationCleanup: opts.onConversationCleanup, onForgotten: opts.onForgotten });
    };
    if (!spaces.length && reviewed) return await reconciler.serial(async () => {
      const fresh = await compareLogoutReview(scope, reviewed);
      if (!fresh.ok) return fresh;
      if (fresh.result.spaces.length) return { ok: false, error: reviewChanged(fresh.result) };
      session = fresh.session;
      return finish();
    });
    if (spaces.length > 0) {
      const disconnectError = await reconciler.serial(() =>
        withScopedCotalHome(home, () => withIdpSessionDir(home, () =>
          disconnectSpacesForLogout(home, normalized, local, serviceStopped, spaces, disconnectedSpaces, stoppedAgents, skippedManagerServices, managers, services,
            reviewed ? async () => {
              const fresh = await compareLogoutReview(scope, reviewed);
              if (fresh.ok) session = fresh.session;
              return fresh;
            } : undefined, limit))));
      if (disconnectError?.code !== "REVIEW_REQUIRED") notifyStatusWatchers();
      if (disconnectError) return { ok: false, error: disconnectError };
    }
    return await finish();
  } finally {
    releaseAccountLogout();
  }
}

async function verifyStoppedDaemonQuiescence(paths: DaemonPaths, daemonHome: string | undefined, retryCmd: string, mode?: "observe"): Promise<LogoutErrorEnvelope | undefined> {
  try {
    const probe = await openVerified({ paths, timeoutMs: 1000 });
    probe.destroy();
    return {
      code: "DEPENDENCY_UNAVAILABLE",
      outcome: "refused",
      message: "the background service started while sign-out was preparing; nothing was disconnected or cleared",
      remedy: `retry \`${retryCmd}\``,
    };
  } catch (probeError) {
    if (!(probeError instanceof EndpointRefusal && probeError.code === "NOT_RUNNING")) {
      const msg = probeError instanceof Error ? probeError.message : String(probeError);
      return {
        code: "DEPENDENCY_UNAVAILABLE",
        outcome: "refused",
        message: msg,
        ...(probeError instanceof EndpointRefusal && probeError.remedy ? { remedy: probeError.remedy } : {}),
      };
    }
  }
  let inTransition = false;
  try {
    inTransition = (mode === "observe" && existsSync(startupRecoveryParkedReceiptFile(paths)))
      || (preflightInstalledDaemon(paths, daemonHome, undefined, mode) && installedDaemonActivity(paths, daemonHome, mode) === "transition");
  } catch {}
  if (inTransition || (mode === "observe" && existsSync(startupRecoveryParkedReceiptFile(paths)))) return stoppedTransition(retryCmd);
}

function stoppedTransition(retryCmd: string): LogoutErrorEnvelope {
  return { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "the background service is starting or stopping, so you're still signed in. If it stays like this, stop the service, then sign out again", remedy: `wait a moment, then retry \`${retryCmd}\`` };
}
const stoppedServiceUnread = (error: unknown, retryCmd: string): LogoutErrorEnvelope => ({ code: "DEPENDENCY_UNAVAILABLE", outcome: "refused",
  message: `Cotal couldn't use the background service's settings folder (${(error as NodeJS.ErrnoException)?.code ?? "unknown reason"}), so you're still signed in`, remedy: `make sure your account can write to that folder, then retry \`${retryCmd}\`` });

async function offlineLogoutManagers(paths: DaemonPaths, home: string, version: string, daemonHome: string | undefined, reviewing = false) {
  const { offlineManagerInventory, stopIndependentManager, finishIndependentWithdrawal } = await import("./manager-unit-offline.js");
  const { recordedManagerInvocation } = await import("./manager-unit.js");
  let inventory = await offlineManagerInventory(paths, home, reviewing);
  if (reviewing && inventory.some(row => !row.target)) throw new Error("Cannot verify the retained Managers' sign-ins");
  const managers = createHostedManagers(home, version, daemonHome);
  let selectedSpaces: Set<string> | undefined;
  return { ...managers,
    async refreshForLogoutReview() {
      inventory = await offlineManagerInventory(paths, home, true);
      if (inventory.some(row => !row.target)) throw new Error("Cannot verify the retained Managers' sign-ins");
      selectedSpaces = undefined;
    },
    hasLiveChild: (space: string) => inventory.some(row => row.space === space) || managers.hasLiveChild(space),
    agents: async () => inventory.map(row => row.agents),
    async managerSpaces(login: { owner: string } | undefined) {
      if (inventory.some(row => !row.target) || (!login && inventory.length)) throw new Error("Cannot verify the retained Managers' sign-ins");
      selectedSpaces = new Set(inventory.filter(row => row.target?.binding.owner === login?.owner).map(row => row.space));
      return [...selectedSpaces];
    },
    async disconnect(space: string, options?: { account?: boolean; local?: boolean; limit?: AbortSignal }) {
      const living = inventory.find(row => row.space === space);
      if (living && (!living.target || (selectedSpaces && !selectedSpaces.has(space)))) throw new Error("Cannot verify the retained Manager belongs to this sign-in");
      const saved = readManagerWithdrawal(home, space);
      const recorded = living?.target ?? (saved && !saved.completed ? recordedManagerInvocation(home, space, paths) : undefined);
      const pending = saved && recorded && matchesManagerInvocation(saved, recorded) ? saved : undefined;
      const local = options?.local === true || pending?.local === true;
      if (living?.target) {
        if (!local) holdOfflineAccountWithdrawal(home, space);
        await stopIndependentManager(paths, home, space, local, living.target);
      } else if (pending && local && !pending.local) writeManagerWithdrawal(home, space, pending, true);
      const result = await managers.disconnect(space, { ...options, local });
      if (living || pending) finishIndependentWithdrawal(home, space);
      return result;
    },
  };
}

async function executeStoppedLocalOnlyLogout(paths: DaemonPaths, home: string, normalized: string, version: string, daemonHome: string | undefined, consent: LogoutConsent & ForgottenSignIn): Promise<DaemonLogoutOutcome> {
  const services = createServiceConnections(home);
  const managers = await offlineLogoutManagers(paths, home, version, daemonHome, !!consent.reviewed).catch(() => undefined);
  if (!managers) return localOnlyFailure("Cotal couldn't verify the retained Managers, so it kept your saved sign-in.", []);
  let reconciler: ReturnType<typeof createAccountReconciler> | undefined;
  try {
    try { reconciler = withScopedCotalHome(home, () => createAccountReconciler(home, services, managers)); }
    catch (error) { if (!(error instanceof DamagedAccountSpaceState)) return localOnlyFailure("Cotal couldn't inspect its saved space ownership.", []); }
    const run = () => performLocalOnlyLogoutSteps({ home, normalized, stopAgents: consent.stopAgents === true, reviewed: consent.reviewed, managers, services, reconciler, serviceStopped: true, onForgotten: consent.onForgotten });
    const step = await (reconciler ? reconciler.serial(run) : run());
    if (!step.ok) return step;
    try {
      if (step.cleared && step.owner && reconciler) reconciler.logoutOwner(step.owner);
      if (step.cleared) saveSignedOutIdp(home, normalized);
    } catch {
      return localOnlyFailure("Cotal cleared your saved sign-in but couldn't finish updating the computer's saved state.", step.disconnectedSpaces, step.cleared);
    }
    return localOnlyLogoutResult(step);
  } finally {
    await managers.close();
    await services.close();
  }
}

function stoppedLocalOnlyLockFailure(path: string): { ok: false; error: LogoutErrorEnvelope } {
  try {
    const folder = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (folder && !folder.isDirectory()) return localOnlyFailure("A file is in the way of the background service's settings folder. Cotal kept your saved sign-in.", []);
  } catch { /* Access was not confirmed. No local state was changed. */ }
  return localOnlyFailure("Cotal couldn't secure the stopped service's settings before sign-out. It kept your saved sign-in.", []);
}

export const runStoppedDaemonLogout = (opts: Parameters<typeof stoppedDaemonLogout>[0]) => thenEndCloudWindow(opts.idp, onForgotten => stoppedDaemonLogout({ ...opts, onForgotten }));
async function stoppedDaemonLogout(opts: ForgottenSignIn & {
  paths: DaemonPaths;
  home: string;
  daemonHome?: string;
  version?: string;
  idp: string;
  local?: boolean;
  stopAgents?: boolean;
  fixPermissions?: boolean;
  reviewed?: ReviewedLogout;
  localOnly?: boolean;
  finishHere?: boolean;
  onConversationCleanup?: () => void;
}): Promise<DaemonLogoutOutcome> {
  const consentError = logoutConsentRefusal(opts);
  if (consentError) return { ok: false, error: consentError };
  const { paths, home, daemonHome, version = installedGenerationVersion(), idp, local = false, stopAgents = false, reviewed, localOnly = false } = opts;
  const normalized = normalizeIdpUrl(idp);
  const retryCmd = logoutRetryCommand(normalized);
  if (!localOnly) {
    try {
      loadIdpSession(home, normalized);
    } catch (error) {
      return { ok: false, error: sessionReadRefusal(home, error, true) };
    }
    try {
      readLogoutLocalInputs(home, normalized);
    } catch (error) {
      if (error instanceof LogoutLocalStateError) {
        return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: error.message, remedy: error.remedy, detail: error.detail } };
      }
      throw error;
    }
  }

  let stateDirReady = false;
  try {
    stateDirReady = lstatSync(dirname(paths.lock)).isDirectory();
  } catch {}
  let exclusion: ReturnType<typeof excludeLifetime> | undefined;
  if (stateDirReady) {
    try {
      exclusion = excludeLifetime(paths.lock);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (error instanceof EndpointRefusal && error.code === "LOCK_HELD") return { ok: false, error: stoppedLogoutBusy() };
      const permBlocked = localOnly && (code === "EACCES" || code === "EPERM" || code === "ENOTDIR" || code === "ENOENT");
      if (!permBlocked) {
        const mapped = otherRuntimeRefusal(error, paths, daemonHome);
        if (mapped !== error && mapped instanceof EndpointRefusal) {
          return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: mapped.message, ...(mapped.remedy ? { remedy: mapped.remedy } : {}) } };
        }
        return { ok: false, error: stoppedServiceUnread(error, retryCmd) };
      }
      stateDirReady = false;
    }
  }

  try {
    const quiescenceErr = await verifyStoppedDaemonQuiescence(paths, daemonHome, retryCmd);
    if (quiescenceErr) return { ok: false, error: quiescenceErr };
    if (!exclusion) {
      try { ensureStateDir(paths); stateDirReady = true; } catch (error) { if (!localOnly) throw error; }
      if (stateDirReady) {
        try {
          exclusion = excludeLifetime(paths.lock);
        } catch (error) {
          if (error instanceof EndpointRefusal && error.code === "LOCK_HELD") return { ok: false, error: stoppedLogoutBusy() };
          const mapped = otherRuntimeRefusal(error, paths, daemonHome);
          if (mapped !== error && mapped instanceof EndpointRefusal) {
            return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: mapped.message, ...(mapped.remedy ? { remedy: mapped.remedy } : {}) } };
          }
          return { ok: false, error: stoppedServiceUnread(error, retryCmd) };
        }
        const recheckErr = await verifyStoppedDaemonQuiescence(paths, daemonHome, retryCmd);
        if (recheckErr) return { ok: false, error: recheckErr };
      }
    }
    if (localOnly) {
      if (!exclusion) return stoppedLocalOnlyLockFailure(paths.lock);
      return await executeStoppedLocalOnlyLogout(paths, home, normalized, version, daemonHome, opts);
    }
    const services = createServiceConnections(home);
    const managers = await offlineLogoutManagers(paths, home, version, daemonHome, !!reviewed).catch(() => undefined);
    if (!managers) return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "Cotal couldn't verify the retained Managers, so it kept your saved sign-in." } };
    try {
      const reconciler = withScopedCotalHome(home, () => createAccountReconciler(home, services, managers));
      const offlineAccount: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn" | "setRecordAside"> = {
        beginLogout: async () => () => {},
        setRecordAside: own => setComputerRecordAside(home, own),
        signedIn: (signedOutIdp, forget) => { if (signedOutIdp) { try { if (forget) clearSignedOutIdp(home, signedOutIdp); else saveSignedOutIdp(home, signedOutIdp); } catch {} } },
      };
      return await daemonLogout({ home, idp: normalized, local, stopAgents, reviewed, finishHere: opts.finishHere, serviceStopped: true, managers, services, reconciler, account: offlineAccount, notifyStatusWatchers: () => {}, onConversationCleanup: opts.onConversationCleanup, onForgotten: opts.onForgotten });
    } finally {
      await managers.close();
      await services.close();
    }
  } finally {
    exclusion?.release();
  }
}

function stoppedLogoutBusy(): LogoutErrorEnvelope {
  return { code: "LOGIN_IN_PROGRESS", outcome: "refused", message: "An account operation is already in progress. Wait for its result." };
}

export async function readStoppedDaemonLogoutReview(opts: {
  paths: DaemonPaths;
  home: string;
  daemonHome?: string;
  version?: string;
  idp: string;
  local?: boolean;
  localOnly?: boolean;
}): Promise<LogoutReviewOutcome> {
  const { paths, home, daemonHome, version = installedGenerationVersion() } = opts;
  const normalized = normalizeIdpUrl(opts.idp);
  if (!opts.localOnly) {
    try { loadIdpSession(home, normalized); }
    catch (error) { return { ok: false, error: withLogoutAccess(home, normalized, sessionReadRefusal(home, error, true)) }; }
    try { readLogoutLocalInputs(home, normalized); }
    catch (error) { return { ok: false, error: withLogoutAccess(home, normalized, logoutInspectionRefusal(normalized, error)) }; }
  }
  const retryCmd = logoutRetryCommand(normalized);
  const probe = () => verifyStoppedDaemonQuiescence(paths, daemonHome, retryCmd, "observe");
  const before = await probe();
  if (before) return { ok: false, error: before };
  let exclusion: ReturnType<typeof excludeLifetime> | undefined;
  try { exclusion = excludeLifetime(paths.lock, false); }
  catch (error) {
    if (error instanceof EndpointRefusal && error.code === "LOCK_HELD") return { ok: false, error: stoppedTransition(retryCmd) };
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return stoppedLocalOnlyLockFailure(paths.lock);
  }
  let outcome: LogoutReviewOutcome;
  try {
    const managers = await offlineLogoutManagers(paths, home, version, daemonHome, true);
    const services = createServiceConnections(home);
    try {
      let reconciler: LogoutScope["reconciler"];
      try { reconciler = withScopedCotalHome(home, () => createAccountReconciler(home, services, managers)); }
      catch (error) { if (!opts.localOnly || !(error instanceof DamagedAccountSpaceState)) throw error; }
      outcome = await readDaemonLogoutReview({ ...opts, managers, services, reconciler, serviceStopped: true });
    } finally {
      await managers.close();
      await services.close();
    }
  } catch (error) {
    outcome = { ok: false, error: logoutInspectionRefusal(normalized, error) };
  }
  try { const after = await probe(); return after ? { ok: false, error: after } : outcome; }
  finally { exclusion?.release(); }
}

type LogoutRepairOutcome = { ok: true; result: FileAccessResult } | { ok: false; error: LogoutErrorEnvelope };

function repairAnswerFits(outcome: LogoutRepairOutcome): boolean {
  return Buffer.byteLength(encode({ v: DAEMON_PROTOCOL_VERSION, id: "x".repeat(64), ...outcome })) <= MAX_LINE_BYTES;
}

export function repairLogoutAccess(home: string, idp: string, reviewed: readonly FileAccessTarget[], beforeWrite?: () => void): LogoutRepairOutcome {
  const { blocked, planned } = collectLogoutAccess(home, normalizeIdpUrl(idp));
  if (!blocked) return localOnlyStateChanged();
  const targets = planned?.map(row => row.target);
  const submitted = new Map(reviewed.map(row => [row.path, row]));
  if (!planned || !targets || targets.length !== submitted.size || targets.some(row => {
    const previous = submitted.get(row.path);
    return !previous || previous.kind !== row.kind || previous.from !== row.from || previous.to !== row.to;
  })) {
    const error = { code: "REVIEW_REQUIRED", outcome: "refused", message: "Review which files need access restored before making changes." } as const;
    const refusal = { ok: false, error: { ...error, ...(targets?.length ? { repair: { targets } } : {}) } } as const;
    return repairAnswerFits(refusal) ? refusal : { ok: false, error };
  }
  if (!repairAnswerFits({ ok: true, result: { kind: "logout-repair", targets: targets.map(row => ({ ...row, outcome: "changed-not-confirmed" })) } })) {
    return { ok: false, error: { code: "LINE_TOO_LONG", outcome: "refused", message: "The file access repair exceeds the local response limit." } };
  }
  beforeWrite?.();
  return { ok: true, result: applyLogoutAccessPlan(home, planned) };
}

export async function repairStoppedLogoutAccess(opts: { paths: DaemonPaths; home: string; daemonHome?: string; idp: string; targets: readonly FileAccessTarget[] }): Promise<LogoutRepairOutcome> {
  const { paths, home, daemonHome, idp, targets } = opts;
  const retry = logoutRetryCommand(normalizeIdpUrl(idp));
  let exclusion: ReturnType<typeof excludeLifetime> | undefined;
  try {
    try { exclusion = excludeLifetime(paths.lock, false); } catch (error) {
      if (error instanceof EndpointRefusal && error.code === "LOCK_HELD") return { ok: false, error: stoppedLogoutBusy() };
      if (!accessDenied(error) && (error as NodeJS.ErrnoException).code !== "ENOENT") return stoppedLocalOnlyLockFailure(paths.lock);
    }
    const refusal = await verifyStoppedDaemonQuiescence(paths, daemonHome, retry, "observe");
    if (refusal) return { ok: false, error: refusal };
    let outcome: LogoutRepairOutcome;
    try {
      outcome = repairLogoutAccess(home, idp, targets, () => {
        if (exclusion) return;
        try { exclusion = excludeLifetime(paths.lock); }
        catch (error) { if (!accessDenied(error) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      });
    } catch (error) {
      if (error instanceof EndpointRefusal && error.code === "LOCK_HELD") return { ok: false, error: stoppedLogoutBusy() };
      return stoppedLocalOnlyLockFailure(paths.lock);
    }
    if (outcome.ok && !exclusion) {
      try {
        exclusion = excludeLifetime(paths.lock);
        await verifyStoppedDaemonQuiescence(paths, daemonHome, retry, "observe");
      } catch { /* An attempted write must still report its exact result. */ }
    }
    return outcome;
  } finally { exclusion?.release(); }
}
