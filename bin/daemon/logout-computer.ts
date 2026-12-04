/**
 * Computer logout transition:
 * 1. Identify spaces on this computer belonging to the account (`idp`).
 * 2. Check running agents on those spaces; refuse (`AGENTS_RUNNING`) unless `stopAgents` is true.
 * 3. While still signed in, preflight and disconnect each space without disabling its account-computer binding.
 *    If any disconnect cannot finish, stop before ending the session and report what remains.
 * 4. End the session (`signOutIdpSession`) and record the signed-out computer state.
 */
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import {
  clearSharedServiceSessions,
  deleteIdpSpaceCatalog,
  loadIdpSession,
  normalizeIdpUrl,
  signOutIdpSession,
  withIdpSessionDir,
  type ConversationCleanupResult,
  type IdpSession,
} from "@cotal-ai/auth";
import {
  acquireLock,
  COTAL_CLOUD_IDP,
  isCommandFailure,
  isMeshRegistryError,
  readMeshRegistry,
  removeCatalogAccount,
  shellPath,
  spaceFromSegment,
  spaceSegment,
  type MeshEntry,
} from "@cotal-ai/workspace";
import { saveSignedOutIdp, type createAccountComputer } from "./account.js";
import { createAccountReconciler, DamagedAccountSpaceState, holdOfflineAccountWithdrawal, readSavedSpaces } from "./account-reconcile.js";
import { openVerified } from "./client.js";
import { EndpointRefusal, ensureStateDir, type DaemonPaths } from "./endpoint.js";
import { installedGenerationVersion } from "./generation.js";
import { otherRuntimeRefusal } from "./guidance.js";
import { installedDaemonActivity, preflightInstalledDaemon } from "./install.js";
import { excludeLifetime } from "./lifetime.js";
import { createHostedManagers, HostedManagerRefusal } from "./manager.js";
import { managerLogin, matchesManagerInvocation, readManagerWithdrawal, writeManagerWithdrawal } from "./manager-withdrawal.js";
import { managerCleanupFile, readManagerCleanup } from "./manager-cleanup.js";
import type { LogoutChange, LogoutResult, LogoutRunningAgent } from "./protocol.js";
import { createServiceConnections } from "./service.js";

export type LogoutErrorEnvelope = {
  readonly code: "AGENTS_RUNNING" | "MANAGER_UNAVAILABLE" | "DEPENDENCY_UNAVAILABLE" | "SCHEMA_INVALID" | "OPERATION_UNKNOWN" | "OPERATION_PARTIAL";
  readonly message: string;
  readonly remedy?: string;
  readonly outcome?: "failed" | "refused" | "unknown" | "partial";
  readonly changed?: readonly LogoutChange[];
  readonly agents?: readonly LogoutRunningAgent[];
  readonly detail?: Record<string, unknown>;
};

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

export class LogoutLocalStateError extends Error {
  constructor(
    override readonly message: string,
    readonly remedy: string,
    readonly detail: LogoutLocalStateDetail,
    readonly targetPath?: string,
  ) {
    super(message);
    this.name = "LogoutLocalStateError";
  }
}

type SavedAccountSpaceMap = Record<string, { owner: string; id: string; removedAt?: number }>;

function accountOwnsLogoutSpace(owner: string | undefined, idp: string, savedOwner: string | undefined, entry: MeshEntry | undefined, held: boolean): boolean {
  if (savedOwner !== undefined && savedOwner !== owner) return false;
  if (entry?.catalogOwner !== undefined && entry.catalogOwner !== owner) return false;
  if (owner !== undefined && (owner === savedOwner || owner === entry?.catalogOwner || held)) return true;
  return entry?.mode === "user" && !!entry.userAuth?.idp.url && normalizeIdpUrl(entry.userAuth.idp.url) === idp;
}

function logoutRetryCommand(normalized: string): string {
  return normalized === COTAL_CLOUD_IDP ? "cotal logout" : `cotal logout --idp ${normalized}`;
}

function withScopedCotalHome<T>(home: string, fn: () => T): T {
  const resolved = resolve(home);
  if (process.env.COTAL_HOME === resolved) return fn();
  const prev = process.env.COTAL_HOME;
  process.env.COTAL_HOME = resolved;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prev;
  }
}

function pathOccupied(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export function unusedBackupPath(filePath: string, reserved?: Set<string>): string {
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? `${filePath}.bak` : `${filePath}.bak.${n}`;
    if (!reserved?.has(candidate) && !pathOccupied(candidate)) {
      reserved?.add(candidate);
      return candidate;
    }
  }
}

export function classifyLogoutSessionReadError(home: string, error: unknown): {
  readonly message: string;
  readonly remedy?: string;
  readonly detail: LogoutLocalStateDetail;
  readonly targetPath: string;
} {
  const sessionFile = join(home, "idp-sessions.json");
  const code = (error as NodeJS.ErrnoException)?.code;
  let perm = code === "EACCES" || code === "EPERM";
  let targetPath = sessionFile;
  if (!perm) {
    try {
      readFileSync(sessionFile, "utf8");
    } catch (probeError) {
      const probeCode = (probeError as NodeJS.ErrnoException).code;
      if (probeCode === "EACCES" || probeCode === "EPERM") perm = true;
    }
  }
  if (perm) {
    try {
      readdirSync(home);
    } catch (homeErr) {
      const homeCode = (homeErr as NodeJS.ErrnoException).code;
      if (homeCode === "EACCES" || homeCode === "EPERM") targetPath = resolve(home);
    }
  }
  return {
    message: "the cached login could not be read; nothing was cleared",
    detail: { file: "session", fix: perm ? "permissions" : "damaged" },
    targetPath,
  };
}

