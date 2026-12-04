import { createHash } from "node:crypto";
import { controlCall, LOCAL_FORK_SNAPSHOT_MAX_BYTES, type ControlEndpoint } from "@cotal-ai/core";

const MAX_WIRE_BYTES = Math.ceil(LOCAL_FORK_SNAPSHOT_MAX_BYTES / 3) * 4 + 2048;

export type LiveForkPin = { actor: string; uid: string; runtimeId: string };

/** Read only through the seat's per-launch local exchange. The signed Manager caller never sees
 * this reply. Require the connector process's own runtime ID, independent of roster freshness. */
export async function readLocalForkSource(endpoint: ControlEndpoint, directory: string, runtimeId: string, revision?: string):
Promise<{ sessionId: string; revision: string; snapshot?: Buffer } | undefined> {
  try {
    const text = await controlCall(endpoint, { op: "fork-source", directory, ...(revision !== undefined && { revision }) },
      { timeoutMs: 8_000, maxReplyBytes: MAX_WIRE_BYTES });
    const reply = JSON.parse(text) as { ok?: unknown; runtimeId?: unknown; sessionId?: unknown; revision?: unknown; snapshot?: unknown };
    if (reply.ok !== true || reply.runtimeId !== runtimeId || typeof reply.sessionId !== "string" ||
      !reply.sessionId.length || reply.sessionId.length > 512 || typeof reply.revision !== "string" || !/^[a-f0-9]{64}$/.test(reply.revision)) return undefined;
    if (revision === undefined) {
      return reply.snapshot === undefined ? { sessionId: reply.sessionId, revision: reply.revision } : undefined;
    }
    if (reply.revision !== revision || typeof reply.snapshot !== "string") return undefined;
    const snapshot = Buffer.from(reply.snapshot, "base64");
    if (!snapshot.length || snapshot.length > LOCAL_FORK_SNAPSHOT_MAX_BYTES || snapshot.toString("base64") !== reply.snapshot ||
      createHash("sha256").update(snapshot).digest("hex") !== revision) return undefined;
    return { sessionId: reply.sessionId, revision, snapshot };
  } catch {
    return undefined;
  }
}
