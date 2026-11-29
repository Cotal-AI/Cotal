/**
 * Computer logout transition:
 * 1. Identify spaces on this computer belonging to the account (`idp`).
 * 2. Check running agents on those spaces; refuse (`AGENTS_RUNNING`) unless `stopAgents` is true.
 * 3. While still signed in, preflight and disconnect each space without disabling its account-computer binding.
 *    If any disconnect cannot finish, stop before ending the session and report what remains.
 * 4. End the session (`signOutIdpSession`) and record the signed-out computer state.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { deleteIdpSpaceCatalog, loadIdpSession, normalizeIdpUrl, signOutIdpSession, withIdpSessionDir } from "@cotal-ai/auth";
import {
  acquireLock,
  COTAL_CLOUD_IDP,
  isCommandFailure,
  isMeshRegistryError,
  readMeshRegistry,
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
import { readManagerCleanup } from "./manager-cleanup.js";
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
  readonly fixFailed?: true;
};

export class LogoutLocalStateError extends Error {
  constructor(
    override readonly message: string,
    readonly remedy: string,
    readonly detail: LogoutLocalStateDetail,
  ) {
    super(message);
    this.name = "LogoutLocalStateError";
  }
}

type SavedAccountSpaceMap = Record<string, { owner: string; id: string; removedAt?: number }>;

function logoutRetryCommand(normalized: string): string {
  return normalized === COTAL_CLOUD_IDP ? "cotal logout" : `cotal logout --idp ${normalized}`;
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
} {
  const sessionFile = join(home, "idp-sessions.json");
  const code = (error as NodeJS.ErrnoException)?.code;
  let perm = code === "EACCES" || code === "EPERM";
  if (!perm) {
    try {
      readFileSync(sessionFile, "utf8");
    } catch (probeError) {
      const probeCode = (probeError as NodeJS.ErrnoException).code;
      if (probeCode === "EACCES" || probeCode === "EPERM") perm = true;
    }
  }
  return {
    message: "the cached login could not be read; nothing was cleared",
    detail: { file: "session", fix: perm ? "permissions" : "damaged" },
  };
}

function fixOwnedEntryMode(targetPath: string, addBits: number): boolean {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(targetPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (st.isSymbolicLink()) return false;
  if (process.platform !== "win32" && typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
  try {
    chmodSync(targetPath, (st.mode & 0o777) | addBits);
    return true;
  } catch {
    return false;
  }
}

export function repairLogoutLocalPermissions(home: string, idp: string): { ok: true } | { ok: false; detail: LogoutLocalStateDetail } {
  const normalized = normalizeIdpUrl(idp);
  if (!fixOwnedEntryMode(home, 0o700)) return { ok: false, detail: { file: "session", fixFailed: true } };
  const sessionFile = join(home, "idp-sessions.json");
  if (!fixOwnedEntryMode(sessionFile, 0o600)) return { ok: false, detail: { file: "session", fixFailed: true } };
  try {
    loadIdpSession(home, normalized);
  } catch (error) {
    const classified = classifyLogoutSessionReadError(home, error);
    if (classified.detail.fix === "permissions") return { ok: false, detail: { file: "session", fixFailed: true } };
  }

  const daemonRoot = join(home, "daemon");
  if (!fixOwnedEntryMode(daemonRoot, 0o700)) return { ok: false, detail: { file: "daemon", fixFailed: true } };
  try {
    assertLogoutDaemonDirectoryReadable(home, normalized);
  } catch (error) {
    if (error instanceof LogoutLocalStateError && error.detail.fix === "permissions") {
      return { ok: false, detail: { file: "daemon", fixFailed: true } };
    }
  }

  const savedFile = join(daemonRoot, "account-spaces.json");
  if (!fixOwnedEntryMode(savedFile, 0o600)) return { ok: false, detail: { file: "account-spaces", fixFailed: true } };

  const meshesDir = join(home, "meshes");
  if (!fixOwnedEntryMode(meshesDir, 0o700)) return { ok: false, detail: { file: "meshes", fixFailed: true } };
  try {
    for (const name of readdirSync(meshesDir)) {
      if (!fixOwnedEntryMode(join(meshesDir, name), 0o600)) return { ok: false, detail: { file: "meshes", fixFailed: true } };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") {
      return { ok: false, detail: { file: "meshes", fixFailed: true } };
    }
  }

  try {
    readLogoutLocalInputs(home, normalized);
  } catch (error) {
    if (error instanceof LogoutLocalStateError && error.detail.fix === "permissions") {
      return { ok: false, detail: { file: error.detail.file, fixFailed: true } };
    }
  }
  return { ok: true };
}

function forceClearLocalIdpLogin(home: string, normalized: string): { cleared: boolean; sub?: string } {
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
    let sub: string | undefined;
    const retained: Record<string, { token: string; expiresAt: number; sub?: string; label?: string; name?: string }> = {};
    try {
      const parsed = JSON.parse(rawText) as { sessions?: unknown };
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.sessions && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)) {
        for (const [key, val] of Object.entries(parsed.sessions as Record<string, unknown>)) {
          let normKey: string | undefined;
          try { normKey = normalizeIdpUrl(key); } catch { normKey = undefined; }
          if (normKey === normalized) {
            if (val && typeof val === "object" && typeof (val as { sub?: unknown }).sub === "string" && (val as { sub: string }).sub) {
              sub = (val as { sub: string }).sub;
            }
            continue;
          }
          if (normKey === key && val && typeof val === "object" && !Array.isArray(val)) {
            const s = val as Record<string, unknown>;
            if (typeof s.token === "string" && s.token && typeof s.expiresAt === "number" && Number.isFinite(s.expiresAt)) {
              retained[key] = {
                token: s.token,
                expiresAt: s.expiresAt,
                ...(typeof s.sub === "string" && s.sub ? { sub: s.sub } : {}),
                ...(typeof s.label === "string" && s.label ? { label: s.label } : {}),
                ...(typeof s.name === "string" && s.name ? { name: s.name } : {}),
              };
            }
          }
        }
      }
    } catch {
      // Whole file is corrupt JSON; rewrite with only intact entries (none) without moving or creating .bak.
    }
    if (Object.keys(retained).length > 0) {
      writeSecretFileAtomic(sessionFile, JSON.stringify({ ver: 1, sessions: retained }, null, 2));
    } else {
      rmSync(sessionFile, { force: true });
    }
    if (sub) {
      try { deleteIdpSpaceCatalog(home, normalized, sub); } catch {}
    }
    return { cleared: true, ...(sub ? { sub } : {}) };
  } finally {
    lock.release();
  }
}

function localOnlyLogoutResult(cleared: boolean, disconnectedSpaces: readonly string[]): { ok: true; result: LogoutResult } {
  if (!cleared) {
    return {
      ok: true,
      result: { kind: "logout", localLogin: "absent", serverRevoked: null, ...(disconnectedSpaces.length ? { disconnectedSpaces } : {}) },
    };
  }
  return {
    ok: true,
    result: {
      kind: "logout",
      serverRevoked: false,
      localLoginCleared: true,
      removedRegistrations: [],
      skippedServices: [],
      ...(disconnectedSpaces.length ? { disconnectedSpaces } : {}),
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
      );
    }
    throw new LogoutLocalStateError(
      `this computer's daemon directory at ${daemonRoot} could not be read before sign-out; nothing was disconnected or cleared`,
      `run \`chmod u+rwx ${shellPath(daemonRoot)}\`, then retry \`${retryCmd}\``,
      { file: "daemon", fix: "permissions" },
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
      );
    }
    savedSpaces = raw.spaces as SavedAccountSpaceMap;
  }

  let entries: MeshEntry[];
  let unusable: ReturnType<typeof readMeshRegistry>["unusable"];
  try {
    ({ entries, unusable } = readMeshRegistry());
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

function targetSpacesForLogout(
  home: string,
  idp: string,
  sub: string | undefined,
  reconciler: ReturnType<typeof createAccountReconciler>,
  managers: ReturnType<typeof createHostedManagers>,
  services: ReturnType<typeof createServiceConnections>,
): string[] {
  const { normalized, savedSpaces, entries } = readLogoutLocalInputs(home, idp);
  const spaces = new Set<string>();
  const bySpace = new Map(entries.map(entry => [entry.space, entry]));
  if (sub) {
    const owner = ownerKeyFor(normalized, sub);
    for (const space of reconciler.spacesForOwner(owner)) spaces.add(space);
    for (const [space, row] of Object.entries(savedSpaces)) {
      if (row.owner === owner && row.removedAt === undefined) spaces.add(space);
    }
    for (const entry of entries) {
      if (entry.catalogOwner === owner) spaces.add(entry.space);
    }
  }
  for (const entry of entries) {
    if (entry.mode === "user" && entry.userAuth?.idp.url && normalizeIdpUrl(entry.userAuth.idp.url) === normalized) {
      const m = managers.status(entry.space);
      if (m.state !== "stopped" || m.registrationCleanup !== undefined || hasServiceArtifacts(home, entry.space, services)) {
        spaces.add(entry.space);
      }
    }
  }
  for (const m of managers.all()) {
    if (spaces.has(m.space)) continue;
    const entry = bySpace.get(m.space);
    if (entry?.mode === "user" && entry.userAuth?.idp.url && normalizeIdpUrl(entry.userAuth.idp.url) === normalized) {
      spaces.add(m.space);
      continue;
    }
    const cleanup = readManagerCleanup(home, m.space);
    if (cleanup && !entry && sub && reconciler.spacesForOwner(ownerKeyFor(normalized, sub)).includes(m.space)) {
      spaces.add(m.space);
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

async function disconnectSpacesForLogout(
  home: string,
  local: boolean,
  spaces: readonly string[],
  disconnectedSpaces: string[],
  stoppedAgents: LogoutRunningAgent[],
  skippedManagerServices: string[],
  managers: ReturnType<typeof createHostedManagers>,
  services: ReturnType<typeof createServiceConnections>,
): Promise<LogoutErrorEnvelope | undefined> {
  const preAgents = await runningAgentsBySpace(spaces, managers);
  for (const space of spaces) {
    try {
      await managers.preflightDisconnect(space, { local });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const remedy = error instanceof HostedManagerRefusal ? error.remedy : undefined;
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
    const hadManager = managers.status(space).state !== "stopped" || readManagerCleanup(home, space) !== undefined
      || existsSync(join(home, "daemon", spaceSegment(space), "manager-host.json"));
    const hadService = hasServiceArtifacts(home, space, services);
    const spaceAgents = preAgents.get(space) ?? [];
    let mgrOut: Awaited<ReturnType<typeof managers.disconnect>>;
    try {
      mgrOut = await managers.disconnect(space, { account: true, local });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const remedy = error instanceof HostedManagerRefusal ? error.remedy : undefined;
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
      return {
        code: "MANAGER_UNAVAILABLE",
        outcome: "refused",
        message: `disconnecting ${space} left Manager cleanup ${afterManager.registrationCleanup ?? afterManager.state}. Sign-out stopped (${remainNote()})`,
        ...(afterManager.next ? { remedy: afterManager.next } : {}),
        detail: { failedSpace: space, stillConnectedSpaces: [...remaining], stoppedAgents, rawReason: stripCommandLine(raw) },
      };
    }
    if (hadService) {
      const svc = await services.disconnect(space);
      if (svc.state !== "disconnected") {
        const remedy = svc.remedy ?? `repair local permissions and run \`cotal daemon service-disconnect --space ${space}\`, then retry \`cotal logout\``;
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
    let sub: string | undefined;
    try { sub = loadIdpSession(home, normalized)?.sub; } catch {}
    const disconnectedSpaces: string[] = [];
    let knownManagers: ReturnType<typeof managers.all> = [];
    try { knownManagers = managers.all(); } catch {}
    for (const m of knownManagers) {
      try { await managers.disconnect(m.space, { account: true, local: true }); disconnectedSpaces.push(m.space); } catch {}
      try { await services.disconnect(m.space); } catch {}
    }
    let cleared: boolean;
    try {
      const out = forceClearLocalIdpLogin(home, normalized);
      cleared = out.cleared;
      sub ??= out.sub;
    } catch (error) {
      const classified = classifyLogoutSessionReadError(home, error);
      return {
        ok: false,
        error: {
          code: classified.detail.fix === "permissions" ? "DEPENDENCY_UNAVAILABLE" : "SCHEMA_INVALID",
          outcome: "refused",
          message: classified.message,
          detail: classified.detail,
        },
      };
    }
    const owner = sub ? ownerKeyFor(normalized, sub) : undefined;
    if (cleared && owner) { try { reconciler.logoutOwner(owner); } catch {} }
    try { account.signedIn(cleared ? normalized : undefined); } catch { account.signedIn(undefined); }
    notifyStatusWatchers();
    return localOnlyLogoutResult(cleared, disconnectedSpaces);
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
    const result = await signOutIdpSession({ dir: home, idp: normalized, local });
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
  managers: ReturnType<typeof createHostedManagers>;
  services: ReturnType<typeof createServiceConnections>;
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn">;
  notifyStatusWatchers: () => void;
}): Promise<DaemonLogoutOutcome> {
  const { home, idp, local = false, stopAgents = false, fixPermissions = false, localOnly = false, managers, services, reconciler, account, notifyStatusWatchers } = opts;
  const normalized = normalizeIdpUrl(idp);
  if (fixPermissions) {
    const repaired = repairLogoutLocalPermissions(home, normalized);
    if (!repaired.ok) {
      return {
        ok: false,
        error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "local permissions could not be restored before sign-out; nothing was cleared", detail: repaired.detail },
      };
    }
  }
  if (localOnly) {
    return executeLocalOnlyDaemonLogout({ home, normalized, managers, services, reconciler, account, notifyStatusWatchers });
  }

  let session: ReturnType<typeof loadIdpSession>;
  try {
    session = loadIdpSession(home, normalized);
  } catch (error) {
    const classified = classifyLogoutSessionReadError(home, error);
    return { ok: false, error: { code: "SCHEMA_INVALID", outcome: "refused", message: classified.message, detail: classified.detail } };
  }

  const releaseAccountLogout = await account.beginLogout(normalized);
  try {
    let spaces: string[];
    try {
      spaces = targetSpacesForLogout(home, normalized, session?.sub, reconciler, managers, services);
    } catch (error) {
      if (error instanceof LogoutLocalStateError) {
        return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: error.message, remedy: error.remedy, detail: error.detail } };
      }
      const daemonRoot = join(home, "daemon");
      return {
        ok: false,
        error: {
          code: "DEPENDENCY_UNAVAILABLE",
          outcome: "refused",
          message: `this computer's daemon directory at ${daemonRoot} could not be read before sign-out; nothing was disconnected or cleared`,
          remedy: `run \`chmod u+rwx ${shellPath(daemonRoot)}\`, then retry \`${logoutRetryCommand(normalized)}\``,
          detail: { file: "daemon", fix: "permissions" },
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
        withIdpSessionDir(home, () => disconnectSpacesForLogout(home, local, spaces, disconnectedSpaces, stoppedAgents, skippedManagerServices, managers, services)));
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
  const disconnectedSpaces: string[] = [];
  let services: ReturnType<typeof createServiceConnections> | undefined;
  let managers: ReturnType<typeof createHostedManagers> | undefined;
  try {
    try { services = createServiceConnections(home); } catch {}
    try { managers = createHostedManagers(home, version, daemonHome); } catch {}
    let knownManagers: ReturnType<NonNullable<typeof managers>["all"]> = [];
    try { knownManagers = managers?.all() ?? []; } catch {}
    for (const m of knownManagers) {
      try { await managers!.disconnect(m.space, { account: true, local: true }); disconnectedSpaces.push(m.space); } catch {}
      try { await services?.disconnect(m.space); } catch {}
    }
    let cleared: boolean;
    try {
      cleared = forceClearLocalIdpLogin(home, normalized).cleared;
    } catch (error) {
      const classified = classifyLogoutSessionReadError(home, error);
      return {
        ok: false,
        error: {
          code: classified.detail.fix === "permissions" ? "DEPENDENCY_UNAVAILABLE" : "SCHEMA_INVALID",
          outcome: "refused",
          message: classified.message,
          detail: classified.detail,
        },
      };
    }
    if (cleared) { try { saveSignedOutIdp(home, normalized); } catch {} }
    return localOnlyLogoutResult(cleared, disconnectedSpaces);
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
  if (fixPermissions) {
    const repaired = repairLogoutLocalPermissions(home, normalized);
    if (!repaired.ok) {
      return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "local permissions could not be restored before sign-out; nothing was cleared", detail: repaired.detail } };
    }
  }
  if (!localOnly) {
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
  try { ensureStateDir(paths); stateDirReady = true; } catch (error) { if (!localOnly) throw error; }
  let exclusion: ReturnType<typeof excludeLifetime> | undefined;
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
  }

  try {
    if (stateDirReady) {
      const quiescenceErr = await verifyStoppedDaemonQuiescence(paths, daemonHome, retryCmd);
      if (quiescenceErr) return { ok: false, error: quiescenceErr };
    }
    if (localOnly) return await executeStoppedLocalOnlyLogout(home, normalized, version, daemonHome);
    const services = createServiceConnections(home);
    const managers = createHostedManagers(home, version, daemonHome);
    try {
      const reconciler = createAccountReconciler(home, services, managers);
      const offlineAccount: Pick<ReturnType<typeof createAccountComputer>, "beginLogout" | "signedIn"> = {
        beginLogout: async () => () => {},
        signedIn: (signedOutIdp?: string) => { if (signedOutIdp) { try { saveSignedOutIdp(home, signedOutIdp); } catch {} } },
      };
      return await runDaemonLogout({ home, idp: normalized, local, stopAgents, managers, services, reconciler, account: offlineAccount, notifyStatusWatchers: () => {} });
    } finally {
      await managers.close();
      await services.close();
    }
  } finally {
    exclusion?.release();
  }
}