function verifyAncestorsInsideHome(resolvedHome: string, resolvedTarget: string): boolean {
  const rel = relative(resolvedHome, resolvedTarget);
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) return false;
  const uid = process.platform !== "win32" && typeof process.getuid === "function" ? process.getuid() : undefined;
  const chain: string[] = [resolvedHome];
  if (rel) {
    let cur = resolvedHome;
    for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
      cur = join(cur, part);
      chain.push(cur);
    }
  }
  for (let i = 0; i < chain.length - 1; i++) {
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(chain[i]!); } catch { return false; }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (uid !== undefined && st.uid !== uid) return false;
  }
  return true;
}

const LINUX_O_PATH = 0x200000;
const DARWIN_O_SYMLINK = 0x200000;
const DARWIN_O_EVTONLY = 0x8000;

export function canFixOwnedEntryModeOnPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" || platform === "darwin";
}

export function fixSingleOwnedEntryMode(
  home: string,
  targetPath: string,
  addBits: number,
  expectDir: boolean,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!canFixOwnedEntryModeOnPlatform(platform)) return false;
  const resolvedHome = resolve(home);
  const resolvedTarget = resolve(targetPath);
  if (!verifyAncestorsInsideHome(resolvedHome, resolvedTarget)) return false;
  const uid = platform !== "win32" && typeof process.getuid === "function" ? process.getuid() : undefined;
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(resolvedTarget);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) return false;
  if (expectDir ? !st.isDirectory() : !st.isFile()) return false;
  if (uid !== undefined && st.uid !== uid) return false;
  const newMode = (st.mode & 0o777) | (addBits & 0o700);
  if (platform === "linux") {
    let fd: number;
    try {
      fd = openSync(resolvedTarget, LINUX_O_PATH | (fsConstants.O_NOFOLLOW ?? 0));
    } catch {
      return false;
    }
    try {
      const fst = fstatSync(fd);
      if (fst.isSymbolicLink() || fst.dev !== st.dev || fst.ino !== st.ino) return false;
      if (expectDir ? !fst.isDirectory() : !fst.isFile()) return false;
      if (uid !== undefined && fst.uid !== uid) return false;
      chmodSync(`/proc/self/fd/${fd}`, newMode);
      return true;
    } catch {
      return false;
    } finally {
      closeSync(fd);
    }
  }
  if (platform === "darwin") {
    let fd: number | undefined;
    try {
      fd = openSync(resolvedTarget, DARWIN_O_SYMLINK | DARWIN_O_EVTONLY);
    } catch {
      try {
        fd = openSync(resolvedTarget, DARWIN_O_SYMLINK | (fsConstants.O_RDONLY ?? 0));
      } catch {}
    }
    if (fd !== undefined) {
      try {
        const fst = fstatSync(fd);
        if (fst.isSymbolicLink() || fst.dev !== st.dev || fst.ino !== st.ino) return false;
        if (expectDir ? !fst.isDirectory() : !fst.isFile()) return false;
        if (uid !== undefined && fst.uid !== uid) return false;
        fchmodSync(fd, newMode);
        return true;
      } catch {
        return false;
      } finally {
        closeSync(fd);
      }
    }
  }
  return false;
}

function probeCurrentLogoutLocalStateFailure(home: string, normalized: string): {
  readonly code: "DEPENDENCY_UNAVAILABLE" | "SCHEMA_INVALID" | "MANAGER_UNAVAILABLE";
  readonly message: string;
  readonly remedy?: string;
  readonly detail: LogoutLocalStateDetail;
  readonly targetPath: string;
  readonly addBits: number;
  readonly expectDir: boolean;
} | undefined {
  let session: ReturnType<typeof loadIdpSession>;
  try {
    session = loadIdpSession(home, normalized);
  } catch (error) {
    const classified = classifyLogoutSessionReadError(home, error);
    const isHome = resolve(classified.targetPath) === resolve(home);
    return {
      code: "SCHEMA_INVALID",
      message: classified.message,
      detail: classified.detail,
      targetPath: classified.targetPath,
      addBits: isHome ? 0o700 : 0o600,
      expectDir: isHome,
    };
  }
  let inputs: ReturnType<typeof readLogoutLocalInputs>;
  try {
    inputs = readLogoutLocalInputs(home, normalized);
  } catch (error) {
    if (error instanceof LogoutLocalStateError) {
      const targetPath = error.targetPath ?? (
        error.detail.file === "daemon" ? join(home, "daemon")
          : error.detail.file === "account-spaces" ? join(home, "daemon", "account-spaces.json")
            : join(home, "meshes")
      );
      const expectDir = error.detail.file === "daemon" || resolve(targetPath) === resolve(join(home, "meshes"));
      const addBits = error.detail.file === "daemon" ? 0o700 : expectDir ? 0o500 : 0o400;
      return {
        code: "DEPENDENCY_UNAVAILABLE",
        message: error.message,
        remedy: error.remedy,
        detail: error.detail,
        targetPath,
        addBits,
        expectDir,
      };
    }
    throw error;
  }
  return probeAccountManagerRecordFailure(home, normalized, session?.sub, inputs);
}

