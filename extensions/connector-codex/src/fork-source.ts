import { createHash } from "node:crypto";
import { readForkBundle } from "./fork-bundle.js";

/** The seat's side of the Manager's fork-source operation. Without a revision it answers the
 *  revision of the snapshot it would give; with one, it answers the bytes only when they still have
 *  that revision. It reads only while the seat's own thread is confirmed idle, before and after the
 *  read, and refuses with `{ ok: false }` and nothing else. Neither native ids nor paths are caller
 *  inputs: the directory is only checked; it does not locate a file. */
export function codexForkSource(deps: {
  codexHome: string;
  /** The seat's working directory, as its threads record it. */
  directory: string;
  /** The seat's own thread, once it is ready. */
  session(): string | undefined;
  busy(): boolean;
  confirmIdle(threadId: string): Promise<boolean>;
  runtimeId(): string;
}) {
  let reading = false;
  return async (frame: unknown, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const request = (frame ?? {}) as Record<string, unknown>;
    const { directory, revision } = request;
    if (reading || typeof directory !== "string" || directory !== deps.directory ||
      (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) ||
      Object.keys(request).some((key) => key !== "op" && key !== "directory" && key !== "revision")) return { ok: false };
    const id = deps.session();
    if (!id || deps.busy()) return { ok: false };
    reading = true;
    try {
      if (!await deps.confirmIdle(id) || deps.busy() || signal.aborted) return { ok: false };
      const bytes = readForkBundle(deps.codexHome, id, directory);
      if (!await deps.confirmIdle(id) || deps.busy() || signal.aborted || deps.session() !== id ||
        !bytes.equals(readForkBundle(deps.codexHome, id, directory))) return { ok: false };
      const digest = createHash("sha256").update(bytes).digest("hex");
      const proof = { ok: true, revision: digest, sessionId: id, runtimeId: deps.runtimeId() };
      if (revision === undefined) return proof;
      return revision === digest ? { ...proof, snapshot: bytes.toString("base64") } : { ok: false };
    } catch {
      // Neither native diagnostics nor partial rollout bytes belong in a refusal.
      return { ok: false };
    } finally {
      reading = false;
    }
  };
}
