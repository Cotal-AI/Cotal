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
import { CommandFailure } from "@cotal-ai/workspace";
import { decodeAgentAppSessionRequest, type AgentAppSessionRequest } from "./agent-app-session-request.js";
import { createAgentAppRequest } from "./agent-app-request.js";
import type { AgentApp, AppManagement } from "./desktop-agent-apps.js";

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

/** The daemon generation's own native ownership read, as `daemon serve` supplies it. */
export type ServiceOwnership = () => Promise<boolean | { readonly state: "owned" | "not-owned" | "unknown" }>;

export interface ServiceAgentAppOptions {
  /** Absent means ownership can never be confirmed, so nothing is probed. */
  readonly stopAllowed?: ServiceOwnership;
  /** Read the account's apps. This runs maker probes, so it is called only after ownership holds. */
  readonly read: () => Promise<{ readonly apps: readonly AgentApp[]; readonly management: AppManagement }>;
}

const unconfirmed = () => new CommandFailure("refused", "LIFECYCLE_BLOCKED", "The background service could not be confirmed. Nothing was checked.");

/**
 * The host one daemon generation attaches for its hosted Managers. Read-only: it lists, and every
 * other request is refused before anything runs. `createAgentAppRequest` answers a Manager caller's
 * named action with an `unsupported` refusal before this host sees it, and a follow-up with
 * `not-found`, because no operation is ever started. The install callback below also refuses
 * without running any maker, so no install path is left dormant.
 *
 * On every list the host consults the generation's ownership callback before any probe. That is
 * the `stopAllowed` a native `daemon serve` supplies, which caches a verified owned result for the
 * generation, so this is not a fresh native read each time. Only a completed callback that reports
 * owned lets the probes run. Missing, unknown, not-owned or a failed callback reject, so the
 * Manager answers `unavailable`/`not-executed` instead of an empty list that would read as "no
 * apps". An owned computer with no agent apps does answer an empty list. The refusal means the
 * callback completed with a negative result. A callback still running
 * when the Manager's own 60 s parent bound expires (the native check may take up to 65 s) reaches
 * the caller as an `unknown` outcome instead. If that late callback then reports owned while the
 * Manager child is still alive, the read-only probes still run and their answer is dropped; if the
 * child was lost meanwhile, no probe runs.
 */
export function serviceAgentApps(opts: ServiceAgentAppOptions): ManagerAgentAppHost {
  return createAgentAppRequest(serviceAgentAppHost(opts));
}

/** The guarded host under {@link serviceAgentApps}, exported for its own checks. */
export function serviceAgentAppHost(opts: ServiceAgentAppOptions): Parameters<typeof createAgentAppRequest>[0] {
  const owned = async (): Promise<boolean> => {
    if (!opts.stopAllowed) return false;
    try {
      const observed = await opts.stopAllowed();
      return observed === true || (typeof observed === "object" && observed !== null && observed.state === "owned");
    } catch { return false; }
  };
  return {
    async list(_refresh, signal) {
      if (!await owned()) throw unconfirmed();
      // The Manager child may have gone while ownership was read: nobody is left to show the probes.
      if (signal?.aborted) throw unconfirmed();
      const { apps, management } = await opts.read();
      return { apps, management };
    },
    // No dormant install path: this attachment never runs a maker, whoever asks.
    async install() {
      throw new CommandFailure("refused", "UNSUPPORTED", "Agent apps can only be installed from the Cotal app on this computer.");
    },
  };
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
