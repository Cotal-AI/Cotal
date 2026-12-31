import { createHash } from "node:crypto";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES } from "@cotal-ai/core";

/** A Hermes session id as its store mints them, the shape the launch accepts for a fork. */
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** The plugin's export of the operator session (plugin/cotal/native.py fork_source), or undefined
 *  when the answer is not one. */
function exported(answer: Record<string, unknown> | undefined): { session: string; bytes: Buffer } | undefined {
  if (!answer || typeof answer.session !== "string" || !SESSION.test(answer.session) || typeof answer.snapshot !== "string") return undefined;
  const bytes = Buffer.from(answer.snapshot, "utf8");
  return bytes.length > 0 && bytes.length <= LOCAL_FORK_SNAPSHOT_MAX_BYTES ? { session: answer.session, bytes } : undefined;
}

/** The seat's side of the Manager's fork-source operation. Without a revision it answers the revision
 *  of the export it would give; with one, it answers the bytes only when they still have that
 *  revision. The plugin exports the operator session only while no operator turn runs and none
 *  started during the read, and the seat asks for it twice and compares. It refuses with
 *  `{ ok: false }` and nothing else. The directory is checked and handed to the export, which records
 *  it, so the launch can match it against its own. */
export function hermesForkSource(deps: {
  /** The seat's working directory. */
  directory: string;
  /** The plugin's answer to a `fork_source` request, or undefined when no plugin answers. */
  exportSession(directory: string, signal: AbortSignal): Promise<Record<string, unknown> | undefined>;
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
      const first = exported(await deps.exportSession(directory, signal));
      if (!first || signal.aborted) return { ok: false };
      const second = exported(await deps.exportSession(directory, signal));
      if (!second || second.session !== first.session || !second.bytes.equals(first.bytes) || signal.aborted) return { ok: false };
      const digest = createHash("sha256").update(first.bytes).digest("hex");
      const proof = { ok: true, revision: digest, sessionId: first.session, runtimeId: deps.runtimeId() };
      if (revision === undefined) return proof;
      return revision === digest ? { ...proof, snapshot: first.bytes.toString("base64") } : { ok: false };
    } catch {
      // Neither the gateway's refusal text nor partial session content belongs in a refusal.
      return { ok: false };
    } finally {
      reading = false;
    }
  };
}
