import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES } from "@cotal-ai/core";

/** The seat's current Pi session file, read without following a link. Refuses one that is larger than
 *  a fork snapshot may be, is not UTF-8, or does not open with a session header recorded in `directory`. */
function readSessionFile(path: string, directory: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > LOCAL_FORK_SNAPSHOT_MAX_BYTES) throw new Error("unusable session file");
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (n === 0) break;
      read += n;
    }
    if (read !== bytes.length) throw new Error("short read");
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("not UTF-8");
    const header = JSON.parse(text.slice(0, text.indexOf("\n"))) as { type?: unknown; cwd?: unknown };
    if (header.type !== "session" || header.cwd !== directory) throw new Error("foreign session header");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** The seat's side of the Manager's fork-source operation. Without a revision it answers the revision
 *  of the session file it would give; with one, it answers the bytes only when they still have that
 *  revision. It reads only while Pi and the driver are idle, and the check and the read run in one
 *  turn of the event loop, so no turn can write the file in between. It refuses with `{ ok: false }`
 *  and nothing else. The directory is only checked; it does not locate a file. */
export function piForkSource(deps: {
  /** The directory the Manager launched this seat in, or the active session directory. */
  directory: string | (() => string | undefined);
  /** The session file Pi is writing now, once it has one. */
  sessionFile(): string | undefined;
  idle(): boolean;
  runtimeId(): string;
}) {
  return async (frame: unknown): Promise<Record<string, unknown>> => {
    const request = (frame ?? {}) as Record<string, unknown>;
    const { directory, revision } = request;
    const expectedDirectory = typeof deps.directory === "function" ? deps.directory() : deps.directory;
    if (!expectedDirectory || typeof directory !== "string" || directory !== expectedDirectory ||
      (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) ||
      Object.keys(request).some((key) => key !== "op" && key !== "directory" && key !== "revision")) return { ok: false };
    const file = deps.sessionFile();
    if (!file || !isAbsolute(file) || !file.endsWith(".jsonl") || !deps.idle()) return { ok: false };
    let bytes: Buffer;
    try {
      bytes = readSessionFile(file, directory);
    } catch {
      // Neither native diagnostics nor partial session bytes belong in a refusal.
      return { ok: false };
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    const proof = { ok: true, revision: digest, sessionId: file, runtimeId: deps.runtimeId() };
    if (revision === undefined) return proof;
    return revision === digest ? { ...proof, snapshot: bytes.toString("base64") } : { ok: false };
  };
}
