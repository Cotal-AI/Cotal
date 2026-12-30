import type { MsgRequest } from "@nats-io/jetstream";
import { canonicalJson, EpEnvelopeError, epAuthBucket, serviceEndpointActor } from "@cotal-ai/core";
import { serviceGateRows, type ServiceAssignmentBinding, type ServiceGateRows } from "./native-service-gate.js";
import { serviceAssignmentGate } from "./service-custody.js";
import type { ServiceApprovalResult, ServiceHostRequest, ServiceInstanceView, ServiceNameView } from "./service-host-contract.js";
import { denied, nameOf, outcomeOf, read, readAssignment, readOp, readProposal, type Arms } from "./service-host-kernel.js";
import { parseServiceAssignmentRecord, type Assignment, type Proposal } from "./service-host-records.js";
import type { serviceHostServing } from "./service-host-serving.js";
import { bounded, endpoint, Held, held, type Ctx, type ServiceCustodyHost } from "./service-write.js";

type ReadOut = { state: "present"; record: { value: ServiceInstanceView; revision: number } } | { state: "absent" } | Arms;
type InstancePage = { state: "page"; records: Array<{ value: ServiceInstanceView; revision: number }>; nextCursor: string | null } | Arms;

export async function assignmentInCurrentBinding(ctx: Ctx, assignment: Assignment): Promise<boolean> {
  const current = await nameOf(ctx, assignment.endpoint);
  if (!current || current.owner !== assignment.owner) return false;
  const proposal = await readProposal(ctx, assignment.proposalId);
  if (proposal.state !== "value") return false;
  const p = proposal.row;
  if (p.proposalId !== assignment.proposalId || p.owner !== assignment.owner || p.endpoint !== assignment.endpoint || p.instanceId !== assignment.instanceId) return false;
  return proposalInCurrentBinding(ctx, p, current, assignment);
}

export async function proposalInCurrentBinding(ctx: Ctx, proposal: Proposal, current?: ServiceNameView,
  assignment?: Assignment): Promise<boolean> {
  if (!current || current.endpoint !== proposal.endpoint || current.owner !== proposal.owner) return false;
  if (proposal.nameBinding) return proposal.nameBinding.revision === current.revision && proposal.nameBinding.requestId === current.requestId;
  // An older proposal supplies no binding on its own. A completed approval pins the name revision.
  if (proposal.kind !== "service-proposal-terminal" || proposal.state !== "approved") return false;
  const found = assignment ?? await readAssignment(ctx, proposal.endpoint, proposal.instanceId).then((row) => row.state === "value" ? row.row : undefined);
  if (!found || found.proposalId !== proposal.proposalId || found.owner !== proposal.owner || found.endpoint !== proposal.endpoint ||
      found.instanceId !== proposal.instanceId) return false;
  const approval = await retainedApproval(ctx, found, proposal);
  return approval !== undefined && approval.nameAuthorityRevision === current.revision;
}

async function retainedApproval(ctx: Ctx, assignment: Assignment, proposal: Proposal): Promise<ServiceApprovalResult | undefined> {
  if (proposal.kind !== "service-proposal-terminal" || proposal.state !== "approved" || proposal.operationId === null) return undefined;
  const operation = await readOp(ctx, proposal.operationId);
  if (operation.state !== "value" || operation.row.operation !== "decide" || operation.row.operationId !== proposal.operationId ||
      operation.row.account.space !== ctx.h.space || operation.row.account.accountPublicKey !== ctx.h.accountPublicKey ||
      operation.row.projection.subjectOwner !== assignment.owner || operation.row.projection.proposalId !== assignment.proposalId ||
      operation.row.projection.endpoint !== assignment.endpoint || operation.row.projection.instanceId !== assignment.instanceId) return undefined;
  const outcome = outcomeOf(operation.row);
  if (outcome?.state !== "complete" || !("approvalDigest" in outcome.result)) return undefined;
  const approval = outcome.result;
  if (approval.operationId !== proposal.operationId || approval.proposalId !== assignment.proposalId ||
      approval.proposalDigest !== proposal.proposalDigest || approval.assignment.endpoint !== assignment.endpoint ||
      approval.assignment.instanceId !== assignment.instanceId || approval.assignment.assignmentDigest !== assignment.assignmentDigest ||
      approval.approvalDigest !== proposal.approvalDigest) return undefined;
  return approval;
}

