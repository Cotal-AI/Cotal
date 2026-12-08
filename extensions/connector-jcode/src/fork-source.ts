import { createHash } from "node:crypto";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES } from "@cotal-ai/core";
import { jcodeLiveSnapshot } from "./session-fork.js";

/** What the host knows of its session when a fork source is asked for. */
export interface JcodeForkState {
  /** The host is starting, stopping, reconnecting, driving a turn, or a turn is running. */
  busy: boolean;
  /** An operator TUI is attached, which can start a turn the host does not see. */
  viewer: boolean;
  sessionId: string | undefined;
}

/** The seat's side of the Manager's fork-source operation. Without a revision it answers the revision
 *  of the export it would give; with one, it answers the bytes only when they still have that
 *  revision. The export is read only while the host runs no turn and no operator TUI is attached,
 *  and read twice in the same tick, so no turn the host starts can fall between the reads. It refuses
 *  with `{ ok: false }` and nothing else. The directory is checked and recorded in the export, so the
 *  launch can match it against its own. */
export function jcodeForkSource(deps: {
  /** The seat's working directory. */
  directory: string;
  /** The seat's private Jcode home, which holds its `sessions/`. */
  home: string;
  state(): JcodeForkState;
  runtimeId(): string;
}) {
  return async (frame: unknown): Promise<Record<string, unknown>> => {
    const request = (frame ?? {}) as Record<string, unknown>;
    const { directory, revision } = request;
    if (typeof directory !== "string" || directory !== deps.directory ||
      (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) ||
      Object.keys(request).some((key) => key !== "op" && key !== "directory" && key !== "revision")) return { ok: false };
    try {
      const state = deps.state();
      if (state.busy || state.viewer || state.sessionId === undefined) return { ok: false };
      const first = Buffer.from(jcodeLiveSnapshot(deps.home, state.sessionId, directory), "utf8");
      const second = Buffer.from(jcodeLiveSnapshot(deps.home, state.sessionId, directory), "utf8");
      const after = deps.state();
      if (after.busy || after.viewer || after.sessionId !== state.sessionId || !first.equals(second) ||
        first.length > LOCAL_FORK_SNAPSHOT_MAX_BYTES) return { ok: false };
      const digest = createHash("sha256").update(first).digest("hex");
      const proof = { ok: true, revision: digest, sessionId: state.sessionId, runtimeId: deps.runtimeId() };
      if (revision === undefined) return proof;
      return revision === digest ? { ...proof, snapshot: first.toString("base64") } : { ok: false };
    } catch {
      // Neither the reader's refusal, which names local paths, nor session content belongs here.
      return { ok: false };
    }
  };
}
