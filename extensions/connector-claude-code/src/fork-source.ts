import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createPrivateFileParts, LOCAL_FORK_FILE_MAX_BYTES, LOCAL_FORK_SNAPSHOT_MAX_BYTES } from "@cotal-ai/core";
import { exactClaudeTranscript, isClaudeSessionId, type ClaudeLocalStore } from "./saved-session-record.js";
import { LiveForkTooLarge, scanLiveClaudeSource, withLiveForkDestination } from "./live-fork-file.js";
import { ClaudeTranscriptRowSizeError } from "./transcript-file.js";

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
    if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n || before.size <= 0n) throw new Error("unusable transcript");
    if (before.size > BigInt(LOCAL_FORK_SNAPSHOT_MAX_BYTES)) throw new LiveForkTooLarge(Number(before.size));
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

type ForkSourceRequest = { directory: string; revision?: string; file?: true | string };

function validRequest(frame: unknown, cwd: string): frame is ForkSourceRequest {
  if (!frame || typeof frame !== "object") return false;
  const { directory, revision, file } = frame as Record<string, unknown>;
  return directory === cwd &&
    (revision === undefined || (typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision))) &&
    (file === undefined || (revision === undefined ? file === true : typeof file === "string")) &&
    Object.keys(frame).every((key) => key === "op" || key === "directory" || key === "revision" || key === "file");
}

/** Prove the idle seat's exact transcript twice. The revision-free request offers proof, and a
 *  matching revision authorizes the legacy inline reply or publication in the Manager's private
 *  staging directory. A refusal carries no transcript or filesystem diagnostics. */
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
  const unavailable = (file: ForkSourceRequest["file"]) => file === true ? { ok: false, runtimeId: deps.runtimeId(), fileUnavailable: true } : { ok: false };
  const onQuiescedForkSource = (frame: unknown): Record<string, unknown> =>
    validRequest(frame, deps.directory) ? unavailable(frame.file) : { ok: false };
  const onForkSource = async (frame: unknown, signal: AbortSignal): Promise<Record<string, unknown>> => {
    if (!validRequest(frame, deps.directory)) return { ok: false };
    const { directory, revision, file } = frame;
    if (reading) return unavailable(file);
    reading = true;
    try {
      const first = await deps.state();
      const store = deps.store();
      if (!first || first.running || !store || signal.aborted) return unavailable(file);
      if (file !== undefined) {
        const exportFile = async (output?: ReturnType<typeof createPrivateFileParts>, assertCurrent?: () => void) => {
          const sameIdle = (state: ClaudeTurnState | undefined) => state && !state.running &&
            state.turns === first.turns && state.session === first.session && !signal.aborted;
          const before = scanLiveClaudeSource(store, directory, first.session, output);
          if (revision !== undefined && revision !== before.revision) return { ok: false };
          if (!sameIdle(await deps.state()) ||
            scanLiveClaudeSource(store, directory, first.session).revision !== before.revision) return unavailable(file);
          if (!sameIdle(await deps.state())) return unavailable(file);
          assertCurrent?.();
          output?.publish();
          return { ok: true, revision: before.revision, sessionId: first.session, runtimeId: deps.runtimeId(), fileBytes: before.size };
        };
        return await (typeof file === "string" ? withLiveForkDestination(file, exportFile) : exportFile());
      }
      const bytes = readTranscript(store, directory, first.session);
      const second = await deps.state();
      if (!second || second.running || second.turns !== first.turns || second.session !== first.session || signal.aborted ||
        !bytes.equals(readTranscript(store, directory, first.session))) return { ok: false };
      const digest = createHash("sha256").update(bytes).digest("hex");
      const proof = { ok: true, revision: digest, sessionId: first.session, runtimeId: deps.runtimeId() };
      if (revision === undefined) return proof;
      return revision === digest ? { ...proof, snapshot: bytes.toString("base64") } : { ok: false };
    } catch (error) {
      if (error instanceof LiveForkTooLarge) {
        const limit = file === undefined ? LOCAL_FORK_SNAPSHOT_MAX_BYTES : LOCAL_FORK_FILE_MAX_BYTES;
        return { ok: false, runtimeId: deps.runtimeId(), tooLarge: error.bytes,
          error: `The live transcript is ${error.bytes} bytes; the local copy limit is ${limit} bytes.` };
      }
      if (error instanceof ClaudeTranscriptRowSizeError) return { ok: false, runtimeId: deps.runtimeId(), rowTooLarge: error.bytes };
      // Neither native diagnostics nor partial transcript bytes belong in a refusal.
      return unavailable(file);
    } finally {
      reading = false;
    }
  };
  return { onForkSource, onQuiescedForkSource };
}
