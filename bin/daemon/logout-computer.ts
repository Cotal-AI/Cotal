/**
 * Computer logout transition:
 * 1. Identify spaces on this computer belonging to the account (`idp`).
 * 2. Check running agents on those spaces; refuse (`AGENTS_RUNNING`) unless `stopAgents` is true.
 * 3. While still signed in, preflight and disconnect each space without disabling its account-computer binding.
 *    If any disconnect cannot finish, stop before ending the session and report what remains.
 * 4. End the session (`signOutIdpSession`) and record the signed-out computer state.
 */
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import {
  clearSharedServiceSessions,
  deleteIdpSpaceCatalog,
  loadIdpSession,
  normalizeIdpUrl,
  retireConversations,
  signOutIdpSession,
  withIdpSessionDir,
  type ConversationCleanupResult,
  type IdpSession,
} from "@cotal-ai/auth";
import {
  acquireLock,
  clearCurrent,
  COTAL_CLOUD_IDP,
  getCurrent,
  isCommandFailure,
  isMeshRegistryError,
  meshFile,
  readMeshRegistry,
  removeCatalogMeshes,
  shellPath,
  spaceFromSegment,
  spaceSegment,
  type MeshEntry,
} from "@cotal-ai/workspace";
import { saveSignedOutIdp, type createAccountComputer } from "./account.js";
import { createAccountReconciler } from "./account-reconcile.js";
import { openVerified } from "./client.js";
import { EndpointRefusal, ensureStateDir, type DaemonPaths } from "./endpoint.js";
import { installedGenerationVersion } from "./generation.js";
import { otherRuntimeRefusal } from "./guidance.js";
import { installedDaemonActivity, preflightInstalledDaemon } from "./install.js";
import { excludeLifetime } from "./lifetime.js";
import { createHostedManagers, HostedManagerRefusal } from "./manager.js";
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
  const candidateSpaces = new Set<string>();
  if (owner) {
    for (const [space, row] of Object.entries(inputs.savedSpaces)) {
      if (row.owner === owner) candidateSpaces.add(space);
    }
    for (const entry of inputs.entries) {
      if (entry.catalogOwner === owner) candidateSpaces.add(entry.space);
    }
  }
  for (const entry of inputs.entries) {
    if (entry.mode === "user" && entry.userAuth?.idp.url && normalizeIdpUrl(entry.userAuth.idp.url) === normalized) {
      candidateSpaces.add(entry.space);
    }
  }
  for (const space of [...candidateSpaces].sort()) {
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
        detail: { stateChanged: true } as unknown as LogoutLocalStateDetail,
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
        message: "local permissions could not be restored before sign-out; nothing was changed",
        detail: { file: current.detail.file, fixFailed: true },
      },
    };
  }
  return { ok: true };
}

function parseSalvagedIdpSession(raw: Record<string, unknown>): IdpSession | undefined {
  if (typeof raw.token !== "string" || !raw.token || typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return undefined;
  return {
    token: raw.token,
    expiresAt: raw.expiresAt,
    ...(typeof raw.sub === "string" && raw.sub ? { sub: raw.sub } : {}),
    ...(typeof raw.label === "string" && raw.label ? { label: raw.label } : {}),
    ...(typeof raw.name === "string" && raw.name ? { name: raw.name } : {}),
  };
}

function salvageDamagedIdpSessionsText(
  rawText: string,
  normalized: string,
): { matchedSession?: IdpSession; matchedSub?: string; retained: Record<string, IdpSession> } {
  const retained: Record<string, IdpSession> = {};
  let matchedSession: IdpSession | undefined;
  let matchedSub: string | undefined;
  const considerEntry = (key: string, val: unknown) => {
    let normKey: string | undefined;
    try { normKey = normalizeIdpUrl(key); } catch { normKey = undefined; }
    if (!normKey || !val || typeof val !== "object" || Array.isArray(val)) return;
    const rec = val as Record<string, unknown>;
    if (normKey === normalized) {
      if (typeof rec.sub === "string" && rec.sub) matchedSub ??= rec.sub;
      matchedSession ??= parseSalvagedIdpSession(rec);
      return;
    }
    if (normKey === key) {
      const intact = parseSalvagedIdpSession(rec);
      if (intact) retained[key] = intact;
    }
  };
  try {
    const parsed = JSON.parse(rawText) as { sessions?: unknown };
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.sessions && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)) {
      for (const [key, val] of Object.entries(parsed.sessions as Record<string, unknown>)) considerEntry(key, val);
      return { ...(matchedSession ? { matchedSession } : {}), ...(matchedSub ? { matchedSub } : {}), retained };
    }
  } catch {
    const re = /("(?:\\.|[^"\\])*")\s*:\s*(\{[^{}]*\})/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(rawText)) !== null) {
      try {
        considerEntry(JSON.parse(m[1]!) as string, JSON.parse(m[2]!));
      } catch {}
    }
  }
  return { ...(matchedSession ? { matchedSession } : {}), ...(matchedSub ? { matchedSub } : {}), retained };
}

