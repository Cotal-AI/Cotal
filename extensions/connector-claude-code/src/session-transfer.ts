/**
 * A saved session that moves to another computer (SPEC 13.22). The source computer copies the listed
 * record byte for byte into a file of its Manager. The target computer reads a received file whole before
 * anything is offered from it. Neither changes a session, starts a model or holds a session in memory.
 */
import { createHash } from "node:crypto";
import { closeSync, realpathSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { launchEnv } from "@cotal-ai/connector-core";
import type { ReceivedSession, SavedSessionExportOpts, SavedSessionFile } from "@cotal-ai/core";
import { CLAUDE_PROVIDER_KEYS } from "./provider-keys.js";
import { claudeLocalStore, claudeProjectGap, claudeRowScope, isClaudeSessionId, openClaudeForkRecord, openClaudeProject } from "./saved-session-record.js";
import { claudeTranscriptLines, writeTranscriptBytes } from "./transcript-file.js";

/** How long one read of a whole session may take. It gives way to the Manager's other work, so it is longer
 *  than the limit of a copy that does not. */
const WHOLE_READ_MS = 5 * 60_000;
/** How long it works before it gives way. */
const TURN_MS = 25;
const MAX_FOLDER_BYTES = 4096;

type Row = Record<string, unknown> | null;

/** Read every record, in order, and give way between them. Returns the SHA-256 of all bytes read. */
async function readRecords(fd: number, size: number, take: (row: Row) => void, opts: { signal?: AbortSignal; copy?: (chunk: Uint8Array) => void }): Promise<string> {
  const hash = createHash("sha256");
  let turn = performance.now();
  for (const line of claudeTranscriptLines(fd, BigInt(size), hash, performance.now() + WHOLE_READ_MS, opts.copy)) {
    take(line ? JSON.parse(line) as Row : null);
    if (performance.now() - turn < TURN_MS) continue;
    await nextTurn();
    opts.signal?.throwIfAborted();
    turn = performance.now();
  }
  return hash.digest("hex");
}

/** Copy the session `opts.id`, as it was listed, into the open empty file `opts.fd`. Refuses a record that
 *  changed since the listing or during the copy, or that holds a message of another session or folder. */
export async function exportClaudeSession(opts: SavedSessionExportOpts, source?: NodeJS.ProcessEnv): Promise<SavedSessionFile> {
  const env = launchEnv({ providerKeys: CLAUDE_PROVIDER_KEYS, envAllow: opts.envAllow, path: opts.resolvedPath }, source);
  const store = claudeLocalStore(opts.cwd, env);
  if (!store?.initialized || store.identity !== opts.store || !isClaudeSessionId(opts.id) || realpathSync(opts.cwd) !== opts.cwd)
    throw new Error("the Claude project store changed since the listing");
  const project = openClaudeProject(store.project);
  try {
    if (claudeProjectGap(project, opts.folderWriterGap) !== undefined) throw new Error("the Claude project store is not writable only by the host user");
    const record = openClaudeForkRecord(store, `/proc/self/fd/${project}`, opts.cwd, opts.id, opts.revision);
    try {
      const size = Number(record.entry.size);
      opts.begin?.(size);
      let exact = false;
      const sha256 = await readRecords(record.fd, size, (row) => {
        const matches = claudeRowScope(row, opts.cwd, opts.id);
        if (matches === false) throw new Error("a Claude message belongs to another session or directory");
        exact ||= matches === true;
      }, { signal: opts.signal, copy: (chunk) => writeTranscriptBytes(opts.fd, Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)) });
      if (!exact) throw new Error("the Claude transcript has no message for this session and directory");
      record.assertUnchanged();
      return { size, sha256 };
    } finally { closeSync(record.fd); }
  } finally { closeSync(project); }
}

/** The session and the folder that a message names, each where it names one. */
function claudeMessageNames(row: Row): { id?: string; cwd?: string } {
  if (row === null || typeof row !== "object" || (row.type !== "user" && row.type !== "assistant")) return {};
  const { sessionId: id, cwd } = row;
  return {
    ...(isClaudeSessionId(id) && { id }),
    ...(typeof cwd === "string" && cwd !== "" && Buffer.byteLength(cwd) <= MAX_FOLDER_BYTES && { cwd }),
  };
}

/** Read a received file whole. Every message must name one session and one folder, the other computer's. */
export async function readReceivedClaudeSession(file: { fd: number; size: number; signal?: AbortSignal }): Promise<ReceivedSession> {
  let id: string | undefined, folder: string | undefined, exact = false;
  const revision = await readRecords(file.fd, file.size, (row) => {
    const names = claudeMessageNames(row);
    id ??= names.id;
    folder ??= names.cwd;
    const matches = claudeRowScope(row, folder ?? "", id ?? "");
    if (matches === false) throw new Error("the received messages do not belong to one Claude session in one directory");
    exact ||= matches === true;
  }, { signal: file.signal });
  if (id === undefined || folder === undefined || !exact) throw new Error("the received file holds no Claude message");
  return { sessionId: id, revision, recordedCwd: folder };
}
