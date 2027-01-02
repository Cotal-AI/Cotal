import { ARTIFACTS_ENDPOINT, assertLifecycleToken, parsePrincipalKey } from "@cotal-ai/core";

export const restoreGateEndpoints = ["manager", ARTIFACTS_ENDPOINT] as const;
export type RestoreGateEndpoint = typeof restoreGateEndpoints[number];

export type RestoreGateProof = {
  readonly instanceId: string;
  readonly principal: string;
  readonly processEpoch: number;
  readonly registrationRevision: number;
};

export type RestoreGateProofs = Readonly<Record<RestoreGateEndpoint, RestoreGateProof | null>>;

export function parseRestoreGateProofs(value: unknown): RestoreGateProofs {
  const proofs = value as Partial<RestoreGateProofs> | null;
  if (!proofs || typeof proofs !== "object" || Object.keys(proofs).length !== restoreGateEndpoints.length)
    throw new Error("restore gate proof must name Manager and artifacts");
  for (const endpoint of restoreGateEndpoints) {
    const proof = proofs[endpoint];
    if (proof === null) continue;
    if (!proof || typeof proof !== "object" || Object.keys(proof).length !== 4)
      throw new Error(`${endpoint}: restore gate proof is missing or malformed`);
    const { instanceId, principal, processEpoch, registrationRevision } = proof;
    assertLifecycleToken(instanceId, `${endpoint} instance`);
    if (typeof principal !== "string" || parsePrincipalKey(principal)?.owner !== "local" ||
        !Number.isSafeInteger(processEpoch) || !Number.isSafeInteger(processEpoch + 1) || processEpoch < 1 ||
        !Number.isSafeInteger(registrationRevision) || registrationRevision < 1)
      throw new Error(`${endpoint}/${instanceId}: invalid restore gate epoch ${processEpoch} or registration revision ${registrationRevision}`);
  }
  if (!restoreGateEndpoints.some((endpoint) => proofs[endpoint] !== null))
    throw new Error("restore gate proof must record at least one prior registration");
  return proofs as RestoreGateProofs;
}
