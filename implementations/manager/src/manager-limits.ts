import { DEFAULT_SERVER, DEV_OWNER, EpEnvelopeError, isIssuedCaller, issuedSpawnerStanding, rejectionText, withIssuerSession, type EpServeContext } from "@cotal-ai/core";
import {
  findMesh, isCommandFailure, readManagerMaxAgents, readManagerSeatCap, recordManagerMaxAgents, recordManagerSeatCap,
  validManagerMaxAgents, validSeatCap, type LocalProcessContext,
} from "@cotal-ai/workspace";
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

type LimitConfig = Pick<ManagerConfig, "workspaceRoot" | "space" | "maxAgents" | "maxAgentsWarning" | "maxAgentsReady" | "seatCap">;

/** Save one limit, then apply it to new starts. A call changes one limit, so a failed save leaves no half of a change. */
export function setManagerLimits(config: LimitConfig, { maxAgents, seatCap }: { maxAgents?: unknown; seatCap?: unknown }, occupied: number) {
  if ((maxAgents === undefined) === (seatCap === undefined))
    throw new EpEnvelopeError("bad-request", "name one limit to change, `maxAgents` or `seatCap`", undefined, "not-executed");
  if (seatCap === undefined) {
    if (!validManagerMaxAgents(maxAgents)) throw new EpEnvelopeError("bad-request", "the Manager slot limit is outside the supported range", undefined, "not-executed");
    saveLimit(config, "Manager slot limit", maxAgents, readManagerMaxAgents, recordManagerMaxAgents);
    config.maxAgents = maxAgents;
    config.maxAgentsWarning = undefined;
  } else {
    if (!validSeatCap(seatCap)) throw new EpEnvelopeError("bad-request", "the seat cap is neither a positive whole number nor `unlimited`", undefined, "not-executed");
    saveLimit(config, "seat cap", seatCap, readManagerSeatCap, recordManagerSeatCap);
    config.seatCap = seatCap;
  }
  return { maxAgents: config.maxAgents, occupied, seatCap: config.seatCap };
}

/** Refuse over an unreadable record, and write only a new value. */
function saveLimit<T>(
  config: LimitConfig, what: string, value: T,
  read: (context: LocalProcessContext) => T | undefined, record: (context: LocalProcessContext, value: T) => void,
): void {
  if (config.maxAgentsReady?.() === false) throw new EpEnvelopeError("unavailable", "the Manager is still saving its startup settings", undefined, "not-executed");
  const context = { root: config.workspaceRoot, space: config.space };
  try {
    if (read(context) !== value) record(context, value);
  } catch (error) {
    const code = isCommandFailure(error) && error.code === "SCHEMA_INVALID" ? "bad-request" : "unavailable";
    throw new EpEnvelopeError(code, `the ${what} was not changed: ${rejectionText(error)}`, undefined, "not-executed");
  }
}