export function serviceHostInstances(deps: { space: string; accountPublicKey: string; host: ServiceCustodyHost; releaseSupported: boolean;
  discoveryCtx(step: string): Ctx } & Pick<ReturnType<typeof serviceHostServing>, "stampWitness" | "reportedAt">) {
  const { space, accountPublicKey, host, releaseSupported, discoveryCtx, stampWitness, reportedAt } = deps;

  /** One assignment's public view, with a leader read of its current endpoint gate, status and name. */
  async function instanceView(ctx: Ctx, a: Assignment): Promise<ServiceInstanceView> {
    let binding: ServiceAssignmentBinding, epgate: ServiceGateRows;
    if (a.state === "bound") ({ binding, epgate } = serviceAssignmentGate(host, a.reservation));
    else {
      const proposal = await readProposal(ctx, a.proposalId);
      if (proposal.state === "absent" || proposal.row.kind !== "service-proposal-terminal" || proposal.row.state !== "approved" || proposal.row.operationId === null)
        return held("assignment-inconsistent", ctx.step, "the fenced assignment has no retained approval");
      const approval = await retainedApproval(ctx, a, proposal.row);
      if (!approval) return held("assignment-inconsistent", ctx.step, "the fenced assignment has no matching retained approval result");
      binding = { accountPublicKey, space, owner: a.owner, endpoint: a.endpoint, instanceId: a.instanceId,
        lifecycleUid: approval.assignment.lifecycleUid, assignmentDigest: a.assignmentDigest };
      epgate = serviceGateRows(ctx.h.registry, binding);
    }
    const principal = { owner: a.owner, actor: serviceEndpointActor(binding), lifecycleUid: binding.lifecycleUid };
    const name = await nameOf(ctx, a.endpoint), nameBinding = name?.owner === a.owner ? name : null;
    const gate = await endpoint(ctx, { epgate });
    if (gate.kind === "absent" || gate.kind === "pending") {
      if (a.state === "fenced") return held("assignment-inconsistent", ctx.step, "the fenced assignment has no retired endpoint gate");
      return { assignmentDigest: a.assignmentDigest, principal, endpoint: a.endpoint, instanceId: a.instanceId,
        state: a.cancel === null ? "pending-root" : "revoking", rootCredentialId: null, rootExpiresAt: null, approvalDigest: null, approvalExpiresAt: null,
        activationIssued: false, witness: null, nameBinding };
    }
    if (gate.kind === "foreign") return held("assignment-inconsistent", ctx.step, "the endpoint gate belongs to another assignment");
    const authority = gate.row.serviceAuthority, witness = stampWitness(ctx, binding, gate.row) ?? null;
    let state: ServiceInstanceView["state"];
    if (a.state === "fenced") state = "retired";
    else if (a.cancel !== null || gate.kind === "revoked") state = "revoking";
    else if (authority.pendingRegistration !== undefined) state = "registering";
    else if (witness === null) state = "approved-unregistered";
    else state = await reportedAt(ctx, witness) === undefined ? "registered" : "ready";
    return { assignmentDigest: a.assignmentDigest, principal, endpoint: a.endpoint, instanceId: a.instanceId, state,
      rootCredentialId: authority.rootCredentialId, rootExpiresAt: authority.rootExpiresAt, approvalDigest: authority.approvalDigest,
      approvalExpiresAt: authority.approvalExpiresAt, activationIssued: authority.activationIssued, witness, nameBinding };
  }

  async function instanceRead(req: Extract<ServiceHostRequest, { operation: "instance-read" }>): Promise<ReadOut> {
    try {
      const ctx = discoveryCtx("instance-read"), a = await readAssignment(ctx, req.input.endpoint, req.input.instanceId);
      if (a.state === "absent" || (req.granter.kind === "owner" && a.row.owner !== req.granter.owner)) return { state: "absent" };
      if (releaseSupported && req.granter.kind === "owner" && !await assignmentInCurrentBinding(ctx, a.row)) return { state: "absent" };
      return { state: "present", record: { value: await instanceView(ctx, a.row), revision: a.revision } };
    } catch (err) { if (err instanceof Held || err instanceof EpEnvelopeError) return denied("unavailable"); throw err; }
  }

  const instanceCursor = (ownerFilter: string | null, afterSeq: number) =>
    Buffer.from(canonicalJson({ v: 1, op: "instance-list", accountPublicKey, space, owner: ownerFilter, afterSeq }), "utf8").toString("base64url");

  async function instanceList(req: Extract<ServiceHostRequest, { operation: "instance-list" }>): Promise<InstancePage> {
    const requestedOwner = req.input.owner;
    if (req.granter.kind === "owner" && requestedOwner !== null && requestedOwner !== req.granter.owner)
      return { state: "page", records: [], nextCursor: null };
    const ownerFilter = req.granter.kind === "owner" ? req.granter.owner : requestedOwner;
    let afterSeq = 0;
    if (req.input.cursor !== null) {
      try { afterSeq = (JSON.parse(Buffer.from(req.input.cursor, "base64url").toString("utf8")) as { afterSeq: number })?.afterSeq; } catch { return denied("bad-request"); }
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || instanceCursor(ownerFilter, afterSeq) !== req.input.cursor) return denied("bad-request");
    }
    try {
      const ctx = discoveryCtx("instance-list"), records: Array<{ value: ServiceInstanceView; revision: number }> = [];
      const bucket = epAuthBucket(space), prefix = `$KV.${bucket}.`, filter = `${prefix}svcasg.*.*`;
      let seq = afterSeq + 1, lastIncluded = afterSeq;
      for (;;) {
        const next = await bounded(ctx, () => ctx.jsm.streams.getMessage(`KV_${bucket}`, { seq, next_by_subj: filter } as unknown as MsgRequest));
        if (!next.ok) {
          if ("error" in next && (next.error as { code?: unknown })?.code === 10037) return { state: "page", records, nextCursor: null };
          return denied("unavailable");
        }
        const m = next.value;
        if (!m) return { state: "page", records, nextCursor: null };
        seq = m.seq + 1;
        const key = m.subject.slice(prefix.length), current = await read(ctx, key, "assignment", parseServiceAssignmentRecord);
        if (current.state === "absent" || current.revision !== m.seq || (ownerFilter !== null && current.row.owner !== ownerFilter)) continue;
        if (releaseSupported && req.granter.kind === "owner" && !await assignmentInCurrentBinding(ctx, current.row)) continue;
        if (records.length === req.input.limit) return { state: "page", records, nextCursor: instanceCursor(ownerFilter, lastIncluded) };
        records.push({ value: await instanceView(ctx, current.row), revision: current.revision });
        lastIncluded = m.seq;
      }
    } catch (err) { if (err instanceof Held || err instanceof EpEnvelopeError) return denied("unavailable"); throw err; }
  }

  return { instanceRead, instanceList };
}