function probeAccountManagerRecordFailure(
  home: string,
  normalized: string,
  sub: string | undefined,
  inputs: ReturnType<typeof readLogoutLocalInputs>,
): {
  readonly code: "MANAGER_UNAVAILABLE";
  readonly message: string;
  readonly remedy?: string;
  readonly detail: LogoutLocalStateDetail;
  readonly targetPath: string;
  readonly addBits: number;
  readonly expectDir: boolean;
} | undefined {
  const owner = sub ? ownerKeyFor(normalized, sub) : undefined;
  const entries = new Map(inputs.entries.map(entry => [entry.space, entry]));
  const candidateSpaces = new Set([...entries.keys(), ...Object.keys(inputs.savedSpaces)]);
  for (const space of [...candidateSpaces].sort()) {
    const saved = inputs.savedSpaces[space];
    if (saved?.removedAt !== undefined || !accountOwnsLogoutSpace(owner, normalized, saved?.owner, entries.get(space), false)) continue;
    const recordFailure = inspectHostedSpaceRecordsForLogout(home, space, normalized);
    if (recordFailure) {
      return {
        code: "MANAGER_UNAVAILABLE",
        message: recordFailure.envelope.message,
        remedy: recordFailure.envelope.remedy,
        detail: recordFailure.envelope.detail as LogoutLocalStateDetail,
        targetPath: recordFailure.targetPath,
        addBits: recordFailure.expectDir ? 0o700 : 0o600,
        expectDir: recordFailure.expectDir,
      };
    }
  }
  return undefined;
}

export function repairLogoutLocalPermissions(
  home: string,
  idp: string,
  platform: NodeJS.Platform = process.platform,
):
  | { ok: true }
  | { ok: false; error: LogoutErrorEnvelope } {
  const normalized = normalizeIdpUrl(idp);
  const current = probeCurrentLogoutLocalStateFailure(home, normalized);
  if (!current) {
    return {
      ok: false,
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        outcome: "refused",
        message: "the local files can now be read; nothing was changed",
        detail: { stateChanged: true },
      },
    };
  }
  if (current.detail.fix !== "permissions") {
    return {
      ok: false,
      error: {
        code: current.code,
        outcome: "refused",
        message: current.message,
        ...(current.remedy ? { remedy: current.remedy } : {}),
        detail: current.detail,
      },
    };
  }
  const fixed = fixSingleOwnedEntryMode(home, current.targetPath, current.addBits, current.expectDir, platform);
  if (!fixed) {
    return {
      ok: false,
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        outcome: "refused",
        message: "local permissions could not be restored before sign-out; nothing was changed",
        detail: { file: current.detail.file, fixFailed: true },
      },
    };
  }
  const after = probeCurrentLogoutLocalStateFailure(home, normalized);
  if (after && after.detail.file === current.detail.file && after.detail.fix === "permissions" && resolve(after.targetPath) === resolve(current.targetPath)) {
    return {
      ok: false,
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        outcome: "refused",
        message: "local permissions were changed, but access could not be confirmed; sign-out was not attempted",
        detail: { file: current.detail.file, fixFailed: true, permissionsChanged: true },
      },
    };
  }
  return { ok: true };
}

