import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PREFIX_BYTES = 64 * 1024;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
export const MAX_CLAUDE_FORK_BYTES = 4 * MAX_SNAPSHOT_BYTES;
const MAX_PLAIN_PROJECT_KEY = 200;

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const digest = (fields: readonly string[]): string => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const fileIdentity = (info: BigIntStats): string => [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join(":");
const recordRevision = (store: ClaudeLocalStore, cwd: string, sessionId: string, stamp: string): string => digest([store.identity, cwd, sessionId, stamp]);
const openRecordFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

export function isClaudeSessionId(id: unknown): id is string {
  return typeof id === "string" && SESSION_ID.test(id);
}

/** The initial adapter only qualifies the ordinary local project layout. Check the actual
 * child environment, since an MCP declaration can forward additional environment names. */
export function hasClaudeProjectOverride(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CLAUDE_CODE_PROJECT_DIR_NAME || env.CLAUDE_ENV_FILE);
}

export interface ClaudeLocalStore {
  readonly identity: string;
  readonly project: string;
  readonly initialized: boolean;
}

/** A picker destination may be written only inside a project directory the host user controls. */
export function ownsClaudeProject(info: BigIntStats): boolean {
  return info.isDirectory() && Number(info.uid) === process.getuid?.() && (info.mode & 0o022n) === 0n;
}

/** Resolve only the pinned Linux layout with a plain project key. A custom key or a truncated
 * project key may resolve more than one directory. Do not guess which file Claude would open. */
