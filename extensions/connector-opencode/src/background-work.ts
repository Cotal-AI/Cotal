import { askBackgroundWork, type BackgroundWork, type MeshAgent } from "@cotal-ai/connector-core";
import { setTimeout as sleep } from "node:timers/promises";
import type { OpenCodeApi } from "./opencode2-http.js";
import type { OpenCode2Event } from "./opencode2-types.js";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Whether a listed job belongs to `sessionID` or to a subagent under it. Undefined when OpenCode does not say. */
async function jobBelongs(api: OpenCodeApi, job: Record<string, unknown> | undefined, sessionID: string): Promise<boolean | undefined> {
  let id = job?.sessionID;
  if (typeof id !== "string") return undefined;
  const seen = new Set<string>();
  while (typeof id === "string" && !seen.has(id)) {
    if (id === sessionID) return true;
    seen.add(id);
    const session: Record<string, unknown> | undefined = record(record(await api<unknown>(`/api/session/${encodeURIComponent(id)}`))?.data);
    if (session?.id !== id) return undefined;
    id = session.parentID;
  }
  return false;
}

/** OpenCode 2 lists the shells and subagents that a session and its subagents left running. A server that ignores the
 *  filter lists those of other sessions too, and they do not hold this one. */
export async function opencode2BackgroundWork(api: OpenCodeApi, sessionID: string): Promise<BackgroundWork> {
  const { data } = record(await api<unknown>(`/api/experimental/job?${new URLSearchParams({ sessionID, descendants: "true" })}`)) ?? {};
  if (!Array.isArray(data)) return "unknown";
  const running = data.map(record).filter((job) => job?.status === "running");
  const belongs = await Promise.all(running.map((job) => jobBelongs(api, job, sessionID).catch(() => undefined)));
  const own = running.filter((_, i) => belongs[i]);
  if (own.length > 0) return own.some((job) => job?.kind === "shell") ? "command" : "task";
  return belongs.includes(undefined) ? "unknown" : "none";
}

/** What OpenCode 2 queued for the seat's session and did not hand over yet. */
export class QueuedItems {
  private readonly ids = new Set<unknown>();
  constructor(private readonly session: () => string | undefined) {}
  event(ev: OpenCode2Event): void {
    if (ev.data?.sessionID === undefined || ev.data.sessionID !== this.session()) return;
    if (ev.type === "session.inbox.enqueued") this.ids.add(ev.data.inboxID);
    else if (ev.type === "session.inbox.delivered" || ev.type === "session.inbox.cancelled") this.ids.delete(ev.data.inboxID);
  }
  get waiting(): boolean {
    return this.ids.size > 0;
  }
}

/** How long a turn end waits for the execution that a queued item starts. */
const QUEUED_START_MS = 2_000;

/** What a turn that ends now means for the run turns it was shown: `kept` when OpenCode 2 begins another by itself, as it
 *  does when such a shell or subagent ends. Undefined when it was shown none, and nothing is asked then.
 *
 *  OpenCode queues the result of such work before it lists it as ended, and starts an execution for it some milliseconds
 *  later. The answer waits for that start, which replaces this end. */
export function opencode2TurnEnd(api: OpenCodeApi, agent: Pick<MeshAgent, "shownTurns">, sessionID: string | undefined, queued: QueuedItems): Promise<"kept" | undefined> | undefined {
  if (sessionID === undefined || agent.shownTurns().length === 0) return undefined;
  return (async () => {
    const work = await askBackgroundWork(() => opencode2BackgroundWork(api, sessionID));
    if (work === "command" || work === "task") return "kept";
    for (const until = Date.now() + QUEUED_START_MS; queued.waiting && Date.now() < until;) await sleep(50);
    return undefined;
  })();
}

/** OpenCode 1 leaves no command running after a turn. A subagent in the background is another busy session of its server. */
export async function opencode1BackgroundWork(api: (path: string) => Promise<unknown>, sessionID: string): Promise<BackgroundWork> {
  const sessions = record(await api("/session/status"));
  if (!sessions) return "unknown";
  return Object.entries(sessions).some(([id, status]) => id !== sessionID && record(status)?.type !== "idle") ? "task" : "none";
}
