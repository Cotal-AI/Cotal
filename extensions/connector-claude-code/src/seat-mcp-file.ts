/**
 * The seat-owned MCP file of a Claude Code seat Cotal launches (SPEC 13.22, revision 17): the one
 * place a saved `mcp-change` writes. It lives in the seat's private store, which belongs to its
 * lifecycle and is removed with it, so a change never reaches the person's own Claude config, another
 * seat, or a later seat of the same name.
 *
 * The file is a regular file at 0600 in a 0700 folder, opened without following links and read up to
 * a size cap. Only Cotal writes it, through a temporary file in the same folder and a rename, under a
 * per-seat lock, after it checks the file has not changed since it was read. The launch passes it with
 * `--mcp-config`; it never reads it as operator declarations, never pulls a variable in for it, and
 * `cotal setup` never reads it. A reference in it names a variable of the seat's approved `spawn.env`.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { acquireLock } from "@cotal-ai/core/advisory-lock";
import { mkSecretDir, writeSecretFile } from "@cotal-ai/core/secret-fs";
import { seatStoreDir } from "@cotal-ai/core/seat-store";

/** The env name that carries the seat file's path into the seat. */
export const SEAT_MCP_FILE_ENV = "COTAL_CLAUDE_SEAT_MCP";
/** Set to `1` when the seat was launched with exclusive MCP and therefore has no seat file. */
export const SEAT_MCP_EXCLUSIVE_ENV = "COTAL_CLAUDE_SEAT_MCP_EXCLUSIVE";
/** The env name that carries the seat's approved `spawn.env` names, as a JSON array. */
export const SEAT_MCP_REFS_ENV = "COTAL_CLAUDE_SEAT_MCP_REFS";
/** The seat file is at most this many bytes. */
export const SEAT_MCP_FILE_MAX_BYTES = 256 * 1024;
const FILE_NAME = "claude-mcp.json";

/** The seat file's path under the seat's private store, or undefined when the launch has none. */
export function seatMcpPath(workspaceRoot: string | undefined, lifecycleUid: string | undefined): string | undefined {
  if (!workspaceRoot || !lifecycleUid) return undefined;
  return join(seatStoreDir(workspaceRoot, lifecycleUid), FILE_NAME);
}

/** What the file holds now: its servers and the digest of its bytes. A missing file is empty. */
export interface SeatMcpSnapshot { readonly servers: Record<string, Record<string, unknown>>; readonly digest: string }

/** Read the file without following a link, refusing anything but a regular file this size or less. */
export function readSeatMcp(path: string): SeatMcpSnapshot {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { servers: {}, digest: "absent" };
    throw new Error("the seat's MCP file cannot be opened");
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("the seat's MCP file is not a regular file");
    if (info.size > SEAT_MCP_FILE_MAX_BYTES) throw new Error("the seat's MCP file is over its size cap");
    const buf = Buffer.alloc(info.size);
    let read = 0;
    while (read < info.size) {
      const n = readSync(fd, buf, read, info.size - read, read);
      if (n === 0) break;
      read += n;
    }
    const bytes = buf.subarray(0, read);
    const parsed = JSON.parse(bytes.toString("utf8")) as { mcpServers?: unknown };
    const servers = parsed?.mcpServers;
    if (typeof servers !== "object" || servers === null || Array.isArray(servers)) throw new Error("the seat's MCP file has no server map");
    return { servers: servers as SeatMcpSnapshot["servers"], digest: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    closeSync(fd);
  }
}

/** Whether the folder and the file are private: a 0700 folder and a 0600 regular file this user owns. */
export function seatMcpPrivate(path: string): boolean {
  if (process.platform === "win32") return true;
  const uid = process.getuid?.();
  const dir = statSync(join(path, ".."));
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || (uid !== undefined && dir.uid !== uid)) return false;
  const file = lstatSync(path);
  return file.isFile() && (file.mode & 0o077) === 0 && (uid === undefined || file.uid === uid);
}

/**
 * Change one entry of the seat file: set `name` to `entry`, or remove it when `entry` is undefined.
 * `check` runs on the snapshot read under the lock and may refuse. The file is written to a temporary
 * file in the same folder; then the snapshot is read again and the write is refused when it changed
 * (`busy`), `fence` runs, and the rename publishes it. Answers the snapshot read back after the rename.
 */
export function writeSeatMcp(path: string, name: string, entry: Record<string, unknown> | undefined,
  check: (before: SeatMcpSnapshot) => void, fence: () => void, busy: () => Error): SeatMcpSnapshot {
  const dir = join(path, "..");
  mkSecretDir(dir);
  const lock = acquireLock(`${path}.lock`, { waitMs: 2_000, label: "the seat's MCP file" });
  const temp = join(dir, `.${FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const before = readSeatMcp(path);
    check(before);
    const servers = { ...before.servers };
    if (entry === undefined) delete servers[name];
    else servers[name] = entry;
    writeSecretFile(temp, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
    if (readSeatMcp(path).digest !== before.digest) throw busy();
    fence();
    renameSync(temp, path);
    return readSeatMcp(path);
  } finally {
    rmSync(temp, { force: true });
    lock.release();
  }
}

const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** What a launch adds for the seat file: the file, created empty when it is missing, the env that
 *  names it and the references it may hold to the seat, and the `--mcp-config` value. A launch with no
 *  lifecycle or workspace keeps no seat file. An exclusive launch (only the servers the launch names)
 *  passes none either, and its env says so, so the seat names that reason. The references are the
 *  approved `spawn.env` names; nothing is read from the file. */
export function prepareSeatMcp(workspaceRoot: string | undefined, lifecycleUid: string | undefined, envAllow: readonly string[] = [], exclusive = false):
  { path?: string; env: Record<string, string> } | undefined {
  if (exclusive) return { env: { [SEAT_MCP_EXCLUSIVE_ENV]: "1" } };
  const path = seatMcpPath(workspaceRoot, lifecycleUid);
  if (!path) return undefined;
  mkSecretDir(join(path, ".."));
  if (readSeatMcp(path).digest === "absent") writeSecretFile(path, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
  const refs = [...new Set(envAllow.filter((n) => REF_NAME.test(n) && !n.toUpperCase().startsWith("COTAL_")))];
  return { path, env: { [SEAT_MCP_FILE_ENV]: path, [SEAT_MCP_REFS_ENV]: JSON.stringify(refs) } };
}

/** Why a seat with this env has no seat file, as fixed text for a locked cell, or undefined. */
export function seatMcpAbsence(env: NodeJS.ProcessEnv): string | undefined {
  if (env[SEAT_MCP_FILE_ENV]?.trim()) return undefined;
  return env[SEAT_MCP_EXCLUSIVE_ENV] === "1"
    ? "This seat runs only the MCP servers its launch names (exclusive MCP), so saved servers are not offered"
    : "This Claude Code was not launched by Cotal, so it has no seat file for saved servers";
}

/** The seat file and its allowed references as the seat reads them from its env, or undefined. */
export function seatMcpFromEnv(env: NodeJS.ProcessEnv): { path: string; refs: ReadonlySet<string> } | undefined {
  const path = env[SEAT_MCP_FILE_ENV]?.trim();
  if (!path) return undefined;
  let refs: unknown;
  try { refs = JSON.parse(env[SEAT_MCP_REFS_ENV] ?? "[]"); } catch { refs = []; }
  const names = Array.isArray(refs) ? refs.filter((n): n is string => typeof n === "string" && REF_NAME.test(n)) : [];
  return { path, refs: new Set(names) };
}
