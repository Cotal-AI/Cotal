import { isDeepStrictEqual } from "node:util";
import type { NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { actorLedgerSource, ensureIssuedStores, epAuthBucket, epRequestObservationFilter, epRequestSubject, issuedBucket, mintGeneration,
  mintLifecycleUid, openIssuedStore } from "@cotal-ai/core";
import { assertWithinRunDelegation, findManagedActor, grantActor, ledgerActorSourceIsLive, withManagedGrantTransaction } from "../src/ledger.js";
import { assertManagedParentContinuity, captureManagedParent, verifyIssuedSpawnDelegation } from "../src/managed-parent-edge.js";
import { resolveRemoteSpawner } from "../src/managed-agent-enrollment.js";
import type { RemoteManagedAgentEnrollmentRequest } from "@cotal-ai/core";
import { captureGrantOccurrence, readParentAdmission, recordParentAdmission } from "../src/managed-parent-admission.js";
import { authorizeChildHandoff, consumeChildHandoff } from "../src/managed-child-handoff.js";
import { assertParentAdmissionCeiling } from "../src/managed-parent-edge.js";

export async function checkManagedParentEdge(nc: NatsConnection, space: string, dir: string,
  check: (label: string, passed: boolean) => void, rejects: (label: string, fn: () => unknown) => Promise<void>): Promise<void> {
  const jsm = await jetstreamManager(nc), kvm = new Kvm(nc);
  await ensureIssuedStores(jsm, kvm, space);
  const issued = openIssuedStore(await kvm.open(issuedBucket(space)), jsm, space);
  const owner = `u_${"p".repeat(26)}`;
  const ceiling = { scope: ["spawn"], allowSubscribe: [], allowPublish: [] };
  const root = grantActor(dir, { owner, actor: "delegator", ...ceiling });
  const rootCaller = { owner, actor: root.actor, uid: root.lifecycleUid! };
  const rootOccurrence = captureGrantOccurrence(dir, rootCaller)?.grantOccurrence;
  const malformedCeilings = [
    { scope: "admin", allowSubscribe: [], allowPublish: [] },
    { scope: ["admin", 1], allowSubscribe: [], allowPublish: [] },
    { scope: ["admin"], allowSubscribe: ["a.>.b"], allowPublish: [] },
    { scope: ["admin"], allowSubscribe: [], allowPublish: [], extra: true },
  ];
  for (const [index, raw] of malformedCeilings.entries()) {
    const key = `malformed-ceiling-${index}`;
    recordParentAdmission(dir, space, "spawn", key, { ...captureGrantOccurrence(dir, rootCaller)!, ceiling: raw as never });
    check("malformed persisted delegation ceiling cannot attest", readParentAdmission(dir, space, "spawn", key)?.ceiling === undefined);
  }
  const handoffs = await kvm.open(epAuthBucket(space));
  let live = true;
  let checked = 0;
  const confirm = async () => { checked++; return live; };
  const handoffKey = "fixture-observed-start";
  check("a live start durably admits its exact child", await authorizeChildHandoff(handoffs, space, handoffKey, { actor: "one" }, confirm));
  live = false;
  check("an exact retry can use the completed handoff after admission closes",
    await authorizeChildHandoff(handoffs, space, handoffKey, { actor: "one" }, confirm) && checked === 2);
  check("another enrollment cannot claim the same start", !await authorizeChildHandoff(handoffs, space, handoffKey, { actor: "two" }, confirm));
  check("an admission closed before handoff gets no edge", !await authorizeChildHandoff(handoffs, space, "closed", { actor: "one" }, confirm));
  live = true;
  check("closing after the first live read prevents handoff completion",
    !await authorizeChildHandoff(handoffs, space, "closed-during-handoff", { actor: "one" }, async () => {
      const current = live;
      live = false;
      return current;
    }));
  check("the admitted start can commit one grant", await consumeChildHandoff(handoffs, space, handoffKey));
  check("a consumed start cannot create a replacement grant", !await consumeChildHandoff(handoffs, space, handoffKey));
  await rejects("an admission cannot hand down a channel outside its own ceiling", () => assertParentAdmissionCeiling(
    rootCaller, ceiling, { owner, actor: "one", ...ceiling, allowPublish: ["general"] }, false, assertWithinRunDelegation));
  withManagedGrantTransaction(dir, tx => tx.relabelInteractive(owner, root.actor, "Display only"));
  check("relabel preserves the original authority occurrence", rootOccurrence !== undefined &&
    captureGrantOccurrence(dir, rootCaller)?.grantOccurrence === rootOccurrence);
  const observed = new Set<string>();
  const sub = nc.subscribe(epRequestObservationFilter(space, { route: "one", endpoint: "manager", command: "spawn", issued: true }),
    { callback: (_error, message) => { observed.add(message.subject); } });
  await nc.flush();
  const delegate = async (parent: { actor: string; lifecycleUid?: string }, actor: string, proven = true, beforeCommit?: () => void) => {
    const caller = { owner, actor: parent.actor, uid: parent.lifecycleUid!, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) };
    const subject = epRequestSubject(space, { route: { mode: "one" }, endpoint: "manager", command: "spawn", caller, nonce: mintLifecycleUid() });
    const staged = await issued.stage({ version: 1, ref: { space, ...caller }, sources: [actorLedgerSource(space, owner, caller.actor, caller.uid)],
      permissions: { publish: { allow: { mode: "patterns", patterns: [subject, `cotal.${space}.>`] }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } } });
    await issued.release(staged, async () => {});
    const occurrence = captureGrantOccurrence(dir, caller);
    if (proven && occurrence && actor !== "crash") recordParentAdmission(dir, space, "spawn", subject, occurrence);
    const child = { owner, actor, lifecycleUid: mintLifecycleUid(), ...ceiling, parent: `${owner}.${parent.actor}`,
      tokenHash: "a".repeat(64), custody: { kind: "remote-manager" as const, instanceId: "a".repeat(26) } };
    nc.publish(subject);
    await nc.flush();
    const request: RemoteManagedAgentEnrollmentRequest = {
      v: 1, kind: "manager-managed-agent-enrollment", space, actor: parent.actor,
      instanceId: child.custody.instanceId, managerLifecycleUid: mintLifecycleUid(), requestId: mintLifecycleUid(),
      registrationProof: `sha256:${"a".repeat(64)}`, serveEpoch: 1,
      identities: { supervisor: { id: "fixture-supervisor" }, executor: { id: "fixture-executor" },
        serve: { id: "fixture-serve" }, goalWriter: { id: "fixture-goals" }, sessionLedger: { id: "fixture-sessions" } },
      target: { actor, tokenHash: child.tokenHash }, ...(proven ? { spawn: { served: subject } } : {}),
    };
    const spawner = await resolveRemoteSpawner({ request, owner, takeObserved: async key => observed.delete(key), readAdmission: async () => undefined });
    const verified = spawner.proof && await verifyIssuedSpawnDelegation(issued, async source => ledgerActorSourceIsLive(dir)(source),
      space, spawner.proof.caller, subject);
    const admission = readParentAdmission(dir, space, "spawn", subject);
    beforeCommit?.();
    return withManagedGrantTransaction(dir, tx => tx.grantManaged(child, false,
      verified && admission && captureManagedParent(tx.read, space, child, { ...verified, grantOccurrence: admission.grantOccurrence }, false, assertWithinRunDelegation, dir)));
  };
  const middle = await delegate(root, "intermediate");
  const leaf = await delegate(middle, "leaf");
  check("verified hosted grant stores its immediate parent and ceiling", findManagedActor(dir, owner, leaf.actor)?.originalDelegation?.parent.lifecycleUid === middle.lifecycleUid);
  const retained = () => withManagedGrantTransaction(dir, tx =>
    assertManagedParentContinuity(tx.read, space, leaf.originalDelegation!, false, assertWithinRunDelegation, dir));
  retained();
  withManagedGrantTransaction(dir, tx => tx.relabelInteractive(owner, root.actor, "Still the same authority"));
  retained();
  const legacy = await delegate(root, "legacy", false);
  check("alias-only grant carries no new edge", findManagedActor(dir, owner, legacy.actor)?.originalDelegation === undefined);
  const crash = await delegate(root, "crash");
  check("an observed start without a durable association keeps its legacy grant", crash.originalDelegation === undefined);
  check("an alias-only managed ancestor cannot attest an edge", (await delegate(legacy, "unproved")).originalDelegation === undefined);
  grantActor(dir, { ...root, scope: [] });
  await rejects("a narrowed intermediate ancestor cannot delegate its old ceiling", () => delegate(middle, "narrowed"));
  await rejects("a retained child cannot use a narrowed ancestor's old ceiling", retained);
  const replacement = grantActor(dir, { owner, actor: root.actor, ...ceiling });
  check("the replacement grant has a new lifecycle", replacement.lifecycleUid !== root.lifecycleUid);
  const child = await delegate(middle, "reused");
  const stored = findManagedActor(dir, owner, child.actor);
  check("a reused ancestor alias leaves the new child enrolled without an attested edge",
    stored !== undefined && stored.lifecycleUid === child.lifecycleUid && stored.parent === `${owner}.${middle.actor}` &&
    stored.originalDelegation === undefined && child.originalDelegation === undefined);
  check("a reused ancestor alias does not repair the original parent edge",
    middle.originalDelegation !== undefined && isDeepStrictEqual(findManagedActor(dir, owner, middle.actor)?.originalDelegation, middle.originalDelegation));
  await rejects("a retained child cannot adopt a successor at its ancestor's alias", retained);
  const current = grantActor(dir, { owner, actor: root.actor, ...ceiling });
  const raced = await delegate(current, "raced", true, () => {
    grantActor(dir, { owner, actor: current.actor, lifecycleUid: current.lifecycleUid, ...ceiling });
  });
  check("a parent change after observation cannot attest the new grant", raced.originalDelegation === undefined);
  sub.unsubscribe();
}
