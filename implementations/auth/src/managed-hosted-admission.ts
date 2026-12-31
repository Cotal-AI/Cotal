import { EpEnvelopeError, type RemoteManagedAgentEnrollmentRequest, type RunAdmission } from "@cotal-ai/core";
import { captureGrantOccurrence, readParentAdmission } from "./managed-parent-admission.js";
import type { resolveRemoteSpawner } from "./managed-agent-enrollment.js";
import type { ParentAdmission, assertParentAdmissionCeiling } from "./managed-parent-edge.js";
import type { ManagedAgentDeps } from "./service-managed-agents.js";

type Spawner = Awaited<ReturnType<typeof resolveRemoteSpawner>>;

/** The fields the proof admission reads. ManagedAgentDeps satisfies it as it is. */
export type HostedParentDeps = Pick<ManagedAgentDeps, "space" | "server" | "issuerAuth" | "composedSourceIsLive" | "parentHandoffKv" | "readRunStarterAdmission">
  & { opts: Pick<ManagedAgentDeps["opts"], "dir"> };

/** The read-only half of the admission: the proof candidate of the observed caller, with the ceiling its recorded admission froze, when that admission names the caller's current grant occurrence. It writes nothing. */
export function recordedParentProof(dir: string, space: string, spawner: Spawner | undefined) {
  const candidate = spawner?.proof;
  if (!candidate) return undefined;
  const association = candidate.occurrence.kind === "issued-spawn"
    ? readParentAdmission(dir, space, "spawn", candidate.occurrence.subject)
    : readParentAdmission(dir, space, "run", candidate.occurrence.admissionDigest);
  if (!association?.ceiling || association.owner !== candidate.caller.owner || association.actor !== candidate.caller.actor ||
      association.lifecycleUid !== candidate.caller.uid ||
      captureGrantOccurrence(dir, candidate.caller)?.grantOccurrence !== association.grantOccurrence) return undefined;
  return { proof: { ...candidate, grantOccurrence: association.grantOccurrence }, ceiling: association.ceiling };
}

/** The proof of a hosted parent whose admission was checked. */
export type HostedProof = NonNullable<ReturnType<typeof recordedParentProof>>["proof"];

/** An enrollment must name the same start as the recorded proof. The receipt binds the served subject for a run. */
export function matchesHostedStart(spawn: NonNullable<RemoteManagedAgentEnrollmentRequest["spawn"]>, occurrence: ParentAdmission["occurrence"] | undefined): boolean {
  return spawn.runId === undefined ? occurrence?.kind === "issued-spawn" && occurrence.subject === spawn.served
    : occurrence?.kind === "run-admission" && occurrence.runId === spawn.runId;
}

/** Classify a failed first read at the attested door without changing an authority refusal. */
export async function readAttestedRunAdmission(read: HostedParentDeps["readRunStarterAdmission"], runId: string): Promise<RunAdmission | undefined> {
  try { return await read(runId); }
  catch (error) {
    if (error instanceof EpEnvelopeError && error.code !== "internal") throw error;
    throw new EpEnvelopeError("unavailable", `the admission for run ${runId} could not be read (${error instanceof Error ? error.message : String(error)})`);
  }
}

/** The closed set of uid checks a caller hands the one consume. Each runs after the admission and before the handoff is consumed, in this order: probe, holderCheck, claim. */
export interface UidPolicy {
  probe(proof: HostedProof): boolean;
  holderCheck(): boolean;
  claim(): Promise<"won" | "burned">;
}

/** What the one consume answers. `claim` is `held` when this call won a uid claim before it consumed: a claim that won is never released. */
export type HostedResult =
  | { outcome: "spent"; proof: HostedProof }
  | { outcome: "not-admitted" }
  | { outcome: "already-consumed"; claim: "held" | "none" }
  | { outcome: "uid-refused"; at: "probe" | "holderCheck" | "claim" }
  | { outcome: "consume-failed"; claim: "held" | "none" }
  | { outcome: "consume-unknown"; claim: "held" | "none"; error: unknown };

/** The one place a handoff is admitted and consumed, handed to a writer that is not allowed to import it. */
export type AdmitAndConsume = (deps: HostedParentDeps, served: string | undefined, handoffChild: unknown, spawner: Spawner | undefined,
  grant: Parameters<typeof assertParentAdmissionCeiling>[2], enabled: boolean, policy?: UidPolicy) => Promise<HostedResult>;
