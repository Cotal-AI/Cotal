import { createHash } from "node:crypto";
import { contractDigest, serviceEndpointActor, type ServiceUidCustodyV1 } from "@cotal-ai/core";
import type { VerifiedComputerAssertion } from "./computer-assertion.js";
import { computerNameKey, MACHINE_STATUS_ENDPOINT } from "./native-service-name.js";
import { approvedServiceGateRow } from "./native-service-gate.js";
import { runServiceBootstrap, sealServiceBootstrapIntent, serviceAssignmentGate } from "./service-custody.js";
import { assignmentKey, put, read, readAdmission, readAssignment, S2A_MAX_REDECIDE, type Inv } from "./service-host-kernel.js";
import type { ServiceHostScopeTarget } from "./service-host-ops.js";
import { parseServiceAssignmentRecord, enc, type Assignment } from "./service-host-records.js";
import { readRegistryServiceRoot } from "./service-root-reader.js";
import { bounded, context, endpoint, Held, held, write } from "./service-write.js";

type Result = "asserted" | "legacy" | "computer-assertion-required" | "computer-assertion-mismatch" | "computer-assertion-expired" | "permission-denied" | "approval-revoked" | "unavailable";
type Current = Extract<Assignment, { state: "bound" }>;
interface Deps {
  space: string;
  accountPublicKey: string;
  interactive(owner: string): boolean;
  discoveryCtx(step: string): ReturnType<typeof context>;
  invoke<T>(target: ServiceHostScopeTarget, run: (inv: Inv) => Promise<T>, deadlineMs?: number): Promise<T>;
}
const hex = (value: string) => createHash("sha256").update(value).digest("hex");
const live = (p: VerifiedComputerAssertion) => p.expiresAt * 1000 > Date.now();
const asComputer = (p: VerifiedComputerAssertion) => ({ id: p.computerId, generation: p.registrationId, jkt: p.jkt, expiresAt: p.expiresAt });

/** The global selector CAS is shared with the legacy approval path. A computer-only name is
 * written only after that CAS, and never shadows an existing legacy assignment. */
