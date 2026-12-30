import { EpEnvelopeError, sameManagedGrantCustody, type RemoteManagedAgentEnrollmentRequest } from "@cotal-ai/core";
import type { ActorRow } from "./ledger.js";
import { assertRunDriver, servedStart } from "./managed-agent-enrollment.js";
import { readChildHandoff } from "./managed-child-handoff.js";
import { readAttestedRunAdmission } from "./managed-hosted-admission.js";
import { runParentAdmissionKey } from "./managed-parent-admission.js";
import type { ManagedAgentDeps } from "./service-managed-agents.js";

/** The parent edge of a held row when the request names the enrollment that wrote it: the same token digest at the same Manager instance. */
export function enrolledEdge(held: ActorRow, request: RemoteManagedAgentEnrollmentRequest): ActorRow["originalDelegation"] {
  return held.tokenHash === request.target.tokenHash && held.custody !== undefined &&
    sameManagedGrantCustody(held.custody, { kind: "remote-manager", instanceId: request.instanceId }) ? held.originalDelegation : undefined;
}

/** Whether the start that a retry names may be answered with the grant the agent holds (SPEC 13.1).
 *
 *  The start the grant came from answers with its own handoff. A start of its own has none: the first answer was lost,
 *  the agent was started again, and the token digest names the enrollment. Any other handoff under the start refuses it,
 *  and so does a start of another kind than the grant's, of another starter, or of a run whose admission was revoked. A
 *  start that a first enrollment could not name is refused before it is taken. A start on the dedicated ingress is
 *  admitted by live rights, which a retry does not read, so there only the start the grant came from answers. */
export async function assertRetriedStart(deps: Pick<ManagedAgentDeps, "space" | "parentHandoffKv" | "takeObservedSpawnRequest" | "readRunStarterAdmission">, held: Pick<ActorRow, "originalDelegation">,
  request: RemoteManagedAgentEnrollmentRequest, owner: string, child: unknown): Promise<void> {
  const { spawn, target } = request, { space, parentHandoffKv: kv } = deps, origin = held.originalDelegation?.occurrence;
  const refusal = new EpEnvelopeError("conflict", "The enrollment does not match the admitted child handoff.");
  if (origin && !(spawn && kv)) throw refusal;
  if (!spawn) return;
  const { caller, dedicated } = servedStart(request, spawn.served, owner);
  if (spawn.runId !== undefined) assertRunDriver(spawn.runId, owner, caller);
  // Take the start for this enrollment. At most one grant comes from it. The answer does not depend on the take.
  if (!dedicated) await deps.takeObservedSpawnRequest(spawn.served, target);
  if (!kv) return;
  const handoff = await readChildHandoff(kv, space, spawn.served, child).catch((e: unknown) => {
    throw new EpEnvelopeError("unavailable", `the record of this start could not be read, so nothing was changed; try again (${e instanceof Error ? e.message : String(e)})`);
  });
  if (handoff.exact || (!origin && !handoff.consumed)) return;
  if (!handoff.none || !origin || dedicated) throw refusal;
  if (origin.kind === "issued-spawn") {
    const starter = held.originalDelegation?.parent;
    if (spawn.runId !== undefined || spawn.served === origin.subject || caller.owner !== starter?.owner || caller.actor !== starter.actor) throw refusal;
    return;
  }
  if (spawn.runId !== origin.runId) throw refusal;
  const run = await readAttestedRunAdmission(deps.readRunStarterAdmission, origin.runId);
  if (!run || runParentAdmissionKey(run) !== origin.admissionDigest) throw refusal;
}
