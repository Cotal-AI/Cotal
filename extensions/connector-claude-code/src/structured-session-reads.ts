import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { NativeRow, NativeRows } from "@cotal-ai/core";
import { NativeRefused, type NativeReadPage, type NativeReadQuery, type NativeSettlement } from "@cotal-ai/connector-core";
import type { AskClaude } from "./claude-initialize.js";
import { claudeLocalStore, claudeRecordRevision, claudeRecordSnapshot, claudeRecordTitled, hasClaudeProjectOverride, type ClaudeLocalStore } from "./saved-session-record.js";
import { projectClaudeSavedSessions } from "./saved-sessions.js";
import { hasSessionPackage } from "./session-package.js";
import { claudeCheckpointRow, claudeHistoryRow } from "./structured-history-rows.js";
import { ClaudeControlRefused } from "./structured-transport.js";

const exec = promisify(execFile);
const MAX_HISTORY_ROWS = 256;
const PAGE_BYTES = 160 * 1024;
const READER_TIMEOUT_MS = 4_000;

export interface StructuredSessionReads {
  read(query: NativeReadQuery): Promise<NativeReadPage>;
  /** Rename the seat's own session through Claude's `rename_session`. `applied` means the
   *  transcript shows the new title; a lost or unconfirmed answer settles later or stays unknown. */
  rename(resourceId: string, title: string, send: AskClaude, settle: (outcome: NativeSettlement) => void): Promise<{ status: "applied" }>;
}

async function runReader(reader: string, cwd: string, env: NodeJS.ProcessEnv, kind: "sessions" | "history", sessionId?: string): Promise<unknown> {
  const { stdout } = await exec(process.execPath, [reader, kind, cwd, ...(sessionId ? [sessionId] : [])], {
    cwd, env, timeout: READER_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024, windowsHide: true,
  });
  return JSON.parse(stdout);
}

function page(query: NativeReadQuery, snapshot: string, rows: readonly NativeRow[]): NativeReadPage {
  const offset = query.position === undefined ? 0 : Number(query.position);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > rows.length) throw new Error("Invalid Claude session read position");
  const items: NativeRow[] = [];
  let bytes = 0;
  for (const row of rows.slice(offset)) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (items.length >= query.limit || bytes > PAGE_BYTES) return { snapshot, items, next: String(offset + items.length) };
    items.push(row);
  }
  return { snapshot, items };
}

