/**
 * The machine daemon's half of the Manager `agent-apps` command. A hosted Manager forwards each
 * request over its private parent channel with the broker-authenticated caller. This module
 * builds the trusted requester from the daemon's own record of that child, never from the frame:
 * the instance is the one the daemon itself selected for the child, and a caller whose owner is not
 * this Manager's own is refused before the host sees it.
 *
 * Every request carries the child's lifetime signal. When the child exits or its channel closes,
 * the signal aborts first, so a request still waiting on host checks cannot start a mutation, and
 * then every requester this child used is disconnected, which drops its operation handles.
 */
import type { ChildProcess } from "node:child_process";
import { decodeAgentAppSessionRequest, type AgentAppSessionRequest } from "./agent-app-session-request.js";

/** The trusted identity the host scopes operation handles to. */
export interface ManagerAgentAppRequester {
  readonly kind: "manager";
  readonly caller: string;
  readonly instance: string;
}

/** The host the daemon generation attaches: one per generation, shared by its hosted Managers. */
export interface ManagerAgentAppHost {
  request(req: AgentAppSessionRequest, caller: ManagerAgentAppRequester, signal?: AbortSignal): Promise<unknown>;
  disconnect(caller: ManagerAgentAppRequester): void;
}

const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const ATTEMPT = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Attach to one child. `selected` reads the instance the daemon selected for it, or undefined before
 * selection. The owner is the one the host issued that instance's authority to, as the child's
 * `manager-owner` frame reports it; it is used only while it names the instance the daemon selected.
 * Returns the frame handler for the child's `message` listener: true when it consumed the frame.
 */
export function attachManagerAgentApps(child: ChildProcess, host: ManagerAgentAppHost | undefined, selected: () => string | undefined): (frame: unknown) => boolean {
  const lifetime = new AbortController();
  let issued: { instance: string; owner: string } | undefined;
  const used = new Map<string, ManagerAgentAppRequester>();
  const end = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    for (const requester of used.values()) {
      try { host?.disconnect(requester); } catch { /* one failed release never blocks the others */ }
    }
    used.clear();
  };
  child.once("exit", end);
  child.once("disconnect", end);
  child.once("error", end);
  const answer = (attemptId: string, reply?: unknown) => {
    if (!child.connected) return;
    try { child.send(reply === undefined ? { kind: "machine-agent-apps-result", attemptId, ok: false } : { kind: "machine-agent-apps-result", attemptId, ok: true, reply }, () => {}); }
    catch { /* a closed channel has nobody left to answer */ }
  };
  return (raw: unknown) => {
    const frame = raw as { kind?: unknown; attemptId?: unknown; caller?: unknown; request?: unknown; instanceId?: unknown; owner?: unknown } | null;
    if (!frame || typeof frame !== "object") return false;
    if (frame.kind === "manager-owner") {
      // Authority arrives before the daemon finishes selecting the instance, so the owner is kept
      // under the instance the child named and used only while the daemon has selected that instance.
      if (typeof frame.instanceId === "string" && TOKEN.test(frame.instanceId) && typeof frame.owner === "string" && TOKEN.test(frame.owner))
        issued = { instance: frame.instanceId, owner: frame.owner };
      return true;
    }
    if (frame.kind !== "machine-agent-apps") return false;
    if (typeof frame.attemptId !== "string" || !ATTEMPT.test(frame.attemptId)) return true;
    const attemptId = frame.attemptId;
    const caller = frame.caller as { owner?: unknown; actor?: unknown } | null;
    // The child's request is decoded again onto the host's narrow vocabulary: the Manager validated
    // it against its contract, and the daemon does not take that on trust.
    const request = decodeAgentAppSessionRequest(frame.request);
    const instance = selected();
    const owner = issued && issued.instance === instance ? issued.owner : undefined;
    // Fail closed: no host, no selected instance, a lost lifetime, or a caller that is not this
    // Manager's own owner never reaches the host.
    if (!host || lifetime.signal.aborted || !instance || !owner || !caller || typeof caller !== "object"
      || typeof caller.owner !== "string" || typeof caller.actor !== "string" || !TOKEN.test(caller.owner) || !TOKEN.test(caller.actor)
      || caller.owner !== owner || !request) {
      answer(attemptId);
      return true;
    }
    const requester: ManagerAgentAppRequester = { kind: "manager", caller: `${caller.owner}.${caller.actor}`, instance };
    used.set(`${requester.caller}\0${instance}`, requester);
    host.request(request, requester, lifetime.signal).then(reply => answer(attemptId, reply), () => answer(attemptId));
    return true;
  };
}
