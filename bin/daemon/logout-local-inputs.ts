import { lstatSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { normalizeIdpUrl } from "@cotal-ai/auth/provider";
import { COTAL_CLOUD_IDP, isMeshRegistryError, readMeshRegistry, shellPath, type MeshEntry } from "@cotal-ai/workspace";
import { accessDenied, sessionAccessBlock, type AccessBlock } from "./logout-entry-permissions.js";
import type { LogoutLocalStateDetail } from "./logout-computer.js";

export function logoutRetryCommand(normalized: string): string {
  return normalized === COTAL_CLOUD_IDP ? "cotal logout" : `cotal logout --idp ${normalized}`;
}

export class LogoutLocalStateError extends Error {
  constructor(
    override readonly message: string,
    readonly remedy: string,
    readonly detail: LogoutLocalStateDetail,
    readonly targetPath?: string,
    readonly blocked?: AccessBlock[],
  ) {
    super(message);
    this.name = "LogoutLocalStateError";
  }
}

type SavedAccountSpaceMap = Record<string, { owner: string; id: string; removedAt?: number }>;

export function withScopedCotalHome<T>(home: string, fn: () => T): T {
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
  readonly detail: LogoutLocalStateDetail;
  readonly blocked?: AccessBlock;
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
    ...(perm ? { blocked: sessionAccessBlock(home, sessionFile) } : {}),
  };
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
      accessDenied(error) ? [{ path: daemonRoot, folder: true, bits: 0o700 }] : undefined,
    );
  }
}

export function readLogoutLocalInputs(home: string, idp: string, blocked?: AccessBlock[]): {
  readonly normalized: string;
  readonly daemonEntries: readonly string[];
  readonly savedSpaces: SavedAccountSpaceMap;
  readonly entries: readonly MeshEntry[];
} {
  const normalized = normalizeIdpUrl(idp);
  const retryCmd = logoutRetryCommand(normalized);
  let daemonEntries: readonly string[];
  try { daemonEntries = assertLogoutDaemonDirectoryReadable(home, normalized); }
  catch (error) {
    if (!blocked || !(error instanceof LogoutLocalStateError) || !error.blocked) throw error;
    blocked.push(...error.blocked);
    daemonEntries = [];
  }
  const savedFile = join(home, "daemon", "account-spaces.json");
  let savedSpaces: SavedAccountSpaceMap = {};
  if (!blocked?.some(row => row.path === join(home, "daemon")) && existsSync(savedFile)) {
    let text: string | undefined;
    try {
      text = readFileSync(savedFile, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const perm = code === "EACCES" || code === "EPERM";
      const backup = perm ? undefined : unusedBackupPath(savedFile);
      const remedy = perm
        ? `run \`chmod u+r ${shellPath(savedFile)}\`, then retry \`${retryCmd}\``
        : `move ${savedFile} aside with \`mv ${shellPath(savedFile)} ${shellPath(backup!)}\` (or restore it from backup), then retry \`${retryCmd}\``;
      const access = perm ? [{ path: savedFile, folder: false, bits: 0o400 }] : undefined;
      if (blocked && access) blocked.push(...access);
      else throw new LogoutLocalStateError(
        `this computer's saved space state at ${savedFile} could not be read before sign-out; nothing was disconnected or cleared`,
        remedy,
        { file: "account-spaces", fix: perm ? "permissions" : "damaged" },
        savedFile,
        access,
      );
    }
    if (text !== undefined) {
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
      perm ? [{ path: meshPath, folder: resolve(meshPath) === resolve(home, "meshes"), bits: resolve(meshPath) === resolve(home, "meshes") ? 0o500 : 0o400 }] : undefined,
    );
  }
  if (unusable.length > 0) {
    const first = unusable[0]!;
    const allPermission = unusable.every(u => u.refusal === "PERMISSION_DENIED");
    const access = allPermission ? unusable.map(row => ({ path: row.file, folder: false, bits: 0o400 })) : undefined;
    if (blocked && access) { blocked.push(...access); return { normalized, daemonEntries, savedSpaces, entries }; }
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
      access,
    );
  }

  return { normalized, daemonEntries, savedSpaces, entries };
}
