import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { FolderWriterCheck } from "@cotal-ai/core";
import { ClaudeTranscriptSizeError, claudeListingLines } from "./transcript-file.js";

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PREFIX_BYTES = 64 * 1024;
const MAX_HISTORY_SNAPSHOT_BYTES = 1024 * 1024;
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

const dirIdentity = (stat: BigIntStats): string => [stat.dev, stat.ino, stat.birthtimeNs].join(":");

const ABSENT = "absent";

/** Which folder stands at the project path now, to compare with the one {@link checkClaudeProject} judged. */
export function claudeProjectIdentity(project: string): string {
  const info = lstatSync(project, { bigint: true, throwIfNoEntry: false });
  return info ? dirIdentity(info) : ABSENT;
}

/** Open the project folder itself. A link in its place is refused. */
export const openClaudeProject = (project: string): number =>
  openSync(project, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW | constants.O_DIRECTORY);

/** Why a project folder is not one that only the host user can write, as text that follows its path, or
 *  nothing when it is. Claude Code makes the folder under the user's umask, so on a system with user
 *  private groups its group can write it. The host's own rule then decides about that same open folder;
 *  without the rule, the folder is refused. Throws when the rule could not read its evidence. */
export function claudeProjectGap(fd: number, folderWriterGap?: FolderWriterCheck): string | undefined {
  const info = fstatSync(fd);
  const gap = entryGap(info);
  if (gap || (info.mode & 0o020) === 0) return gap;
  return folderWriterGap ? folderWriterGap(fd) : "is writable by its group";
}

function entryGap(info: Stats | BigIntStats): string | undefined {
  if (!info.isDirectory()) return "is not a folder";
  if (Number(info.uid) !== process.getuid?.()) return "is owned by another account";
  return (Number(info.mode) & 0o002) !== 0 ? "is writable by every local account" : undefined;
}

/** {@link claudeProjectGap} for the folder at `project`, with the identity of the folder that was judged, so
 *  that a reader compares against that one. Only a folder its group can write is opened, so the others need no
 *  right to list them. An absent folder has no gap. */
export function checkClaudeProject(project: string, folderWriterGap?: FolderWriterCheck): { folder: string; gap?: string } {
  const info = lstatSync(project, { bigint: true, throwIfNoEntry: false });
  if (!info) return { folder: ABSENT };
  const gap = entryGap(info);
  if (gap || (info.mode & 0o020n) === 0n) return { folder: dirIdentity(info), gap };
  let fd: number;
  try { fd = openClaudeProject(project); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EACCES") throw error;
    return { folder: dirIdentity(info), gap: "is writable by its group and cannot be opened to check who else can write it" };
  }
  try { return { folder: dirIdentity(fstatSync(fd, { bigint: true })), gap: claudeProjectGap(fd, folderWriterGap) }; }
  finally { closeSync(fd); }
}

/** The host's rule for a launch, which refuses the folder as well when the rule could not read its evidence. */
export const launchFolderRule = (rule: FolderWriterCheck | undefined): FolderWriterCheck | undefined => rule && ((fd) => {
  try { return rule(fd); }
  catch (error) { return (error instanceof Error && error.message) || "could not be checked for other writers"; }
});

/** A launch refused because another account could write the project folder, or because that could not be told. */
export class ClaudeProjectRefused extends Error {
  constructor(gap: string) { super(`the Claude project folder ${gap}, and only this user may write it`); }
}

/** The store whose saved sessions this connector lists, copies and exports, which it does on Linux only. */
export function claudeLocalStore(cwd: string, env: NodeJS.ProcessEnv): ClaudeLocalStore | undefined {
  return process.platform === "linux" ? claudeProjectStore(cwd, env) : undefined;
}

/** Where Claude keeps the conversations of `cwd` on Linux and macOS, to open a seat's own again. Resolve only the pinned layout with a plain
 * project key. A custom key or a truncated project key may resolve more than one directory. Do not guess which file Claude would open. */
