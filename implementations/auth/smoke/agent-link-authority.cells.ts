import type { NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { agentIdentityKey, contractDigest, createEndpointStreams, mintLifecycleUid } from "@cotal-ai/core";
import { finalizeAgentMint, stageAgentMint, credRowKey } from "../src/credential-ledger.js";
import {
  activateLifecycle, freezeGate, observeGate, openLifecycleRegistry, readLifecycleHeadForOperation,
  registryStores, setCurrentRootCredential, type LifecycleRegistry,
} from "../src/lifecycle-registry.js";
import {
  bindAgentLinkIncarnation, readAgentLinkJournal, recordAgentLinkWinner, reserveAgentLinkJournal,
} from "../src/agent-link-authority.js";

export async function checkAgentLinkAuthority(
  nc: NatsConnection,
  reg: LifecycleRegistry,
  check: (name: string, value: boolean) => void,
  rejects: (name: string, fn: () => Promise<unknown>, code?: string) => Promise<void>,
): Promise<void> {
  const owner = `u_${"a".repeat(26)}`, actor = "linked", managerInstance = "fixture-manager";
  const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner, actor, managerInstance });
  const agentUid = `ag_${"a".repeat(26)}`, operationId = "a".repeat(32), rootId = "r".repeat(26);
  const target = { space: reg.space, agentUid, operationId, owner, actor, lifecycleUid };
  const proof = {
    kind: "owner" as const, principalRef: "fixture-installation", requestDigest: contractDigest(target),
    proofDigest: contractDigest("fixture-proof"),
  };
  // Owner question 5: pin the original custody and delegation, including an independent root.
  const binding = { incarnation: mintLifecycleUid(), custodianId: "fixture-custodian", managerInstance,
    originalDelegation: { kind: "independent" as const } };
  const plan = { ...target, authorization: proof, custody: binding, expectedIdentityRevision: 0, linkSeq: 1 };
  await reserveAgentLinkJournal(reg, plan);
  const reopened = await openLifecycleRegistry(nc, reg.space);
  check("link journal survives registry reopen", (await readAgentLinkJournal(reopened, target))?.row.stage === "reserved");
  await rejects("a substituted proof cannot recover or replace a journal", () => reserveAgentLinkJournal(reopened, {
    ...plan, authorization: { ...proof, proofDigest: contractDigest("wrong-proof") },
  }));
  await rejects("a proof cannot be replayed for another operation", () =>
    reserveAgentLinkJournal(reopened, { ...plan, operationId: "b".repeat(32) }));
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), "link-other");
  const other = await openLifecycleRegistry(nc, "link-other");
  await rejects("a proof from another space cannot write a journal", () => reserveAgentLinkJournal(other, plan));
  check("a matching operation in another space cannot read the journal", !await readAgentLinkJournal(other, { ...target, space: other.space }));

  await bindAgentLinkIncarnation(reg, target, proof.proofDigest, binding);
  await bindAgentLinkIncarnation(reopened, target, proof.proofDigest, binding);
  await rejects("a replay for a replacement incarnation cannot overwrite a binding", () =>
    bindAgentLinkIncarnation(reopened, target, proof.proofDigest, { ...binding, incarnation: mintLifecycleUid() }));
  await rejects("the bound incarnation refuses a different proof", () =>
    bindAgentLinkIncarnation(reopened, target, contractDigest("wrong-proof"), binding));

  const { authKv } = registryStores(reg);
  const identityRevision = await authKv.put(agentIdentityKey(agentUid), new TextEncoder().encode(JSON.stringify({
    v: 1, agentUid, owner, state: "active", linkSeq: 1,
    current: { lifecycleUid, actor, linkedAt: 1, via: "mint" }, createdAt: 1,
  })));
  // Prepare an ordinary ledger root for the exact revision check; no bearer is signed.
  const now = Date.now();
  const root = await stageAgentMint(reg, { lifecycleUid, credentialId: rootId,
    holderPrincipal: `${owner}.${actor}`, sourceChain: ["root"], exp: now + 60_000 });
  await finalizeAgentMint(reg, root);
  await setCurrentRootCredential(reg, { owner, actor, lifecycleUid, credentialId: rootId });
  const head = (await readLifecycleHeadForOperation(reg, owner, actor))!;
  const gate = (await observeGate(reg, lifecycleUid))!;
  const pins = { rootId, identityRevision, headRevision: head.revision, gateRevision: gate.revision,
    rootRevision: (await authKv.get(credRowKey(lifecycleUid, rootId)))!.revision };
  await rejects("a winner with a stale gate pin refuses", () =>
    recordAgentLinkWinner(reg, target, proof.proofDigest, { ...pins, gateRevision: gate.revision - 1 }, now));

  // Owner question 2: one ID winner, including concurrent attempts from independent registries.
  const [first, retry] = await Promise.all([
    recordAgentLinkWinner(reg, target, proof.proofDigest, pins, now),
    recordAgentLinkWinner(reopened, target, proof.proofDigest, pins, now),
  ]);
  check("a concurrent exact retry observes one durable winner", first === retry);
  const competing = { ...plan, agentUid: `ag_${"b".repeat(26)}`, operationId: "c".repeat(32),
    authorization: { ...proof, proofDigest: contractDigest("competing-proof") } };
  await reserveAgentLinkJournal(reg, competing);
  await rejects("another operation cannot bind the same lifecycle", () =>
    bindAgentLinkIncarnation(reg, competing, competing.authorization.proofDigest, binding));
  await freezeGate(reg, { lifecycleUid, revision: gate.revision,
    op: { kind: "retirement", opId: mintLifecycleUid() } });
  await rejects("a replay after the gate moves has no current release proof", () =>
    recordAgentLinkWinner(reg, target, proof.proofDigest, pins, now));
}
