import { isIssuedCaller, parseEpSubject } from "@cotal-ai/core";
import { servedRunRequestSubjects, servedSpawnRequestSubjects, type AuthorityClient } from "./authority-client.js";
import { recordIssuedParentAdmission } from "./managed-parent-admission.js";
import { observedRunRequest, type ObservedRunRequest } from "./manager-authority.js";

const OBSERVED_RUN_REQUEST_WINDOW_MS = 5 * 60_000; // how long an observed served run request can still be forwarded

export function observeHostedRunRequests(nc: AuthorityClient["nc"], space: string) {
  const observedRunRequests = new Map<string, { expires: number; request: ObservedRunRequest }>();
  for (const subject of servedRunRequestSubjects(space))
    nc.subscribe(subject, {
      callback: (_err, msg) => {
        const now = Date.now();
        for (const [seen, { expires }] of observedRunRequests) {
          if (expires > now) break;
          observedRunRequests.delete(seen);
        }
        const request = observedRunRequest(msg.subject, msg.data);
        if (request === undefined) return;
        // Re-inserting keeps the table in expiry order, which the prune above stops on.
        observedRunRequests.delete(msg.subject);
        observedRunRequests.set(msg.subject, { expires: now + OBSERVED_RUN_REQUEST_WINDOW_MS, request });
      },
    });
  return async (subject: string): Promise<ObservedRunRequest | undefined> => {
    // The broker queued the request to this connection before the manager could read it, and a
    // flush returns only after this connection has read everything its server queued before it.
    await nc.flush();
    const observed = observedRunRequests.get(subject);
    observedRunRequests.delete(subject);
    return observed !== undefined && observed.expires > Date.now() ? observed.request : undefined;
  };
}

export function observeHostedSpawnRequests(nc: AuthorityClient["nc"], dir: string, space: string) {
  const observed = new Map<string, { expires: number; takenBy?: { actor: string; tokenHash: string } }>();
  for (const subject of servedSpawnRequestSubjects(space)) {
    nc.subscribe(subject, { callback: (_error, msg) => {
      const now = Date.now();
      for (const [seen, { expires }] of observed) {
        if (expires > now) break;
        observed.delete(seen);
      }
      // Re-observing a subject keeps its original window and taker.
      if (observed.has(msg.subject)) return;
      const parsed = parseEpSubject(msg.subject);
      if (parsed?.plane === "request" && parsed.command === "spawn" && isIssuedCaller(parsed.caller))
        recordIssuedParentAdmission(dir, space, "spawn", msg.subject, parsed.caller);
      observed.set(msg.subject, { expires: now + OBSERVED_RUN_REQUEST_WINDOW_MS });
    } });
  }
  return async (subject: string, enrollment: { actor: string; tokenHash: string }): Promise<boolean> => {
    await nc.flush();
    const request = observed.get(subject);
    if (request === undefined || request.expires <= Date.now()) return false;
    request.takenBy ??= { actor: enrollment.actor, tokenHash: enrollment.tokenHash };
    return request.takenBy.actor === enrollment.actor && request.takenBy.tokenHash === enrollment.tokenHash;
  };
}
