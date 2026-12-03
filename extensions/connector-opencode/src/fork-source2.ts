import { createHash } from "node:crypto";
import { activeSessionsOf, sessionRecordIdle } from "./native-idle.js";
import { object, time } from "./native-rows2.js";
import type { OpenCodeApi } from "./opencode2-http.js";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES as MAX_BYTES } from "@cotal-ai/core";

const TIMEOUT_MS = 6_000;

/** Prepare a revision without transcript bytes, then capture only an export matching that revision.
 * The per-launch control exchange supplies source custody; neither native IDs nor HTTP credentials
 * are caller inputs. Only the exact returned bytes define the approval revision. */
export function openCodeForkSource(deps: {
  signal: AbortSignal;
  api: OpenCodeApi;
  exportBytes(id: string, signal: AbortSignal, maxBytes: number): Promise<Buffer>;
  root(): { id: string; directory: string } | undefined;
  runtimeId(): string;
  busy(): boolean;
}) {
  let reading = false;
  return async (frame: unknown, clientSignal: AbortSignal): Promise<Record<string, unknown>> => {
    const request = object(frame);
    const { directory, revision } = request;
    if (reading || typeof directory !== "string" || directory.length > 4096 ||
      (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) ||
      Object.keys(request).some((key) => key !== "op" && key !== "directory" && key !== "revision")) return { ok: false };
    const root = deps.root();
    if (!root || root.directory !== directory || !/^ses[a-zA-Z0-9_-]+$/.test(root.id) || deps.busy()) return { ok: false };
    const { id } = root;
    const signal = AbortSignal.any([deps.signal, clientSignal, AbortSignal.timeout(TIMEOUT_MS)]);
    const init = { redirect: "error", signal } as const;
    const stamp = (info: Record<string, unknown>) => {
      const location = object(info.location);
      if (info.id !== id || location.directory !== directory || location.workspaceID !== undefined || info.revert != null) return undefined;
      return time(object(info.time).updated);
    };
    const idleRevision = async () => {
      const active = activeSessionsOf(await deps.api("/api/session/active", init, TIMEOUT_MS, MAX_BYTES));
      const row = await deps.api(`/api/session/${encodeURIComponent(id)}`, init, TIMEOUT_MS, MAX_BYTES);
      return sessionRecordIdle(active, row, id) ? stamp(object(object(row).data)) : undefined;
    };
    reading = true;
    try {
      signal.throwIfAborted();
      const before = await idleRevision();
      if (before === undefined || deps.busy()) return { ok: false };
      const bytes = await deps.exportBytes(id, signal, MAX_BYTES);
      const snapshot = object(object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))).data);
      if (!Array.isArray(snapshot.messages) || stamp(object(snapshot.info)) !== before || await idleRevision() !== before) return { ok: false };
      const current = deps.root();
      if (signal.aborted || deps.busy() || current?.id !== id || current.directory !== directory) return { ok: false };
      const digest = createHash("sha256").update(bytes).digest("hex");
      const proof = { ok: true, revision: digest, sessionId: id, runtimeId: deps.runtimeId() };
      if (revision === undefined) return proof;
      return revision === digest ? { ...proof, snapshot: bytes.toString("base64") } : { ok: false };
    } catch {
      // Neither native diagnostics nor partial export bytes belong in a refusal.
      return { ok: false };
    } finally {
      reading = false;
    }
  };
}
