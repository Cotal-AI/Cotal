/**
 * The approved snapshot of a live Codex seat's conversation, as the Manager's fork-source operation
 * carries it from one seat to a new one.
 *
 * A Codex fork does not copy history: its rollout names its parent thread and a byte offset into the
 * parent's rollout (`history_base`). So the snapshot is the seat's own rollout followed by every
 * ancestor it references, each byte for byte, and the destination places them at the same relative
 * paths in its own new home before it forks. Only paginated rollouts recorded for the source
 * directory are accepted.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { relative, sep } from "node:path";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES as MAX_BYTES } from "@cotal-ai/core";
import { findRollout } from "./agui-rollout.js";

export const CODEX_FORK_FILE_ENV = "COTAL_CODEX_FORK_SOURCE_FILE";
export const CODEX_FORK_REVISION_ENV = "COTAL_CODEX_FORK_SOURCE_REVISION";
export const FORK_FILE_NAME = "codex-fork.json";

/** The deepest fork chain a snapshot carries, the seat's own thread included. */
const MAX_FILES = 16;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;

export interface ForkFile {
  /** Relative to the Codex home, with `/` separators. */
  path: string;
  text: string;
}

export interface ForkBundle {
  /** The seat's own thread, the one the destination forks. */
  sourceId: string;
  /** The source's rollout first, then each ancestor it references. */
  files: ForkFile[];
}

const rolloutPath = (id: string) =>
  new RegExp(`^sessions/\\d{4}/\\d{2}/\\d{2}/rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${id}\\.jsonl$`);

/** The thread one rollout records, and the parent it forks from, if any. Throws on anything else. */
function meta(text: string, directory: string): { id: string; parent?: string } {
  const newline = text.indexOf("\n");
  if (newline < 0) throw new Error("rollout has no session record");
  const record = JSON.parse(text.slice(0, newline)) as { type?: unknown; payload?: Record<string, unknown> };
  const p = record.payload;
  if (record.type !== "session_meta" || !p || typeof p.id !== "string" || !THREAD_ID.test(p.id) || p.cwd !== directory ||
    p.history_mode !== "paginated") throw new Error("rollout is not a paginated session for this directory");
  const base = p.history_base as { thread_id?: unknown } | undefined;
  if (base === undefined || base === null) {
    if (p.forked_from_id !== undefined && p.forked_from_id !== null) throw new Error("fork without a history base");
    return { id: p.id };
  }
  if (typeof base.thread_id !== "string" || !THREAD_ID.test(base.thread_id) || base.thread_id === p.id ||
    (p.forked_from_id !== undefined && p.forked_from_id !== base.thread_id)) throw new Error("unreadable history base");
  return { id: p.id, parent: base.thread_id };
}

/** Check a chain of rollouts: each names the next as its parent, and the last has none. */
function chain(files: ForkFile[], directory: string): string {
  if (files.length < 1 || files.length > MAX_FILES) throw new Error("fork chain length");
  const seen = new Set<string>();
  let expected: string | undefined;
  for (const [i, file] of files.entries()) {
    const { id, parent } = meta(file.text, directory);
    if (seen.has(id) || (i > 0 && id !== expected) || !rolloutPath(id).test(file.path)) throw new Error("fork chain order");
    seen.add(id);
    expected = parent;
  }
  if (expected !== undefined) throw new Error("fork chain is missing an ancestor");
  return meta(files[0]!.text, directory).id;
}

function readRollout(path: string, budget: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 1 || st.size > budget) throw new Error("rollout size");
    const bytes = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== st.size) throw new Error("rollout changed while it was read");
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** The snapshot bytes for `threadId` in this seat's own home, or a throw. Reads only that home's
 *  `sessions` tree, follows no link, and writes nothing. */
export function readForkBundle(codexHome: string, threadId: string, directory: string): Buffer {
  const sessions = `${codexHome}${sep}sessions${sep}`;
  const files: ForkFile[] = [];
  let used = 0;
  for (let id: string | undefined = threadId; id !== undefined; ) {
    if (files.length >= MAX_FILES || !THREAD_ID.test(id)) throw new Error("fork chain length");
    const found = findRollout(codexHome, id);
    if (!found || !found.startsWith(sessions)) throw new Error("rollout not in this home");
    const bytes = readRollout(found, MAX_BYTES - used);
    used += bytes.length;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    files.push({ path: relative(codexHome, found).split(sep).join("/"), text });
    id = meta(text, directory).parent;
  }
  chain(files, directory);
  const out = Buffer.from(JSON.stringify({ version: 1, files }), "utf8");
  if (out.length > MAX_BYTES) throw new Error("snapshot too large");
  return out;
}

/** Parse approved snapshot bytes for `directory`, checking them against `revision`. Throws on any
 *  mismatch; the caller turns that into its own refusal. */
export function parseForkBundle(bytes: Uint8Array, revision: string, directory: string): ForkBundle {
  if (!bytes.length || bytes.length > MAX_BYTES || !DIGEST.test(revision) || createHash("sha256").update(bytes).digest("hex") !== revision)
    throw new Error("snapshot does not match its revision");
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)) as { version?: unknown; files?: unknown };
  if (data.version !== 1 || !Array.isArray(data.files) || Object.keys(data).length !== 2) throw new Error("snapshot shape");
  const files = data.files.map((f: unknown) => {
    const file = f as Record<string, unknown>;
    if (!file || typeof file.path !== "string" || typeof file.text !== "string" || Object.keys(file).length !== 2) throw new Error("snapshot file shape");
    return { path: file.path, text: file.text };
  });
  return { sourceId: chain(files, directory), files };
}