function inspectLocalIdpLogin(home: string, normalized: string): { session?: IdpSession; sub?: string } {
  try {
    const loaded = loadIdpSession(home, normalized);
    if (loaded) return { session: loaded, ...(loaded.sub ? { sub: loaded.sub } : {}) };
  } catch {}
  try {
    const rawText = readFileSync(join(home, "idp-sessions.json"), "utf8");
    const salvaged = salvageDamagedIdpSessionsText(rawText, normalized);
    const sub = salvaged.matchedSession?.sub ?? salvaged.matchedSub;
    return { ...(salvaged.matchedSession ? { session: salvaged.matchedSession } : {}), ...(sub ? { sub } : {}) };
  } catch {
    return {};
  }
}

function forceClearLocalIdpLogin(home: string, normalized: string): { cleared: boolean; session?: IdpSession; sub?: string } {
  mkSecretDir(home);
  const lock = acquireLock(resolve(home, "idp-sessions.lock"), { label: "IdP session cache", waitMs: 5000 });
  try {
    const sessionFile = join(home, "idp-sessions.json");
    let rawText: string;
    try {
      rawText = readFileSync(sessionFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { cleared: false };
      throw error;
    }
    const salvaged = salvageDamagedIdpSessionsText(rawText, normalized);
    const sub = salvaged.matchedSession?.sub ?? salvaged.matchedSub;
    if (Object.keys(salvaged.retained).length > 0) {
      writeSecretFileAtomic(sessionFile, JSON.stringify({ ver: 1, sessions: salvaged.retained }, null, 2));
    } else {
      rmSync(sessionFile, { force: true });
    }
    return {
      cleared: true,
      ...(salvaged.matchedSession ? { session: salvaged.matchedSession } : {}),
      ...(sub ? { sub } : {}),
    };
  } finally {
    lock.release();
  }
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
  let hasOwnerSavedRows = false;
  if (owner) {
    for (const [space, row] of Object.entries(savedSpaces)) {
      if (row.owner === owner) {
        hasOwnerSavedRows = true;
        if (row.removedAt === undefined) accountSpaces.add(space);
      }
    }
  }
  for (const entry of entries) {
    if ((owner && entry.catalogOwner === owner)
      || (entry.mode === "user" && entry.userAuth?.idp.url && normalizeIdpUrl(entry.userAuth.idp.url) === normalized)) {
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
  if (owner) {
    for (const space of ownerSpaces) spaces.add(space);
    for (const [space, row] of Object.entries(savedSpaces)) {
      if (row.owner === owner && row.removedAt === undefined) spaces.add(space);
    }
    for (const entry of entries) {
      if (entry.catalogOwner === owner) spaces.add(entry.space);
    }
  }
  for (const entry of entries) {
    if (entry.mode === "user" && entry.userAuth?.idp.url && normalizeIdpUrl(entry.userAuth.idp.url) === normalized) {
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
    if (!space || spaces.has(space)) continue;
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
  const spaces = new Set<string>();
  const foreignSpaces = new Set<string>();
  if (owner && reconciler) {
    try {
      for (const sp of reconciler.spacesForOwner(owner)) spaces.add(sp);
    } catch {}
  }
  try {
    const rawSaved = JSON.parse(readFileSync(join(home, "daemon", "account-spaces.json"), "utf8")) as { spaces?: unknown };
    if (rawSaved && typeof rawSaved === "object" && !Array.isArray(rawSaved) && rawSaved.spaces && typeof rawSaved.spaces === "object" && !Array.isArray(rawSaved.spaces)) {
      for (const [sp, row] of Object.entries(rawSaved.spaces as Record<string, unknown>)) {
        if (!row || typeof row !== "object") continue;
        const rowOwner = (row as { owner?: unknown }).owner;
        if (typeof rowOwner !== "string" || !rowOwner) continue;
        if (owner && rowOwner === owner) spaces.add(sp);
        else if (owner && rowOwner !== owner) foreignSpaces.add(sp);
      }
    }
  } catch {}
  if (owner) {
    try {
      const rawCatalogs = JSON.parse(readFileSync(join(home, "space-catalogs.json"), "utf8")) as { accounts?: Record<string, { snapshot?: { spaces?: unknown } }> };
      const snapSpaces = rawCatalogs?.accounts?.[owner]?.snapshot?.spaces;
      if (Array.isArray(snapSpaces)) {
        for (const item of snapSpaces) {
          const slug = item && typeof item === "object" ? (item as { slug?: unknown }).slug : undefined;
          if (typeof slug === "string" && slug && !foreignSpaces.has(slug)) spaces.add(slug);
        }
      }
    } catch {}
  }
  try {
    const { entries } = withScopedCotalHome(home, () => readMeshRegistry());
    for (const entry of entries) {
      if (owner && entry.catalogOwner && entry.catalogOwner !== owner) {
        foreignSpaces.add(entry.space);
        continue;
      }
      if (owner && entry.catalogOwner === owner) {
        spaces.add(entry.space);
        continue;
      }
      if (entry.mode === "user" && entry.userAuth?.idp.url) {
        let entryIdp: string | undefined;
        try { entryIdp = normalizeIdpUrl(entry.userAuth.idp.url); } catch { entryIdp = undefined; }
        if (entryIdp === normalized && !foreignSpaces.has(entry.space)) spaces.add(entry.space);
      }
    }
  } catch {}
  return [...spaces].sort();
}

function removeCatalogMeshesBestEffort(home: string, owner: string): string[] {
  try {
    return withScopedCotalHome(home, () => removeCatalogMeshes(owner));
  } catch {
    const removed: string[] = [];
    try {
      const { entries } = withScopedCotalHome(home, () => readMeshRegistry());
      for (const entry of entries) {
        if (entry.origin === "catalog" && entry.catalogOwner === owner) {
          try {
            withScopedCotalHome(home, () => {
              rmSync(meshFile(entry.space), { force: true });
              if (getCurrent() === entry.space) clearCurrent();
            });
            removed.push(entry.space);
          } catch {}
        }
      }
    } catch {}
    return removed.sort();
  }
}

async function disconnectAccountSpacesBestEffort(opts: {
  home: string;
  spaces: readonly string[];
  managers?: ReturnType<typeof createHostedManagers>;
  services?: ReturnType<typeof createServiceConnections>;
}): Promise<{ disconnectedSpaces: string[]; skippedManagerServices: string[] }> {
  const { home, spaces, managers, services } = opts;
  const disconnectedSpaces: string[] = [];
  const skippedManagerServices: string[] = [];
  const spaceArtifacts = [
    "manager-host.json",
    "manager-cleanup.json",
    "manager-refusal.json",
    "service-connect.json",
    "service-store",
    "register-request.json",
    "service-identity.json",
  ];
  for (const space of spaces) {
    const spaceDir = join(home, "daemon", spaceSegment(space));
    let hadArtifacts = false;
    try { hadArtifacts = spaceArtifacts.some(name => existsSync(join(spaceDir, name))); } catch {}
    let hadLiveManager = false;
    try { hadLiveManager = Boolean(managers && (managers.hasLiveChild(space) || managers.status(space).state !== "stopped")); } catch {}
    let hadService = false;
    try { hadService = Boolean(services && hasServiceArtifacts(home, space, services)); } catch {}
    let spaceTouched = false;
    if (managers) {
      try {
        const out = await managers.disconnect(space, { account: true, local: true });
        if (out?.skippedRemoteInstanceId) {
          skippedManagerServices.push(`${space}: local Manager stopped; remote registration ${out.skippedRemoteInstanceId} stays at the space authority (--local)`);
        }
        if (hadLiveManager || hadArtifacts) spaceTouched = true;
      } catch {
        for (const name of ["manager-host.json", "manager-cleanup.json", "manager-refusal.json"]) {
          try {
            const p = join(spaceDir, name);
            if (existsSync(p)) { rmSync(p, { force: true }); spaceTouched = true; }
          } catch {}
        }
      }
    }
    if (services && (hadService || hadArtifacts)) {
      try {
        const svc = await services.disconnect(space);
        if (svc.state === "disconnected" && (hadService || (svc.removedRecords?.length ?? 0) > 0)) {
          spaceTouched = true;
        }
      } catch {}
    }
    if (spaceTouched) disconnectedSpaces.push(space);
  }
  return { disconnectedSpaces, skippedManagerServices };
}

function localOnlyLoginClearFailure(disconnectedSpaces: readonly string[]): DaemonLogoutOutcome {
  if (disconnectedSpaces.length > 0) {
    return {
      ok: false,
      error: {
        code: "OPERATION_PARTIAL",
        outcome: "partial",
        message: `disconnected spaces: ${disconnectedSpaces.join(", ")}; local sign-in could not be cleared, so you're still signed in`,
        detail: { file: "session", localOnlyFailed: true, disconnectedSpaces } satisfies LogoutLocalStateDetail,
      },
    };
  }
  return {
    ok: false,
    error: {
      code: "DEPENDENCY_UNAVAILABLE",
      outcome: "refused",
      message: "local sign-in could not be cleared; nothing was changed",
      detail: { file: "session", localOnlyFailed: true } satisfies LogoutLocalStateDetail,
    },
  };
}

async function performLocalOnlyLogoutSteps(opts: {
  home: string;
  normalized: string;
  managers?: ReturnType<typeof createHostedManagers>;
  services?: ReturnType<typeof createServiceConnections>;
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
  const { home, normalized, managers, services, reconciler } = opts;
  const currentFailure = probeCurrentLogoutLocalStateFailure(home, normalized);
  if (!currentFailure) {
    return {
      ok: false,
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        outcome: "refused",
        message: "the local files can now be read; nothing was changed",
        detail: { stateChanged: true } as unknown as LogoutLocalStateDetail,
      },
    };
  }
  const initialLogin = inspectLocalIdpLogin(home, normalized);
  let session = initialLogin.session;
  let sub = initialLogin.sub;
  const targetSpaces = collectLocalOnlyAccountSpaces({ home, normalized, sub, reconciler });
  const disconnectRun = () => disconnectAccountSpacesBestEffort({ home, spaces: targetSpaces, managers, services });
  const { disconnectedSpaces, skippedManagerServices } = reconciler
    ? await reconciler.serial(disconnectRun)
    : await disconnectRun();
  let conversations: ConversationCleanupResult = {};
  if (session) {
    try { conversations = await withScopedCotalHome(home, () => retireConversations(home, normalized, session!)); } catch {}
  }
  const skippedServices: string[] = [];
  if (session) {
    try { withScopedCotalHome(home, () => clearSharedServiceSessions(home, normalized, session!, skippedServices)); } catch {}
  }
  skippedServices.push(...skippedManagerServices);
  let cleared: boolean;
  try {
    const out = forceClearLocalIdpLogin(home, normalized);
    cleared = out.cleared;
    session ??= out.session;
    sub ??= out.sub;
  } catch {
    return localOnlyLoginClearFailure(disconnectedSpaces) as { ok: false; error: LogoutErrorEnvelope };
  }
  const owner = sub ? ownerKeyFor(normalized, sub) : undefined;
  let removedRegistrations: string[] = [];
  if (owner) {
    try { deleteIdpSpaceCatalog(home, normalized, sub!); } catch {}
    removedRegistrations = removeCatalogMeshesBestEffort(home, owner);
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
  managers: ReturnType<typeof createHostedManagers>;
  services: ReturnType<typeof createServiceConnections>;
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn">;
  notifyStatusWatchers: () => void;
}): Promise<DaemonLogoutOutcome> {
  const { home, normalized, managers, services, reconciler, account, notifyStatusWatchers } = opts;
  const releaseAccountLogout = await account.beginLogout(normalized);
  try {
    const step = await performLocalOnlyLogoutSteps({ home, normalized, managers, services, reconciler });
    if (!step.ok) {
      if (step.error.detail?.disconnectedSpaces) notifyStatusWatchers();
      return step;
    }
    if (step.cleared && step.owner) { try { reconciler.logoutOwner(step.owner); } catch {} }
    try { account.signedIn(step.cleared ? normalized : undefined); } catch { account.signedIn(undefined); }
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
    if ("localLoginCleared" in result && owner) reconciler.logoutOwner(owner);
    account.signedIn("localLoginCleared" in result ? normalized : undefined);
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
    return executeLocalOnlyDaemonLogout({ home, normalized, managers, services, reconciler, account, notifyStatusWatchers });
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

async function executeStoppedLocalOnlyLogout(home: string, normalized: string, version: string, daemonHome: string | undefined): Promise<DaemonLogoutOutcome> {
  let services: ReturnType<typeof createServiceConnections> | undefined;
  let managers: ReturnType<typeof createHostedManagers> | undefined;
  let reconciler: ReturnType<typeof createAccountReconciler> | undefined;
  try {
    try { services = createServiceConnections(home); } catch {}
    try { managers = createHostedManagers(home, version, daemonHome); } catch {}
    if (services && managers) {
      try { reconciler = withScopedCotalHome(home, () => createAccountReconciler(home, services!, managers!)); } catch {}
    }
    const step = await performLocalOnlyLogoutSteps({ home, normalized, managers, services, reconciler });
    if (!step.ok) return step;
    if (step.cleared && step.owner && reconciler) { try { reconciler.logoutOwner(step.owner); } catch {} }
    if (step.cleared) { try { saveSignedOutIdp(home, normalized); } catch {} }
    return localOnlyLogoutResult(step);
  } finally {
    await managers?.close().catch(() => {});
    await services?.close().catch(() => {});
  }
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
    if (localOnly) return await executeStoppedLocalOnlyLogout(home, normalized, version, daemonHome);
    const services = createServiceConnections(home);
    const managers = createHostedManagers(home, version, daemonHome);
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
