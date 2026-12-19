import { captureGrantOccurrence, readParentAdmission } from "./managed-parent-admission.js";
import type { resolveRemoteSpawner } from "./managed-agent-enrollment.js";
import type { assertParentAdmissionCeiling } from "./managed-parent-edge.js";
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
