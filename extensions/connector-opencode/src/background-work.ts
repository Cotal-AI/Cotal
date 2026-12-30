import type { BackgroundWork } from "@cotal-ai/connector-core";
import type { OpenCodeApi } from "./opencode2-http.js";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** OpenCode 2 lists the shells and subagents that a session and its subagents left running. */
export async function opencode2BackgroundWork(api: OpenCodeApi, sessionID: string): Promise<BackgroundWork> {
  const { data } = record(await api<unknown>(`/api/experimental/job?${new URLSearchParams({ sessionID, descendants: "true" })}`)) ?? {};
  if (!Array.isArray(data)) return "unknown";
  const running = data.map(record).filter((job) => job?.status === "running");
  return running.some((job) => job?.kind === "shell") ? "command" : running.length > 0 ? "task" : "none";
}

/** OpenCode 1 leaves no command running after a turn. A subagent in the background is another busy session of its server. */
export async function opencode1BackgroundWork(api: (path: string) => Promise<unknown>, sessionID: string): Promise<BackgroundWork> {
  const sessions = record(await api("/session/status"));
  if (!sessions) return "unknown";
  return Object.entries(sessions).some(([id, status]) => id !== sessionID && record(status)?.type !== "idle") ? "task" : "none";
}