export function claudeProjectStore(cwd: string, env: NodeJS.ProcessEnv): ClaudeLocalStore | undefined {
  if (process.platform === "win32" || !isAbsolute(cwd)) return undefined;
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
    return {
      identity: digest([root, dirIdentity(configInfo), info ? dirIdentity(info) : ABSENT]),
      project: join(projects, projectKey),
      initialized: info !== undefined,
    };
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

const FILE_UNAVAILABLE = "Claude could not verify its saved conversation file";

/** A saved conversation that a wake wouldn't find. Its words name no path and no session. */
export class ClaudeSessionOutOfReach extends Error {}

/** Refuse a conversation that a wake wouldn't open again, because its file isn't the one that {@link claudeProjectStore} names for `cwd`. Before its
 * first turn a conversation has no file to look for. */
export function assertClaudeSessionInReach(session: { id: string; transcript: string }, cwd: string, env: NodeJS.ProcessEnv): void {
  if (!lstatSync(session.transcript, { throwIfNoEntry: false })) return;
  if (hasClaudeProjectOverride(env)) throw new ClaudeSessionOutOfReach("Cotal couldn't find its conversation again while CLAUDE_CODE_PROJECT_DIR_NAME or CLAUDE_ENV_FILE is set");
  if (cwd.length > MAX_PLAIN_PROJECT_KEY) throw new ClaudeSessionOutOfReach(`Cotal couldn't find its conversation again, because the path of its folder has more than ${MAX_PLAIN_PROJECT_KEY} characters`);
  const store = claudeProjectStore(cwd, env);
  if (!store?.initialized || realpathSync(session.transcript) !== join(store.project, `${session.id}.jsonl`)) throw new ClaudeSessionOutOfReach(FILE_UNAVAILABLE);
}

/** An SDK row can fill an absent recorded cwd with the query cwd. Require the transcript itself
 * to identify this session and cwd. Hash the stat identity so a replacement or same-mtime edit
 * invalidates a listing without exposing native paths. */
export async function claudeRecordRevision(store: ClaudeLocalStore, cwd: string, sessionId: string): Promise<string | undefined> {
  return (await claudeRecordListed(store, cwd, sessionId))?.revision;
}

/** The record's revision, and its size at that revision. */
export async function claudeRecordListed(store: ClaudeLocalStore, cwd: string, sessionId: string): Promise<{ revision: string; size: number } | undefined> {
  const record = await withClaudeRecord(store, cwd, sessionId, async (file, size) => {
    try {
      for await (const line of claudeListingLines(file, size)) {
        const scope = claudeRowScope(line ? JSON.parse(line) : undefined, cwd, sessionId, false);
        if (scope !== undefined) return scope ? Number(size) : undefined;
      }
    } catch (error) {
      if (!(error instanceof ClaudeTranscriptSizeError) && !(error instanceof TypeError)) throw error;
    }
    return undefined;
  });
  return record && { revision: record.revision, size: record.value };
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
  try { return exactClaudeTranscriptLines(text.split("\n"), cwd, sessionId); } catch { return false; }
}

export function exactClaudeTranscriptLines(lines: Iterable<string>, cwd: string, sessionId: string): boolean {
  return exactClaudeRows(lines, cwd, sessionId, true);
}

/** Use the same row-scope rules for a complete transcript and the listing's prefix. */
function exactClaudeRows(lines: Iterable<string>, cwd: string, sessionId: string, full: boolean): boolean {
  let exact = false;
  for (const line of lines) {
    const row: unknown = line ? JSON.parse(line) : undefined;
    const matches = claudeRowScope(row, cwd, sessionId, full);
    if (matches === false) return false;
    exact ||= matches === true;
  }
  return exact;
}

/** True establishes the session and directory, false is a conflict, undefined is neutral. */
export function claudeRowScope(row: unknown, cwd: string, sessionId: string, full = true): boolean | undefined {
  if (row === null || typeof row !== "object") return undefined;
  const { type, cwd: recorded, sessionId: id, isSidechain } = row as Record<string, unknown>;
  if (type !== "user" && type !== "assistant") return undefined;
  if (full && (id !== sessionId || (typeof recorded === "string" && recorded !== cwd))) return false;
  if (isSidechain === true || id !== sessionId || typeof recorded !== "string") return undefined;
  return recorded === cwd;
}

/** Capture one complete bounded transcript for an isolated SDK read. Scope validation uses the
 * same bytes the child will see. Never reopen the original by ID in the SDK. */
export async function claudeRecordSnapshot(store: ClaudeLocalStore, cwd: string, sessionId: string): Promise<{ revision: string; bytes: Buffer } | undefined> {
  const record = await withClaudeRecord(store, cwd, sessionId, async (file, size) => {
    if (size <= 0n || size > BigInt(MAX_HISTORY_SNAPSHOT_BYTES)) return undefined;
    const bytes = Buffer.allocUnsafe(Number(size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return undefined;
      offset += bytesRead;
    }
    if (bytes[bytes.length - 1] !== 10 || !exactClaudeTranscript(bytes.toString("utf8"), cwd, sessionId)) return undefined;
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

/** Verify the listed revision on the pinned inode before and after consuming it. */
export function withClaudeForkRecord<T>(store: ClaudeLocalStore, pinnedProject: string, cwd: string, sessionId: string, revision: string,
  read: (fd: number, entry: BigIntStats) => T): T {
  const path = join(pinnedProject, `${sessionId}.jsonl`);
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || entry.size <= 0n) throw new Error("unusable Claude source");
  const stamp = fileIdentity(entry);
  if (recordRevision(store, cwd, sessionId, stamp) !== revision) throw new Error("Claude source revision changed");
  const fd = openSync(path, openRecordFlags);
  const finish = (value: T): T => {
    if (fileIdentity(fstatSync(fd, { bigint: true })) !== stamp || fileIdentity(lstatSync(path, { bigint: true })) !== stamp)
      throw new Error("Claude source changed during copy");
    return value;
  };
  let pending = false;
  try {
    if (fileIdentity(fstatSync(fd, { bigint: true })) !== stamp) throw new Error("Claude source changed");
    const value = read(fd, entry);
    if (value instanceof Promise) {
      pending = true;
      return value.then(finish).finally(() => closeSync(fd)) as T;
    }
    return finish(value);
  } finally {
    if (!pending) closeSync(fd);
  }
}