export function computerServiceAdmission(deps: Deps) {
  const { space, accountPublicKey, interactive, invoke, discoveryCtx } = deps;
  const account = { accountPublicKey, space };
  return async (owner: string, instanceId: string, proof: VerifiedComputerAssertion | undefined, register: boolean): Promise<Result> => {
    const e = MACHINE_STATUS_ENDPOINT;
    try {
      const existing = await readAssignment(discoveryCtx("computer-discovery"), e, instanceId);
      if (existing.state === "value") {
        if (existing.row.state !== "bound" || existing.row.cancel !== null) return proof ? "approval-revoked" : "legacy";
        if (existing.row.computer === undefined) return "legacy";
        if (existing.row.owner !== owner) return "computer-assertion-mismatch";
        if (!proof) return "computer-assertion-required";
      } else if (!proof || !register) return "legacy";
      if (!proof || !interactive(owner)) return "permission-denied";
      if (!live(proof)) return "computer-assertion-expired";
      const requestDigest = contractDigest({ kind: "computer-service-binding", ...account, owner, instanceId, computerId: proof.computerId });
      const operationId = hex(requestDigest).slice(0, 32);
      const lifecycleUid = existing.state === "value" && existing.row.state === "bound" ? existing.row.reservation.native.lifecycleUid : hex(`lifecycle:${requestDigest}`).slice(0, 32);
      return await invoke({ operation: "computer-bind", operationId, proposalId: null, owner, endpoint: e, instanceId, lifecycleUid },
        async inv => apply(inv, owner, instanceId, proof, operationId, lifecycleUid, requestDigest, register), Math.min(Date.now() + 5000, proof.expiresAt * 1000));
    } catch (error) { if (error instanceof Held) return "unavailable"; throw error; }
  };

  async function apply(inv: Inv, owner: string, instanceId: string, proof: VerifiedComputerAssertion, operationId: string, lifecycleUid: string,
    requestDigest: string, register: boolean): Promise<Result> {
    const e = MACHINE_STATUS_ENDPOINT, ctx = context(inv.h, inv.endMs);
    ctx.step = "computer-assignment";
    const admission = await readAdmission(ctx);
    if (admission.state !== "value" || admission.row.state !== "open" || !interactive(owner)) return "permission-denied";
    for (let n = 0; n < S2A_MAX_REDECIDE; n++) {
      if (!live(proof)) return "computer-assertion-expired";
      const existing = await readAssignment(ctx, e, instanceId);
      if (existing.state === "absent") {
        if (!register) return "legacy";
        const reservation: ServiceUidCustodyV1 = { v: 1, kind: "native-service-uid", native: { ...account, lifecycleUid },
          assignment: { owner, actor: serviceEndpointActor({ ...account, owner, endpoint: e, instanceId }), endpoint: e, instanceId, duty: "serve" },
          creation: { operationId, requestDigest } };
        const row: Current = { v: 1, kind: "service-assignment", state: "bound", owner, endpoint: e, instanceId,
          proposalId: requestDigest.slice("sha256:".length), assignmentDigest: contractDigest(reservation), reservation,
          creation: { operationId }, cancel: null, computer: asComputer(proof) };
        await put(ctx, assignmentKey(e, instanceId), row, parseServiceAssignmentRecord);
        continue;
      }
      const row = existing.row;
      if (row.state !== "bound" || row.cancel !== null) return "approval-revoked";
      if (!row.computer) return "legacy";
      if (row.owner !== owner || row.computer.id !== proof.computerId || row.computer.generation > proof.registrationId
        || (row.computer.generation === proof.registrationId && row.computer.jkt !== proof.jkt)) return "computer-assertion-mismatch";
      if (row.computer.generation < proof.registrationId || row.computer.expiresAt < proof.expiresAt) {
        await put(ctx, assignmentKey(e, instanceId), { ...row, computer: asComputer(proof) }, parseServiceAssignmentRecord, existing);
        continue;
      }
      return authorize(inv, row, proof);
    }
    return held("contention", ctx.step);
  }

  async function authorize(inv: Inv, row: Current, proof: VerifiedComputerAssertion): Promise<Result> {
    const ctx = context(inv.h, inv.endMs), { owner, instanceId, reservation } = row;
    const { binding, epgate } = serviceAssignmentGate(inv.host, reservation);
    const key = computerNameKey(instanceId);
    const name = { v: 1, kind: "service-name", ...account, endpoint: row.endpoint, owner,
      claimReference: `computer:${row.computer!.id}`, requestId: reservation.creation.operationId, requestDigest: reservation.creation.requestDigest };
    ctx.step = "computer-name";
    const readName = () => read(ctx, key, "computer name", raw => {
      if (contractDigest(raw) !== contractDigest(name)) throw new Error("another computer holds the name binding");
      return name;
    });
    let found = await readName();
    if (found.state === "absent") {
      await write(ctx, "auth", key, enc.encode(JSON.stringify(name)), { create: true });
      found = await readName();
      if (found.state === "absent") return "unavailable";
    }
    ctx.step = "computer-approval";
    const approvalDigest = contractDigest({ kind: "computer-service-authority", assignmentDigest: row.assignmentDigest });
    for (let n = 0; n < S2A_MAX_REDECIDE; n++) {
      const gate = await endpoint(ctx, { epgate });
      if (!live(proof)) return "computer-assertion-expired";
      if (gate.kind === "approved") return gate.row.serviceAuthority.approvalDigest === approvalDigest ? "asserted" : "computer-assertion-mismatch";
      if (gate.kind === "revoked") return "approval-revoked";
      if (gate.kind === "foreign") return "computer-assertion-mismatch";
      const current = await readAssignment(ctx, row.endpoint, instanceId);
      if (current.state !== "value" || current.row.state !== "bound" || current.row.cancel !== null || !interactive(owner)) return "permission-denied";
      const boot = await runServiceBootstrap(sealServiceBootstrapIntent(inv.host, { reservation, notAfterMs: inv.endMs }));
      if (boot.kind !== "active") return boot.kind === "endpoint-revoked" || boot.kind === "cancelled" ? "approval-revoked" : "unavailable";
      const g = await endpoint(ctx, { epgate });
      if (g.kind !== "pending") continue;
      const root = await bounded(ctx, () => readRegistryServiceRoot(inv.h.registry, binding, boot.root.credentialId, Date.now()));
      if (!root.ok || !live(proof) || !interactive(owner)) return "unavailable";
      const next = approvedServiceGateRow(g.row, { rootCredentialId: boot.root.credentialId, approvalDigest,
        nameAuthorityRevision: found.revision, approvalExpiresAt: null,
        callerCeiling: [{ endpoint: row.endpoint, command: "machine-status", instanceId, instanceOnly: true }] }, root.value.expiresAt, Date.now());
      await write(ctx, "auth", epgate.key, enc.encode(JSON.stringify(next)), { revision: g.revision, preimage: g.bytes });
    }
    return held("contention", ctx.step);
  }
}
