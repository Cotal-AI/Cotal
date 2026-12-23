import { createHash, randomBytes } from "node:crypto";
import { serviceAuthorityRequestDigest, type ServiceAuthorityRequest } from "@cotal-ai/core";
import { fetchIdpJwt, requireIdpSession } from "./login.js";
import { postRemoteServiceAuthority, serviceAuthorityUrl } from "./service-authority-client.js";
import { postServiceEndpointHost } from "./service-host-client.js";
import type { ServiceProposalTombstoneView } from "./service-host-contract.js";
import { compileServiceRegistration, serviceAuthorityEngineRequestId } from "./service-endpoint-authority.js";
import { serviceProposalBodyDigest, serviceRegisterHostRequest } from "./service-host-ops.js";
import { requestDigestOf } from "./service-host-records.js";
import { proposalIdOf, serviceHostOperationId } from "./service-host-kernel.js";

export const SERVICE_REGISTRATION_UNCONFIRMED = "The space couldn't confirm the old registration is closed, so nothing changed.";
export const SERVICE_REGISTRATION_UNAVAILABLE = "This space can't check this computer's old registration, so Repair can't renew it. Nothing changed.";
export const SERVICE_REGISTRATION_ACTIVE = "The old registration is still active, so nothing changed.";

export async function closeServiceRegistrationProposal(target: { base: string; idpUrl: string }, input: {
  request: Extract<ServiceAuthorityRequest, { operation: "register" }>; home: string; signal?: AbortSignal;
}): Promise<void> {
  const { request, home, signal } = input;
  const { space, accountPublicKey, endpoint, instanceId } = request;
  const proof = { kind: "idp" as const, token: await fetchIdpJwt(target.idpUrl, requireIdpSession(home, target.idpUrl).token, signal) };
  const status = await postRemoteServiceAuthority(target.base, { proof, request: {
    v: 1, kind: "service-endpoint-authority", operation: "status", requestId: randomBytes(16).toString("hex"),
    space, accountPublicKey, endpoint, instanceId, target: { kind: "operation", operation: "register", requestId: request.requestId },
  } }, { signal });
  if (status.state === "status" && (status.status.state === "registered" || status.status.state === "ready"))
    throw new Error(SERVICE_REGISTRATION_ACTIVE);
  if (status.state !== "status" || (status.status.state !== "proposed" && status.status.state !== "refused")) throw new Error(SERVICE_REGISTRATION_UNCONFIRMED);

  const { proposalId } = status.status;
  const host = { idpUrl: target.idpUrl, endpoint: serviceAuthorityUrl(target.base).replace(/\/service-endpoint-authority$/, "/service-endpoint-host") };
  const readId = randomBytes(16).toString("hex");
  const proposal = await postServiceEndpointHost(host, { v: 1, kind: "service-endpoint-host", operation: "proposal-read", requestId: readId, input: { proposalId } }, home, signal);
  if (proposal.requestId !== readId || proposal.space !== space || proposal.accountPublicKey !== accountPublicKey || proposal.operation !== "proposal-read" || proposal.state !== "present") throw new Error(SERVICE_REGISTRATION_UNCONFIRMED);
  const value = proposal.record.value;
  if (value.proposalId !== proposalId || value.endpoint !== endpoint || value.instanceId !== instanceId) throw new Error(SERVICE_REGISTRATION_UNCONFIRMED);
  const owner = value.owner;
  const engineRequestId = serviceAuthorityEngineRequestId(request, owner, request, "register", request.requestId);
  const requestDigest = serviceAuthorityRequestDigest(request);
  const compiled = compileServiceRegistration(request.registration);
  if (value.proposalDigest !== serviceProposalBodyDigest({ accountPublicKey, space, owner, endpoint, instanceId, ...compiled })
    || proposalId !== proposalIdOf(value.proposalDigest, engineRequestId))
    throw new Error(SERVICE_REGISTRATION_UNCONFIRMED);
  const expected = requestDigestOf(serviceRegisterHostRequest({ owner, endpoint, instanceId, engineRequestId,
    requestId: request.requestId, requestDigest, ...compiled }));
  const expectedOperation = serviceHostOperationId(space, engineRequestId);
  const terminal = (v: ServiceProposalTombstoneView) => (v.state === "refused" || v.state === "expired") && v.proposalId === proposalId
    && v.proposalDigest === value.proposalDigest && v.endpoint === endpoint && v.instanceId === instanceId && v.owner === owner
    && v.register.requestId === engineRequestId && v.register.requestDigest === expected && v.register.operationId === expectedOperation;
  if ("register" in value) {
    if (!terminal(value)) throw new Error(SERVICE_REGISTRATION_UNCONFIRMED);
    return;
  }
  if (value.state !== "proposed" || (status.status.state === "proposed" && value.proposalDigest !== status.status.proposalDigest)) throw new Error(SERVICE_REGISTRATION_UNCONFIRMED);
  const requestId = createHash("sha256").update(`daemon-registration-repair\0${serviceAuthorityRequestDigest(request)}\0${proposalId}\0${proposal.record.revision}`).digest("hex").slice(0, 32);
  const closed = await postServiceEndpointHost(host, { v: 1, kind: "service-endpoint-host", operation: "decide", requestId, input: {
    proposalId, expectedProposalRevision: proposal.record.revision, expectedNameRevision: 0, decision: "refuse", callerCeiling: [],
  } }, home, signal);
  if (closed.requestId !== requestId || closed.space !== space || closed.accountPublicKey !== accountPublicKey
    || closed.operation !== "decide" || closed.state !== "refused" || !("proposal" in closed) || !terminal(closed.proposal) || closed.debt?.length)
    throw new Error(SERVICE_REGISTRATION_UNCONFIRMED);
}
