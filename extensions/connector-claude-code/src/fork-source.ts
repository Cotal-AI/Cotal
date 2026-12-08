import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES } from "@cotal-ai/core";
import { exactClaudeTranscript, isClaudeSessionId, type ClaudeLocalStore } from "./saved-session-record.js";

/** What the command mod reports of the session (`hooks/commands.js`). */
export interface ClaudeTurnState { running: boolean; turns: number; session: string }

/** The session's transcript in this seat's own project store, read without following a link. Refuses
 *  one that is larger than a fork snapshot may be, changes during the read, does not end a line, is
 *  not UTF-8, or names another session or folder. */
function readTranscript(store: ClaudeLocalStore, directory: string, session: string): Buffer {
  if (!isClaudeSessionId(session) || realpathSync(store.project) !== store.project) throw new Error("unusable store");
  const fd = openSync(join(store.project, `${session}.jsonl`), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(LOCAL_FORK_SNAPSHOT_MAX_BYTES)) throw new Error("unusable transcript");
    const bytes = Buffer.allocUnsafe(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error("short read");
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || bytes[bytes.length - 1] !== 10)
      throw new Error("transcript changed");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!exactClaudeTranscript(text, directory, session)) throw new Error("foreign transcript");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** The seat's side of the Manager's fork-source operation. Without a revision it answers the revision
 *  of the transcript it would give; with one, it answers the bytes only when they still have that
 *  revision. Claude Code writes the transcript, so the seat reads it only between two answers from
 *  the command mod that agree no main turn is running and none started, and reads it twice. It
 *  refuses with `{ ok: false }` and nothing else. The directory is only checked; it does not locate a file. */
export function claudeForkSource(deps: {
  /** The seat's working directory, as its transcript records it. */
  directory: string;
  /** This seat's project store, as Claude Code resolves it from the seat's environment. */
  store(): ClaudeLocalStore | undefined;
  /** The command mod's answer, or undefined when no mod answers. */
  state(): Promise<ClaudeTurnState | undefined>;
  runtimeId(): string;
}) {
  let reading = false;
  return async (frame: unknown, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const request = (frame ?? {}) as Record<string, unknown>;
    const { directory, revision } = request;
    if (reading || typeof directory !== "string" || directory !== deps.directory ||
      (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) ||
      Object.keys(request).some((key) => key !== "op" && key !== "directory" && key !== "revision")) return { ok: false };
    reading = true;
    try {
      const first = await deps.state();
      const store = deps.store();
      if (!first || first.running || !store || signal.aborted) return { ok: false };
      const bytes = readTranscript(store, directory, first.session);
      const second = await deps.state();
      if (!second || second.running || second.turns !== first.turns || second.session !== first.session || signal.aborted ||
        !bytes.equals(readTranscript(store, directory, first.session))) return { ok: false };
      const digest = createHash("sha256").update(bytes).digest("hex");
      const proof = { ok: true, revision: digest, sessionId: first.session, runtimeId: deps.runtimeId() };
      if (revision === undefined) return proof;
      return revision === digest ? { ...proof, snapshot: bytes.toString("base64") } : { ok: false };
    } catch {
      // Neither native diagnostics nor partial transcript bytes belong in a refusal.
      return { ok: false };
    } finally {
      reading = false;
    }
  };
}