export function claudeLocalStore(cwd: string, env: NodeJS.ProcessEnv): ClaudeLocalStore | undefined {
  if (process.platform !== "linux" || !isAbsolute(cwd)) return undefined;
  if (hasClaudeProjectOverride(env)) return undefined;
  const projectKey = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (projectKey.length > MAX_PLAIN_PROJECT_KEY) return undefined;

  const config = (env.CLAUDE_CONFIG_DIR ?? (env.HOME ? join(env.HOME, ".claude") : "")).normalize("NFC");
  if (!isAbsolute(config)) return undefined;
  try {
    const root = realpathSync(config);
    const configInfo = lstatSync(root, { bigint: true });
    if (!configInfo.isDirectory()) return undefined;
    const projects = join(root, "projects");
    const info = lstatSync(projects, { bigint: true, throwIfNoEntry: false });
    if (info && !info.isDirectory()) return undefined;
    const dirIdentity = (stat: BigIntStats): string => [stat.dev, stat.ino, stat.birthtimeNs].join(":");
    return {
      identity: digest([root, dirIdentity(configInfo), info ? dirIdentity(info) : "absent"]),
      project: join(projects, projectKey),
      initialized: info !== undefined,
    };
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

/** An SDK row can fill an absent recorded cwd with the query cwd. Require the transcript itself
 * to identify this session and cwd. Hash the stat identity so a replacement or same-mtime edit
 * invalidates a listing without exposing native paths. */
export async function claudeRecordRevision(store: ClaudeLocalStore, cwd: string, sessionId: string, maxBytes?: number): Promise<string | undefined> {
  return (await withClaudeRecord(store, cwd, sessionId, async (file, size) => {
    if (maxBytes !== undefined && size > BigInt(maxBytes)) return undefined;
    const buffer = Buffer.allocUnsafe(PREFIX_BYTES);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const prefix = buffer.toString("utf8", 0, bytesRead);
    return exactClaudeRows(prefix.slice(0, prefix.lastIndexOf("\n") + 1), cwd, sessionId, false) ? true : undefined;
  }))?.revision;
}

/** Use only the exact regular file and reject an append or replacement during the read. */
async function withClaudeRecord<T>(store: ClaudeLocalStore, cwd: string, sessionId: string,
  read: (file: FileHandle, size: bigint) => Promise<T | undefined>): Promise<{ revision: string; value: T } | undefined> {
  if (!isClaudeSessionId(sessionId)) return undefined;
  const path = join(store.project, `${sessionId}.jsonl`);
  try {
    if (await realpath(store.project) !== store.project) return undefined;
    const entry = await lstat(path, { bigint: true });
    if (!entry.isFile() || entry.nlink !== 1n) return undefined;
    const file = await open(path, openRecordFlags);
    try {
      const before = fileIdentity(entry);
      if (fileIdentity(await file.stat({ bigint: true })) !== before) return undefined;
      const value = await read(file, entry.size);
      if (value === undefined) return undefined;
      const after = fileIdentity(await file.stat({ bigint: true }));
      if (after !== before || after !== fileIdentity(await lstat(path, { bigint: true }))) return undefined;
      return { revision: recordRevision(store, cwd, sessionId, after), value };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (missing(error) || error instanceof SyntaxError || (error as NodeJS.ErrnoException)?.code === "ELOOP") return undefined;
    throw error;
  }
}

/** A complete transcript of exactly this session and folder: at least one main-chain message, and
 *  no message that names another session or folder. */
export function exactClaudeTranscript(text: string, cwd: string, sessionId: string): boolean {
  try { return exactClaudeRows(text, cwd, sessionId, true); } catch { return false; }
}

/** The full history snapshot also rejects every message carrying a mismatched session or folder. */
function exactClaudeRows(text: string, cwd: string, sessionId: string, full: boolean): boolean {
  let exact = false;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const row: unknown = JSON.parse(line);
    if (row === null || typeof row !== "object") continue;
    const { type, cwd: recorded, sessionId: id, isSidechain } = row as Record<string, unknown>;
    if (type !== "user" && type !== "assistant") continue;
    if (full && (id !== sessionId || (typeof recorded === "string" && recorded !== cwd))) return false;
    if (isSidechain === true || id !== sessionId || typeof recorded !== "string") continue;
    if (recorded !== cwd) return false;
    exact = true;
  }
  return exact;
}

/** Capture one complete bounded transcript for an isolated SDK read. Scope validation uses the
 * same bytes the child will see. Never reopen the original by ID in the SDK. */
export async function claudeRecordSnapshot(store: ClaudeLocalStore, cwd: string, sessionId: string): Promise<{ revision: string; bytes: Buffer } | undefined> {
  const record = await withClaudeRecord(store, cwd, sessionId, async (file, size) => {
    if (size <= 0n || size > BigInt(MAX_SNAPSHOT_BYTES)) return undefined;
    const bytes = Buffer.allocUnsafe(Number(size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return undefined;
      offset += bytesRead;
    }
    if (bytes[bytes.length - 1] !== 10 || !exactClaudeRows(bytes.toString("utf8"), cwd, sessionId, true)) return undefined;
    return bytes;
  });
  return record && { revision: record.revision, bytes: record.value };
}

/** Does the last custom title in the record's tail equal `title`? Claude appends a `custom-title`
 *  entry when a session is renamed, so a rename just made is in the tail. The title is compared here
 *  and never returned: native title text stays inside this process. */
export async function claudeRecordTitled(store: ClaudeLocalStore, cwd: string, sessionId: string, title: string): Promise<boolean> {
  const record = await withClaudeRecord(store, cwd, sessionId, async (file, size) => {
    const length = Number(size < BigInt(PREFIX_BYTES) ? size : BigInt(PREFIX_BYTES));
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await file.read(buffer, 0, length, Number(size) - length);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    if (length < Number(size)) lines.shift();
    let last: unknown;
    for (const line of lines) {
      if (!line) continue;
      let entry: { type?: unknown; sessionId?: unknown; customTitle?: unknown };
      try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
      if (entry.type === "custom-title" && entry.sessionId === sessionId) last = entry.customTitle;
    }
    return last === title;
  });
  return record?.value === true;
}

/** A launch is synchronous. Read the bounded approved record through one descriptor, never by
 * reopening the original after verification. Catalog and history reads keep their async I/O. */
export function readClaudeForkSnapshot(store: ClaudeLocalStore, cwd: string, sessionId: string, revision: string): string | undefined {
  if (!isClaudeSessionId(sessionId) || realpathSync(store.project) !== store.project) return undefined;
  const path = join(store.project, `${sessionId}.jsonl`);
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || entry.size <= 0n || entry.size > BigInt(MAX_CLAUDE_FORK_BYTES)) return undefined;
  const stamp = fileIdentity(entry);
  if (recordRevision(store, cwd, sessionId, stamp) !== revision) return undefined;
  const fd = openSync(path, openRecordFlags);
  try {
    if (fileIdentity(fstatSync(fd, { bigint: true })) !== stamp) return undefined;
    const bytes = Buffer.allocUnsafe(Number(entry.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return undefined;
      offset += count;
    }
    if (bytes[bytes.length - 1] !== 10 || fileIdentity(fstatSync(fd, { bigint: true })) !== stamp ||
      fileIdentity(lstatSync(path, { bigint: true })) !== stamp) return undefined;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return exactClaudeRows(text, cwd, sessionId, true) ? text : undefined;
  } finally {
    closeSync(fd);
  }
}
