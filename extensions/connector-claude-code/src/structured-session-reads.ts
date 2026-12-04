import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { NativeRow, NativeRows } from "@cotal-ai/core";
import type { NativeReadPage, NativeReadQuery } from "@cotal-ai/connector-core";
import { claudeLocalStore, claudeRecordRevision, claudeRecordSnapshot, hasClaudeProjectOverride, type ClaudeLocalStore } from "./saved-session-record.js";
import { projectClaudeSavedSessions } from "./saved-sessions.js";
import { claudeCheckpointRow, claudeHistoryRow } from "./structured-history-rows.js";

const exec = promisify(execFile);
const MAX_HISTORY_ROWS = 256;
const PAGE_BYTES = 160 * 1024;
const READER_TIMEOUT_MS = 4_000;

export interface StructuredSessionReads {
  read(query: NativeReadQuery): Promise<NativeReadPage>;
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
  if (!isAbsolute(reader) || hasClaudeProjectOverride(childEnv) || await realpath(cwd) !== cwd) return undefined;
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
  return { async read(query) {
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
        const rows = Array.from(resources, ([id, record]): NativeRows["sessions"] => ({
          id, title: record.title, scope: "project", actions: [], updatedAt: record.updatedAt,
          ...(record.id === currentId ? { state: "active", current: true } : { state: record.state }),
        }));
        await checkStore();
        return page(query, coordinate("sessions", JSON.stringify(rows)), rows);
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
