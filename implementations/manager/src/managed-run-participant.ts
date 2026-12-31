import { EpEnvelopeError, principalKey, type EpCaller, type RunAdmission, type RunHostDriveRequest } from "@cotal-ai/core";
import type { Manager } from "./manager.js";
import type { ManagedAgent } from "./seat-types.js";

export interface ManagedRunParticipantDeps {
  readonly instanceId: string;
  find(caller: EpCaller): ManagedAgent | undefined;
  running(agent: ManagedAgent): boolean;
  presence(caller: EpCaller): readonly { card: { meta?: Record<string, unknown> } }[];
  supportsManagedRelay(agent: string): Promise<boolean>;
  authorize?: (caller: { owner: string; actor: string; lifecycleUid: string }) => Promise<boolean>;
}

function managedParticipationDeps(m: Manager): ManagedRunParticipantDeps {
  const authorize = m["config"].remoteAuthority?.authorizeParticipation;
  return {
    instanceId: m["managerInstanceId"],
    find: (caller) => m["findManagedByTarget"]({ owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid }),
    running: (a) => m["agents"].get(a.name) === a && a.handle.status() === "running" && !a.terminalizing && !a.stopCause && !m["sleepComponent"].ownsSleepExit(a) && !m["retirement"].held(a.name),
    presence: (caller) => m["ep"].getRoster().filter((row) => row.card.id === principalKey(caller.owner, caller.actor).key && row.lifecycleUid === caller.uid && row.status !== "offline" && row.status !== "asleep"),
    supportsManagedRelay: async (agent) => (await m["resolveConnector"](agent)).supportsManagedParticipantRelay === true,
    ...(authorize !== undefined ? { authorize } : {}),
  };
}

export function managedRunParticipant(m: Manager, admission: RunAdmission): RunHostDriveRequest["managedParticipant"] {
  const deps = managedParticipationDeps(m);
  if (admission.provenance.kind !== "issued" || admission.instanceId !== deps.instanceId) return undefined;
  const caller = admission.caller;
  return {
    admitted: deps.find(caller) !== undefined,
    resolve: () => requireManagedRunParticipant(deps, caller),
    servingEpoch: () => m["servePlane"].serviceServe?.grant.epoch,
  };
}

export async function authorizeManagedRelay(m: Manager, runId: string, driver: EpCaller, seat: { name: string } & EpCaller): Promise<void> {
  const host = m["runHosting"];
  if (!host) throw new EpEnvelopeError("unavailable", "the Manager is still starting its workflow host", undefined, "not-executed");
  const admitted = await host.participantAdmission(runId, driver, seat);
  if (!admitted || await requireManagedRunParticipant(managedParticipationDeps(m), admitted.caller) !== seat.name)
    throw new EpEnvelopeError("permission-denied", "the run does not hold this managed participant", undefined, "not-executed");
}

async function requireManagedRunParticipant(deps: ManagedRunParticipantDeps, caller: EpCaller): Promise<string> {
  const current = (): ManagedAgent => {
    const agent = deps.find(caller);
    if (!agent || !deps.running(agent) || deps.presence(caller).length !== 1)
      throw new EpEnvelopeError("expired", `managed participant ${principalKey(caller.owner, caller.actor).key} has no unique running lifecycle in this Manager's custody`, undefined, "not-executed");
    return agent;
  };
  const agent = current();
  if (!deps.authorize)
    throw new EpEnvelopeError("unimplemented", "the issuing host cannot authorize managed workflow participation", undefined, "not-executed");
  try {
    if (!await deps.authorize({ owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid }))
      throw new EpEnvelopeError("permission-denied", "the issuing host did not authorize this managed lifecycle for workflow turns", undefined, "not-executed");
  } catch (error) {
    if (error instanceof EpEnvelopeError && ["permission-denied", "unimplemented"].includes(error.code)) throw error;
    throw new EpEnvelopeError("unavailable", "the issuing host's managed participation authority could not be read", undefined, "not-executed");
  }
  if (agent.once || agent.startupNotice !== undefined || !await deps.supportsManagedRelay(agent.agent) ||
      deps.presence(caller)[0]?.card.meta?.["ai.cotal.managed-participant"] !== "1")
    throw new EpEnvelopeError("unimplemented", "this seat cannot take managed workflow turns", undefined, "not-executed");
  if (current() !== agent)
    throw new EpEnvelopeError("expired", "the managed participant changed during authorization", undefined, "not-executed");
  return agent.name;
}