function readRecoverableSessionMap(raw: string): { ver: 1; sessions: Record<string, IdpSession> } {
  // Only restore missing closing delimiters. Never scan for fragments or drop an unrecognized row.
  let value: unknown;
  for (const suffix of ["", "}", "}}"] as const) {
    try { value = JSON.parse(raw + suffix); break; } catch { /* incomplete document */ }
  }
  const file = value as { ver?: unknown; sessions?: unknown } | undefined;
  if (file?.ver !== 1 || !file.sessions || typeof file.sessions !== "object" || Array.isArray(file.sessions)) throw new Error("cannot recover the sign-in store without losing other sign-ins");
  for (const [key, value] of Object.entries(file.sessions)) {
    const session = value as Partial<IdpSession> | undefined;
    if (normalizeIdpUrl(key) !== key || !session || typeof session.token !== "string" || !session.token || !Number.isFinite(session.expiresAt)) {
      throw new Error("cannot recover the sign-in store without losing other sign-ins");
    }
  }
  return file as { ver: 1; sessions: Record<string, IdpSession> };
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

export function assertLogoutDaemonDirectoryReadable(home: string, idp: string): string[] {
  const normalized = normalizeIdpUrl(idp);
  const retryCmd = logoutRetryCommand(normalized);
  const daemonRoot = join(home, "daemon");
  try {
    return readdirSync(daemonRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    if (code === "ENOTDIR") {
      const backup = unusedBackupPath(daemonRoot);
      throw new LogoutLocalStateError(
        `this computer's daemon directory at ${daemonRoot} could not be read before sign-out; nothing was disconnected or cleared`,
        `move ${daemonRoot} aside with \`mv ${shellPath(daemonRoot)} ${shellPath(backup)}\`, then retry \`${retryCmd}\``,
        { file: "daemon", fix: "damaged" },
        daemonRoot,
      );
    }
    throw new LogoutLocalStateError(
      `this computer's daemon directory at ${daemonRoot} could not be read before sign-out; nothing was disconnected or cleared`,
      `run \`chmod u+rwx ${shellPath(daemonRoot)}\`, then retry \`${retryCmd}\``,
      { file: "daemon", fix: "permissions" },
      daemonRoot,
    );
  }
}

export function readLogoutLocalInputs(home: string, idp: string): {
  readonly normalized: string;
  readonly daemonEntries: readonly string[];
  readonly savedSpaces: SavedAccountSpaceMap;
  readonly entries: readonly MeshEntry[];
} {
  const normalized = normalizeIdpUrl(idp);
  const retryCmd = logoutRetryCommand(normalized);
  const daemonEntries = assertLogoutDaemonDirectoryReadable(home, normalized);
  const savedFile = join(home, "daemon", "account-spaces.json");
  let savedSpaces: SavedAccountSpaceMap = {};
  if (existsSync(savedFile)) {
    let text: string;
    try {
      text = readFileSync(savedFile, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const perm = code === "EACCES" || code === "EPERM";
      const backup = perm ? undefined : unusedBackupPath(savedFile);
      const remedy = perm
        ? `run \`chmod u+r ${shellPath(savedFile)}\`, then retry \`${retryCmd}\``
        : `move ${savedFile} aside with \`mv ${shellPath(savedFile)} ${shellPath(backup!)}\` (or restore it from backup), then retry \`${retryCmd}\``;
      throw new LogoutLocalStateError(
        `this computer's saved space state at ${savedFile} could not be read before sign-out; nothing was disconnected or cleared`,
        remedy,
        { file: "account-spaces", fix: perm ? "permissions" : "damaged" },
        savedFile,
      );
    }
    let raw: { v?: unknown; spaces?: Record<string, { owner?: unknown; id?: unknown; revision?: unknown; removedAt?: unknown }> } | undefined;
    try {
      raw = JSON.parse(text) as typeof raw;
    } catch {
      raw = undefined;
    }
    if (!raw || raw.v !== 1 || !raw.spaces || typeof raw.spaces !== "object" || Array.isArray(raw.spaces)
      || Object.values(raw.spaces).some(row => !row || typeof row.owner !== "string" || typeof row.id !== "string" || !Number.isSafeInteger(row.revision) || Number(row.revision) < 0 || (row.removedAt !== undefined && (!Number.isSafeInteger(row.removedAt) || Number(row.removedAt) < 0)))) {
      const backup = unusedBackupPath(savedFile);
      throw new LogoutLocalStateError(
        `this computer's saved space state at ${savedFile} could not be read before sign-out; nothing was disconnected or cleared`,
        `move ${savedFile} aside with \`mv ${shellPath(savedFile)} ${shellPath(backup)}\` (or restore it from backup), then retry \`${retryCmd}\``,
        { file: "account-spaces", fix: "damaged" },
        savedFile,
      );
    }
    savedSpaces = raw.spaces as SavedAccountSpaceMap;
  }

  let entries: MeshEntry[];
  let unusable: ReturnType<typeof readMeshRegistry>["unusable"];
  try {
    ({ entries, unusable } = withScopedCotalHome(home, () => readMeshRegistry()));
  } catch (error) {
    const meshPath = isMeshRegistryError(error) ? error.file : join(home, "meshes");
    const perm = isMeshRegistryError(error) && error.refusal === "PERMISSION_DENIED";
    const backup = perm ? undefined : unusedBackupPath(meshPath);
    const remedy = perm
      ? `run \`chmod u+rx ${shellPath(meshPath)}\`, then retry \`${retryCmd}\``
      : `move ${meshPath} aside with \`mv ${shellPath(meshPath)} ${shellPath(backup!)}\`, then retry \`${retryCmd}\``;
    throw new LogoutLocalStateError(
      `the local space registry at ${meshPath} could not be read before sign-out; nothing was disconnected or cleared`,
      remedy,
      { file: "meshes", fix: perm ? "permissions" : "damaged" },
      meshPath,
    );
  }
  if (unusable.length > 0) {
    const first = unusable[0]!;
    const allPermission = unusable.every(u => u.refusal === "PERMISSION_DENIED");
    const reserved = new Set<string>();
    const step = unusable
      .map(u => u.refusal === "PERMISSION_DENIED"
        ? `chmod u+r ${shellPath(u.file)}`
        : `mv ${shellPath(u.file)} ${shellPath(unusedBackupPath(u.file, reserved))}`)
      .join(" && ");
    const remedy = allPermission
      ? `run \`${step}\`, then retry \`${retryCmd}\``
      : `move ${first.file} aside with \`${step}\` (or restore it from backup), then retry \`${retryCmd}\``;
    throw new LogoutLocalStateError(
      `the local space registry record at ${first.file} could not be read before sign-out; nothing was disconnected or cleared`,
      remedy,
      { file: "meshes", fix: allPermission ? "permissions" : "damaged" },
      first.file,
    );
  }

  return { normalized, daemonEntries, savedSpaces, entries };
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

function classifyManagerSpaceRecordFailure(
  home: string,
  space: string,
  normalized: string,
  error: unknown,
): { readonly envelope: LogoutErrorEnvelope; readonly targetPath: string; readonly expectDir: boolean } {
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
  if (!perm) {
    try {
      readdirSync(spaceDir);
    } catch (dirErr) {
      const dirCode = (dirErr as NodeJS.ErrnoException).code;
      if (dirCode === "EACCES" || dirCode === "EPERM") {
        perm = true;
        targetPath = spaceDir;
        expectDir = true;
      }
    }
  } else {
    try {
      readdirSync(spaceDir);
    } catch (dirErr) {
      const dirCode = (dirErr as NodeJS.ErrnoException).code;
      if (dirCode === "EACCES" || dirCode === "EPERM") {
        targetPath = spaceDir;
        expectDir = true;
      }
    }
  }
  const backup = perm ? undefined : unusedBackupPath(targetFile);
  return {
    targetPath,
    expectDir,
    envelope: {
      code: "MANAGER_UNAVAILABLE",
      outcome: "refused",
      message: `this computer's hosted Manager record for ${space} at ${targetFile} could not be read before sign-out; nothing was disconnected or cleared`,
      remedy: perm
        ? `run \`chmod ${expectDir ? "u+rwx" : "u+r"} ${shellPath(targetPath)}\`, then retry \`${retryCmd}\``
        : `move ${targetFile} aside with \`mv ${shellPath(targetFile)} ${shellPath(backup!)}\` (or restore it from backup), then retry \`${retryCmd}\``,
      detail: { file: "daemon", fix: perm ? "permissions" : "damaged" } satisfies LogoutLocalStateDetail,
    },
  };
}

function classifyManagerSpaceRecordError(home: string, space: string, normalized: string, error: unknown): LogoutErrorEnvelope {
  return classifyManagerSpaceRecordFailure(home, space, normalized, error).envelope;
}

function inspectHostedSpaceRecordsForLogout(
  home: string,
  space: string,
  normalized: string,
): { readonly envelope: LogoutErrorEnvelope; readonly targetPath: string; readonly expectDir: boolean } | undefined {
  const spaceDir = join(home, "daemon", spaceSegment(space));
  try {
    const dirStat = lstatSync(spaceDir, { throwIfNoEntry: false });
    if (dirStat && !dirStat.isDirectory()) {
      return classifyManagerSpaceRecordFailure(home, space, normalized, new Error(`invalid hosted Manager directory: ${spaceDir}`));
    }
    if (dirStat) readdirSync(spaceDir);
  } catch (error) {
    return classifyManagerSpaceRecordFailure(home, space, normalized, error);
  }
  try {
    readManagerCleanup(home, space);
  } catch (error) {
    return classifyManagerSpaceRecordFailure(home, space, normalized, error);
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
      return classifyManagerSpaceRecordFailure(home, space, normalized, new Error(`invalid hosted Manager record: ${file}`, { cause: error }));
    }
  }
  return undefined;
}

function validateHostedSpaceRecordsForLogout(home: string, space: string, normalized: string): LogoutErrorEnvelope | undefined {
  return inspectHostedSpaceRecordsForLogout(home, space, normalized)?.envelope;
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

async function disconnectSpacesForLogout(
  home: string,
  normalized: string,
  local: boolean,
  serviceStopped: boolean,
  spaces: readonly string[],
  disconnectedSpaces: string[],
  stoppedAgents: LogoutRunningAgent[],
  skippedManagerServices: string[],
  managers: ReturnType<typeof createHostedManagers>,
  services: ReturnType<typeof createServiceConnections>,
): Promise<LogoutErrorEnvelope | undefined> {
  const retryCmd = logoutRetryCommand(normalized);
  const preAgents = await runningAgentsBySpace(spaces, managers);
  for (const space of spaces) {
    const recordErr = validateHostedSpaceRecordsForLogout(home, space, normalized);
    if (recordErr) return recordErr;
    try {
      await managers.preflightDisconnect(space, { local });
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
      mgrOut = await managers.disconnect(space, { account: true, local });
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
      skippedManagerServices.push(`${space}: local Manager stopped; remote registration ${mgrOut.skippedRemoteInstanceId} stays at the space authority (--local)`);
    }
    if (afterManager.state !== "stopped" || afterManager.registrationCleanup !== undefined) {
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
    if (hadManager || hadService) disconnectedSpaces.push(space);
  }
  return undefined;
}

type DaemonLogoutOutcome = { ok: true; result: LogoutResult } | { ok: false; error: LogoutErrorEnvelope };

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
  managers: ReturnType<typeof createHostedManagers>;
  services: ReturnType<typeof createServiceConnections>;
  disconnected: string[];
  skipped: string[];
}): Promise<void> {
  const { home, spaces, managers, services, disconnected, skipped } = opts;
  for (const space of spaces) {
    const dir = join(home, "daemon", spaceSegment(space));
    const artifacts = ["manager-host.json", "manager-cleanup.json", "manager-refusal.json", "service-connect.json", "service-store", "register-request.json", "service-identity.json"];
    const present = artifacts.filter(name => lstatSync(join(dir, name), { throwIfNoEntry: false }));
    const child = managers.hasLiveChild(space);
    const service = hasServiceArtifacts(home, space, services);
    try {
      if (child || present.some(name => name.startsWith("manager-"))) {
        const out = await managers.disconnect(space, { account: true, local: true });
        if (out?.skippedRemoteInstanceId) skipped.push(`${space}: local Manager stopped; its remote registration was not removed`);
      }
      if (service && (await services.disconnect(space)).state !== "disconnected") throw new Error("local service records were not fully removed");
    } catch (error) {
      if ((child && !managers.hasLiveChild(space)) || present.some(name => !existsSync(join(dir, name)))) disconnected.push(space);
      throw new Error(`could not finish disconnecting ${space}`, { cause: error });
    }
    if (child || present.length || service) disconnected.push(space);
  }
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

async function performLocalOnlyLogoutSteps(opts: {
  home: string;
  normalized: string;
  stopAgents: boolean;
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
  const currentFailure = probeCurrentLogoutLocalStateFailure(home, normalized);
  if (!currentFailure) {
    return {
      ok: false,
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        outcome: "refused",
        message: "the local files can now be read; nothing was changed",
        detail: { stateChanged: true },
      },
    };
  }
  let plan: ReturnType<typeof planLocalIdpClear>;
  try { plan = planLocalIdpClear(home, normalized); }
  catch { return localOnlyFailure("Cotal couldn't read this account's saved sign-in without risking other sign-ins.", []); }
  const { session } = plan;
  const sub = session?.sub;
  const disconnectedSpaces: string[] = [];
  const skippedServices: string[] = [];
  let targetSpaces: string[] = [];
  try {
    const verifiedSpaces = await managers.managerSpaces(session && sub ? managerLogin(normalized, sub, session.token) : undefined);
    targetSpaces = [...new Set([...collectLocalOnlyAccountSpaces({ home, normalized, sub, reconciler }), ...verifiedSpaces])];
    if (!stopAgents) {
      const refusal = await checkRunningAgentsForLogout(normalized, targetSpaces, managers);
      if (refusal) return { ok: false, error: refusal };
    }
    await disconnectLocalLogoutSpaces({ home, spaces: targetSpaces, managers, services, disconnected: disconnectedSpaces, skipped: skippedServices });
  } catch {
    return localOnlyFailure("Cotal couldn't finish disconnecting your spaces, so it kept your saved sign-in.", disconnectedSpaces);
  }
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
    try { cleared = plan.clear(); } finally { lock.release(); }
  } catch {
    const prior = [
      serviceStores.length ? "Cotal cleared shared Manager service sign-ins." : "",
      removedRegistrations.length ? `Cotal removed catalog spaces: ${removedRegistrations.join(", ")}.` : "",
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

async function executeLocalOnlyDaemonLogout(opts: {
  home: string;
  normalized: string;
  stopAgents: boolean;
  managers: ReturnType<typeof createHostedManagers>;
  services: ReturnType<typeof createServiceConnections>;
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn">;
  notifyStatusWatchers: () => void;
}): Promise<DaemonLogoutOutcome> {
  const { home, normalized, stopAgents, managers, services, reconciler, account, notifyStatusWatchers } = opts;
  const releaseAccountLogout = await account.beginLogout(normalized);
  try {
    const step = await reconciler.serial(() => performLocalOnlyLogoutSteps({ home, normalized, stopAgents, managers, services, reconciler }));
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

async function finalizeDaemonIdpSignOut(opts: {
  home: string;
  normalized: string;
  local: boolean;
  owner: string | undefined;
  disconnectedSpaces: readonly string[];
  stoppedAgents: readonly LogoutRunningAgent[];
  skippedManagerServices: readonly string[];
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn">;
  notifyStatusWatchers: () => void;
}): Promise<DaemonLogoutOutcome> {
  const { home, normalized, local, owner, disconnectedSpaces, stoppedAgents, skippedManagerServices, reconciler, account, notifyStatusWatchers } = opts;
  try {
    const result = await withScopedCotalHome(home, () => signOutIdpSession({ dir: home, idp: normalized, local }));
    if ("localLogin" in result) account.signedIn();
    else if (result.localLoginCleared) {
      if (owner) reconciler.logoutOwner(owner);
      account.signedIn(normalized);
    }
    notifyStatusWatchers();
    if ("skippedServices" in result) {
      return {
        ok: true,
        result: {
          ...result,
          skippedServices: [...result.skippedServices, ...skippedManagerServices],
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
        if (owner) reconciler.logoutOwner(owner);
        account.signedIn(normalized);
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

export async function runDaemonLogout(opts: {
  home: string;
  idp: string;
  local?: boolean;
  stopAgents?: boolean;
  fixPermissions?: boolean;
  localOnly?: boolean;
  serviceStopped?: boolean;
  managers: ReturnType<typeof createHostedManagers>;
  services: ReturnType<typeof createServiceConnections>;
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn">;
  notifyStatusWatchers: () => void;
}): Promise<DaemonLogoutOutcome> {
  const { home, idp, local = false, stopAgents = false, fixPermissions = false, localOnly = false, serviceStopped = false, managers, services, reconciler, account, notifyStatusWatchers } = opts;
  const normalized = normalizeIdpUrl(idp);
  if (localOnly) {
    return executeLocalOnlyDaemonLogout({ home, normalized, stopAgents, managers, services, reconciler, account, notifyStatusWatchers });
  }

  const releaseAccountLogout = await account.beginLogout(normalized);
  try {
    if (fixPermissions) {
      const repaired = repairLogoutLocalPermissions(home, normalized);
      if (!repaired.ok) return { ok: false, error: repaired.error };
    }
    let session: ReturnType<typeof loadIdpSession>;
    try {
      session = loadIdpSession(home, normalized);
    } catch (error) {
      const classified = classifyLogoutSessionReadError(home, error);
      return { ok: false, error: { code: "SCHEMA_INVALID", outcome: "refused", message: classified.message, detail: classified.detail } };
    }

    let spaces: string[];
    try {
      spaces = targetSpacesForLogout(home, normalized, session?.sub, reconciler, managers, services);
      if (local) spaces = [...new Set([...spaces, ...await managers.managerSpaces(session?.sub ? managerLogin(normalized, session.sub, session.token) : undefined)])];
    } catch (error) {
      if (error instanceof LogoutLocalStateError) {
        return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: error.message, remedy: error.remedy, detail: error.detail } };
      }
      if (error && typeof error === "object" && "code" in error && "message" in error) {
        return { ok: false, error: error as LogoutErrorEnvelope };
      }
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: {
          code: "DEPENDENCY_UNAVAILABLE",
          outcome: "refused",
          message: `could not inspect this computer's space state before sign-out (${msg}); nothing was disconnected or cleared`,
          remedy: `retry \`${logoutRetryCommand(normalized)}\``,
        },
      };
    }
    if (spaces.length > 0 && !stopAgents) {
      const runningError = await checkRunningAgentsForLogout(normalized, spaces, managers);
      if (runningError) return { ok: false, error: runningError };
    }
    const disconnectedSpaces: string[] = [];
    const stoppedAgents: LogoutRunningAgent[] = [];
    const skippedManagerServices: string[] = [];
    if (spaces.length > 0) {
      const disconnectError = await reconciler.serial(() =>
        withScopedCotalHome(home, () => withIdpSessionDir(home, () =>
          disconnectSpacesForLogout(home, normalized, local, serviceStopped, spaces, disconnectedSpaces, stoppedAgents, skippedManagerServices, managers, services))));
      notifyStatusWatchers();
      if (disconnectError) return { ok: false, error: disconnectError };
    }
    const owner = session?.sub ? ownerKeyFor(normalized, session.sub) : undefined;
    return await finalizeDaemonIdpSignOut({ home, normalized, local, owner, disconnectedSpaces, stoppedAgents, skippedManagerServices, reconciler, account, notifyStatusWatchers });
  } finally {
    releaseAccountLogout();
  }
}

async function verifyStoppedDaemonQuiescence(paths: DaemonPaths, daemonHome: string | undefined, retryCmd: string): Promise<LogoutErrorEnvelope | undefined> {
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
    inTransition = preflightInstalledDaemon(paths, daemonHome) && installedDaemonActivity(paths, daemonHome) === "transition";
  } catch {}
  if (inTransition) {
    return {
      code: "DEPENDENCY_UNAVAILABLE",
      outcome: "refused",
      message: "the background service is starting or stopping; sign-out stopped before changing anything",
      remedy: `wait a moment, then retry \`${retryCmd}\``,
    };
  }
  return undefined;
}

async function offlineLogoutManagers(paths: DaemonPaths, home: string, version: string, daemonHome: string | undefined) {
  const { offlineManagerInventory, stopIndependentManager, finishIndependentWithdrawal } = await import("./manager-unit-offline.js");
  const { recordedManagerInvocation } = await import("./manager-unit.js");
  const inventory = await offlineManagerInventory(paths, home);
  const managers = createHostedManagers(home, version, daemonHome);
  let selectedSpaces: Set<string> | undefined;
  return { ...managers,
    hasLiveChild: (space: string) => inventory.some(row => row.space === space) || managers.hasLiveChild(space),
    agents: async () => inventory.map(row => row.agents),
    async managerSpaces(login: { owner: string } | undefined) {
      if (inventory.some(row => !row.target) || (!login && inventory.length)) throw new Error("Cannot verify the retained Managers' sign-ins");
      selectedSpaces = new Set(inventory.filter(row => row.target?.binding.owner === login?.owner).map(row => row.space));
      return [...selectedSpaces];
    },
    async disconnect(space: string, options?: { account?: boolean; local?: boolean }) {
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

async function executeStoppedLocalOnlyLogout(paths: DaemonPaths, home: string, normalized: string, version: string, daemonHome: string | undefined): Promise<DaemonLogoutOutcome> {
  const services = createServiceConnections(home);
  const managers = await offlineLogoutManagers(paths, home, version, daemonHome).catch(() => undefined);
  if (!managers) return localOnlyFailure("Cotal couldn't verify the retained Managers, so it kept your saved sign-in.", []);
  let reconciler: ReturnType<typeof createAccountReconciler> | undefined;
  try {
    try { reconciler = withScopedCotalHome(home, () => createAccountReconciler(home, services, managers)); }
    catch (error) { if (!(error instanceof DamagedAccountSpaceState)) return localOnlyFailure("Cotal couldn't inspect its saved space ownership.", []); }
    const step = await performLocalOnlyLogoutSteps({ home, normalized, stopAgents: true, managers, services, reconciler });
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

function stoppedLocalOnlyLockFailure(path: string): DaemonLogoutOutcome {
  try {
    const folder = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (folder && !folder.isDirectory()) return localOnlyFailure("A file is in the way of the background service's settings folder. Cotal kept your saved sign-in.", []);
  } catch { /* Access was not confirmed. No local state was changed. */ }
  return localOnlyFailure("Cotal couldn't secure the stopped service's settings before sign-out. It kept your saved sign-in.", []);
}

export async function runStoppedDaemonLogout(opts: {
  paths: DaemonPaths;
  home: string;
  daemonHome?: string;
  version?: string;
  idp: string;
  local?: boolean;
  stopAgents?: boolean;
  fixPermissions?: boolean;
  localOnly?: boolean;
}): Promise<DaemonLogoutOutcome> {
  const { paths, home, daemonHome, version = installedGenerationVersion(), idp, local = false, stopAgents = false, fixPermissions = false, localOnly = false } = opts;
  const normalized = normalizeIdpUrl(idp);
  const retryCmd = logoutRetryCommand(normalized);
  if (!fixPermissions && !localOnly) {
    try {
      loadIdpSession(home, normalized);
    } catch (error) {
      const classified = classifyLogoutSessionReadError(home, error);
      return { ok: false, error: { code: "SCHEMA_INVALID", outcome: "refused", message: classified.message, detail: classified.detail } };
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
      const permBlocked = (fixPermissions || localOnly) && (code === "EACCES" || code === "EPERM" || code === "ENOTDIR" || code === "ENOENT");
      if (!permBlocked) {
        const mapped = otherRuntimeRefusal(error, paths, daemonHome);
        if (mapped !== error && mapped instanceof EndpointRefusal) {
          return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: mapped.message, ...(mapped.remedy ? { remedy: mapped.remedy } : {}) } };
        }
        return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "the background service is starting or stopping; sign-out stopped before changing anything", remedy: `wait a moment, then retry \`${retryCmd}\`` } };
      }
      stateDirReady = false;
    }
  }

  try {
    const quiescenceErr = await verifyStoppedDaemonQuiescence(paths, daemonHome, retryCmd);
    if (quiescenceErr) return { ok: false, error: quiescenceErr };
    if (fixPermissions) {
      const repaired = repairLogoutLocalPermissions(home, normalized);
      if (!repaired.ok) return { ok: false, error: repaired.error };
    }
    if (!exclusion) {
      try { ensureStateDir(paths); stateDirReady = true; } catch (error) { if (!localOnly) throw error; }
      if (stateDirReady) {
        try {
          exclusion = excludeLifetime(paths.lock);
        } catch (error) {
          const mapped = otherRuntimeRefusal(error, paths, daemonHome);
          if (mapped !== error && mapped instanceof EndpointRefusal) {
            return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: mapped.message, ...(mapped.remedy ? { remedy: mapped.remedy } : {}) } };
          }
          return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "the background service is starting or stopping; sign-out stopped before changing anything", remedy: `wait a moment, then retry \`${retryCmd}\`` } };
        }
        const recheckErr = await verifyStoppedDaemonQuiescence(paths, daemonHome, retryCmd);
        if (recheckErr) return { ok: false, error: recheckErr };
      }
    }
    if (localOnly) {
      if (!exclusion) return stoppedLocalOnlyLockFailure(paths.lock);
      return await executeStoppedLocalOnlyLogout(paths, home, normalized, version, daemonHome);
    }
    const services = createServiceConnections(home);
    const managers = await offlineLogoutManagers(paths, home, version, daemonHome).catch(() => undefined);
    if (!managers) return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "Cotal couldn't verify the retained Managers, so it kept your saved sign-in." } };
    try {
      const reconciler = withScopedCotalHome(home, () => createAccountReconciler(home, services, managers));
      const offlineAccount: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn"> = {
        beginLogout: async () => () => {},
        signedIn: (signedOutIdp?: string) => { if (signedOutIdp) { try { saveSignedOutIdp(home, signedOutIdp); } catch {} } },
      };
      return await runDaemonLogout({ home, idp: normalized, local, stopAgents, serviceStopped: true, managers, services, reconciler, account: offlineAccount, notifyStatusWatchers: () => {} });
    } finally {
      await managers.close();
      await services.close();
    }
  } finally {
    exclusion?.release();
  }
}
