import { DEFAULT_SERVER, DEV_OWNER, EpEnvelopeError, isIssuedCaller, issuedSpawnerStanding, rejectionText, withIssuerSession, type EpServeContext } from "@cotal-ai/core";
import {
  findMesh, isCommandFailure, readManagerMaxAgents, readManagerSeatCap, readManagerMaxSessions, recordManagerMaxAgents,
  recordManagerSeatCap, recordManagerMaxSessions, validManagerMaxAgents, validManagerMaxSessions, validSeatCap, type LocalProcessContext,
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

type LimitConfig = Pick<ManagerConfig, "workspaceRoot" | "space" | "maxAgents" | "maxAgentsWarning" | "maxAgentsReady" | "seatCap" | "maxSessions" | "startMaxSessions">;

/** Save one limit, then apply it to new starts. A call changes one limit, so a failed save leaves no half of a change. */
export function setManagerLimits(config: LimitConfig, change: { maxAgents?: unknown; seatCap?: unknown; maxSessions?: unknown }, occupied: number) {
  const { maxAgents, seatCap, maxSessions } = change;
  const refuse = (why: string) => new EpEnvelopeError("bad-request", why, undefined, "not-executed");
  if ([maxAgents, seatCap, maxSessions].filter((value) => value !== undefined).length !== 1)
    throw refuse("name one limit to change: `maxAgents`, `seatCap` or `maxSessions`");
  if (maxAgents !== undefined) {
    if (!validManagerMaxAgents(maxAgents)) throw refuse("the Manager slot limit is outside the supported range");
    saveLimit(config, "Manager slot limit", maxAgents, readManagerMaxAgents, recordManagerMaxAgents);
    config.maxAgents = maxAgents;
    config.maxAgentsWarning = undefined;
  } else if (seatCap !== undefined) {
    if (!validSeatCap(seatCap)) throw refuse("the seat cap is neither a positive whole number nor `unlimited`");
    saveLimit(config, "seat cap", seatCap, readManagerSeatCap, recordManagerSeatCap);
    config.seatCap = seatCap;
  } else {
    if (!validManagerMaxSessions(maxSessions)) throw refuse("the session limit is not a positive whole number");
    const named = (context: LocalProcessContext) => config.startMaxSessions ?? readManagerMaxSessions(context)?.start ?? null;
    saveLimit(config, "session limit", maxSessions,
      (context) => { const saved = readManagerMaxSessions(context); return saved?.start === named(context) ? saved?.maxSessions : undefined; },
      (context, value) => recordManagerMaxSessions(context, { maxSessions: value, start: named(context) }));
    config.maxSessions = maxSessions;
  }
  return { maxAgents: config.maxAgents, occupied, seatCap: config.seatCap, maxSessions: config.maxSessions };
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
