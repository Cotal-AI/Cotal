import { DEFAULT_SERVER, DEV_OWNER, EpEnvelopeError, isIssuedCaller, issuedSpawnerStanding, rejectionText, withIssuerSession, type EpServeContext } from "@cotal-ai/core";
import { findMesh, isCommandFailure, readManagerMaxAgents, recordManagerMaxAgents, validManagerMaxAgents } from "@cotal-ai/workspace";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerStartState } from "./manager-start-state.js";

/** Use the existing owner and issuer checks without relying on a delegated command grant alone. */
export async function authorizeManagerLimitChange(config: Readonly<ManagerConfig>, auth: ManagerStartState["auth"], { subject }: EpServeContext): Promise<void> {
  const { caller } = subject;
  if (subject.route === "inst") {
    const remote = config.remoteAuthority;
    if (remote) {
      if (caller.owner === remote.owner && await remote.authorizeAdmin({ owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid })) return;
    } else if (auth && caller.owner === DEV_OWNER && isIssuedCaller(caller)) {
      const { space, servers = DEFAULT_SERVER } = config;
      const ref = { space, owner: caller.owner, actor: caller.actor, uid: caller.uid, generation: caller.generation };
      try {
        const tls = findMesh(space)?.tlsRequired === true || /^(?:tls|wss):\/\//i.test(servers);
        const { evidence } = await withIssuerSession({ servers, space, auth, tls }, (s) => s.store.resolve(ref, s.sourceIsLive));
        if (issuedSpawnerStanding(evidence) === "instrument") return;
      } catch (error) {
        throw new EpEnvelopeError("unavailable", `the space owner's authority could not be verified: ${rejectionText(error)}`, undefined, "not-executed");
      }
    }
  }
  throw new EpEnvelopeError("permission-denied", "only a Manager or space owner can set limits on the Manager's instance route", undefined, "not-executed");
}

export function setManagerLimits(config: Pick<ManagerConfig, "workspaceRoot" | "space" | "maxAgents" | "maxAgentsWarning" | "maxAgentsReady">, maxAgents: unknown, occupied: number) {
  if (!validManagerMaxAgents(maxAgents)) throw new EpEnvelopeError("bad-request", "the Manager slot limit is outside the supported range", undefined, "not-executed");
  if (config.maxAgentsReady?.() === false) throw new EpEnvelopeError("unavailable", "the Manager is still saving its startup settings", undefined, "not-executed");
  const context = { root: config.workspaceRoot, space: config.space };
  try {
    if (readManagerMaxAgents(context) !== maxAgents) recordManagerMaxAgents(context, maxAgents);
  } catch (error) {
    const code = isCommandFailure(error) && error.code === "SCHEMA_INVALID" ? "bad-request" : "unavailable";
    throw new EpEnvelopeError(code, `the Manager slot limit was not changed: ${rejectionText(error)}`, undefined, "not-executed");
  }
  config.maxAgents = maxAgents;
  config.maxAgentsWarning = undefined;
  return { maxAgents, occupied };
}
