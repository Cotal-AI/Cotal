import type { AgentHandle } from "@cotal-ai/core";

/** Local process facts are distinct from mesh presence and do not transfer the seat handle. */
export function observeSeat(handle: AgentHandle) {
  return { status: handle.status(), pid: handle.pid };
}
