import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CommandRefused } from "@cotal-ai/connector-core";
import type { CommandEntry } from "@cotal-ai/core";
import { OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";
import { qualifiedOpenCode2Version } from "./opencode-line.js";
import { ownerMessageId } from "./sent-runs.js";

export const COMPACT2: CommandEntry = {
  target: "command", name: "compact", description: "Compact the conversation in OpenCode. No arguments.",
};

export const supportsCompact2 = (version: string | undefined): boolean => qualifiedOpenCode2Version(version) !== undefined;

const MAX_BYTES = 2 * 1024 * 1024;
const READ_MS = 8500;
const TOTAL_MS = 90_000;
type Envelope = { data?: { id?: unknown; sessionID?: unknown; type?: unknown; delivery?: unknown; reason?: unknown; status?: unknown } };

/** A successful POST only queues work. The accepted ID names the durable outcome. */
export async function compactOpenCode2(
  api: OpenCodeApi, current: () => string | undefined, teardown: AbortSignal, args?: string,
): Promise<{ output: string }> {
  if (args) throw new CommandRefused("failed-precondition", "OpenCode Compact takes no arguments.");
  const session = current();
  if (!session) throw new CommandRefused("failed-precondition", "This agent has no owned OpenCode session yet.");
  const signal = AbortSignal.any([teardown, AbortSignal.timeout(TOTAL_MS)]);
  const path = `/api/session/${encodeURIComponent(session)}`;
  const id = ownerMessageId(randomUUID());
  const ownsSession = () => {
    signal.throwIfAborted();
    if (current() !== session) throw new Error("The OpenCode session changed during Compact.");
  };
  const request = (route: string, method: string, body?: string) => api<Envelope | undefined>(`${path}/${route}`, {
    method, body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]),
  }, READ_MS, MAX_BYTES);
  try {
    ownsSession();
    const queued = (await request("compact", "POST", JSON.stringify({ id, delivery: "queue" })))?.data;
    ownsSession();
    if (queued?.sessionID !== session || queued.type !== "compaction" || typeof queued.id !== "string" || !queued.id.startsWith("msg_")) {
      throw new Error("OpenCode did not identify the Compact request.");
    }
    if (queued.id !== id) throw new CommandRefused("failed-precondition", "OpenCode already has a Compact request pending.");
    if (queued.delivery !== "queue") throw new Error("OpenCode did not confirm queued delivery for Compact.");
    for (;;) {
      ownsSession();
      const record = await request(`message/${id}`, "GET").catch((error: unknown) => {
        if (error instanceof OpenCodeHttpError && error.status === 404) return null;
        throw error;
      });
      ownsSession();
      if (record !== null) {
        const row = record?.data;
        if (row?.id !== id || row.type !== "compaction" || row.reason !== "manual") throw new Error("OpenCode returned a different Compact record.");
        if (row.status === "completed") return { output: "Conversation compacted." };
        if (row.status === "failed") return { output: "OpenCode did not compact this conversation." };
        if (row.status !== "running") throw new Error("OpenCode returned an invalid Compact status.");
      }
      await delay(500, undefined, { signal });
    }
  } catch (error) {
    if (error instanceof CommandRefused) throw error;
    // Never return the native path, summary, model response, or error to the command caller.
    throw new Error("OpenCode did not confirm the result of Compact.");
  }
}