async function isolatedHistory(reader: string, cwd: string, store: ClaudeLocalStore, sessionId: string, revision: string): Promise<unknown[]> {
  const source = await claudeRecordSnapshot(store, cwd, sessionId);
  if (source?.revision !== revision) throw new Error("The Claude session changed since it was listed");
  const home = await mkdtemp(join(await realpath(tmpdir()), "cotal-claude-history-"));
  try {
    const env = { HOME: home, CLAUDE_CONFIG_DIR: home, TMPDIR: home, DO_NOT_TRACK: "1" };
    const isolated = await claudeLocalStore(cwd, env);
    if (!isolated) throw new Error("Claude history needs a private read profile");
    await mkdir(isolated.project, { recursive: true, mode: 0o700 });
    await writeFile(join(isolated.project, `${sessionId}.jsonl`), source.bytes, { flag: "wx", mode: 0o600 });
    const rows = await runReader(reader, cwd, env, "history", sessionId);
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_HISTORY_ROWS) throw new Error("Claude history did not return a bounded view");
    if (await claudeRecordRevision(store, cwd, sessionId) !== revision) throw new Error("The Claude session changed during the history read");
    return rows;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** Admit only the profile captured before the native child starts. A changed store never rebinds. */
export async function bindStructuredSessionReads(cwd: string, childEnv: NodeJS.ProcessEnv, reader: string, currentId: string,
  checkpointInputs: () => ReadonlySet<string> | undefined): Promise<StructuredSessionReads | undefined> {
  if (!isAbsolute(reader) || !hasSessionPackage(reader) || hasClaudeProjectOverride(childEnv) || await realpath(cwd) !== cwd) return undefined;
  const env = { HOME: childEnv.HOME, CLAUDE_CONFIG_DIR: childEnv.CLAUDE_CONFIG_DIR, DO_NOT_TRACK: "1" };
  const store = await claudeLocalStore(cwd, env);
  if (!store?.initialized) return undefined;
  await access(reader);
  const salt = randomBytes(32);
  const coordinate = (...parts: readonly string[]) => createHmac("sha256", salt).update(JSON.stringify(parts)).digest("base64url");
  const checkStore = async () => {
    if ((await claudeLocalStore(cwd, env))?.identity !== store.identity || await realpath(cwd) !== cwd) {
      throw new Error("The Claude session store changed");
    }
  };
  let reading = false;
  // Row ids offered for the seat's own session. A row id carries the transcript revision, so each
  // turn issues a new one; any of them names the same current session.
  const ownRows: string[] = [];
  const remember = (id: string): void => {
    if (ownRows.includes(id)) return;
    ownRows.push(id);
    if (ownRows.length > 64) ownRows.shift();
  };
  const titled = (title: string): Promise<boolean> => claudeRecordTitled(store, cwd, currentId, title).catch(() => false);
  /** Settle an unknown rename `applied` when the transcript later shows the title. A title that never
   *  shows proves nothing, so this never settles the rename refused. */
  const watchTitle = (title: string, settle: (outcome: NativeSettlement) => void): void => {
    const checks = [250, 1_000, 3_000, 10_000];
    const check = (): void => {
      const delay = checks.shift();
      if (delay === undefined) return;
      setTimeout(() => void titled(title).then((yes) => (yes ? settle({ status: "applied" }) : check())), delay).unref();
    };
    check();
  };
  return { async rename(resourceId, value, send, settle) {
    if (!ownRows.includes(resourceId)) throw new NativeRefused("only the seat's own session is renamed", "failed-precondition");
    const title = value.trim();
    if (!title || title.startsWith("/") || /[a-z][a-z0-9+.-]*:\/\//i.test(title)) {
      throw new NativeRefused("a session title is plain words, not a command or a URL", "bad-request");
    }
    await checkStore();
    // A title the session already has would read back as applied whether or not this rename landed.
    if (await titled(title)) throw new NativeRefused("the session already has this title", "failed-precondition");
    try {
      // Claude refuses a session_id that is not its current session, so the rename cannot land
      // on a session this seat has left.
      await send({ subtype: "rename_session", title, session_id: currentId, source: "host" });
    } catch (error) {
      if (error instanceof ClaudeControlRefused) throw new NativeRefused("Claude Code refused the name", "failed-precondition");
      watchTitle(title, settle);
      throw error;
    }
    if (await titled(title)) return { status: "applied" };
    watchTitle(title, settle);
    throw new Error("Claude Code answered the rename but its transcript shows another name");
  }, async read(query) {
    if (reading) throw new Error("A Claude session read is already running");
    reading = true;
    try {
      const inputs = query.kind === "checkpoints" ? checkpointInputs() : undefined;
      if (query.kind === "checkpoints" && !inputs) throw new Error("The structured seat is not idle");
      await checkStore();
      if (inputs?.size === 0) {
        if (checkpointInputs() !== inputs) throw new Error("The structured seat changed during the read");
        return page(query, coordinate("checkpoints", currentId, "empty"), []);
      }
      const records = await projectClaudeSavedSessions(cwd, store, await runReader(reader, cwd, env, "sessions"));
      records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const resources = new Map(records.map((record) => [coordinate("session", record.id, record.revision), record]));
      if (query.kind === "sessions") {
        const rows = Array.from(resources, ([id, record]): NativeRows["sessions"] => record.id === currentId
          ? { id, title: record.title, scope: "project", actions: [{ action: "session-rename", availability: "enabled" }], updatedAt: record.updatedAt, state: "active", current: true }
          : { id, title: record.title, scope: "project", actions: [], updatedAt: record.updatedAt, state: record.state });
        await checkStore();
        // The seat's own row id is remembered only once the lane admits this page.
        const own = rows.filter((row) => row.current).map((row) => row.id);
        return { ...page(query, coordinate("sessions", JSON.stringify(rows)), rows), commit: () => { for (const id of own) remember(id); } };
      }
      const sessionId = inputs ? [...resources].find(([, record]) => record.id === currentId)?.[0]
        : query.kind === "history" ? query.resourceId : undefined;
      const record = sessionId ? resources.get(sessionId) : undefined;
      if (!sessionId || !record) throw new Error("The requested Claude session is not in this view");
      const raw = await isolatedHistory(reader, cwd, store, record.id, record.revision);
      const rows = raw.flatMap((message) => {
        const row = inputs ? claudeCheckpointRow(message, record.id, inputs, sessionId, (uuid) => coordinate("checkpoint", record.id, uuid))
          : claudeHistoryRow(message, record.id, (uuid) => coordinate("message", record.id, uuid));
        return row ? [row] : [];
      });
      if (new Set(rows.map(({ id }) => id)).size !== rows.length) throw new Error("Claude history returned duplicate message identities");
      await checkStore();
      if (inputs) {
        if (checkpointInputs() !== inputs) throw new Error("The structured seat changed during the read");
        rows.reverse();
      }
      return page(query, coordinate(query.kind, record.revision, JSON.stringify(rows)), rows);
    } catch {
      // Fail without exposing native stderr, source contents or paths.
      throw new Error("Claude Code did not provide a usable structured session read");
    } finally {
      reading = false;
    }
  } };
}
