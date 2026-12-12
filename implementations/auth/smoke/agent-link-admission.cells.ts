import { randomBytes } from "node:crypto";
import type { NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  agentIdentityKey, contractDigest, createEndpointStreams, epAuthBucket, EpEnvelopeError, mintAgentUid, mintLifecycleUid,
  parseAgentIdentityRecord,
} from "@cotal-ai/core";
import { finalizeAgentMint, stageAgentMint } from "../src/credential-ledger.js";
import {
  activateLifecycle, beginHeadRetirementWithinBarrier, completeHeadRetirementWithinBarrier, freezeGate, observeGate,
  openLifecycleRegistry, readLifecycleHeadForOperation, registryStores, retireGate, setCurrentRootCredential,
  type LifecycleRegistry,
} from "../src/lifecycle-registry.js";
import { ensureRootCredential } from "../src/root-credential.js";
import * as linkAuthority from "../src/agent-link-authority.js";

type Run = { owner: string; actor: string; lifecycleUid: string };
type Built = {
  commitAgentLinkAtRootMint?: (reg: LifecycleRegistry, run: Run, now: number) => Promise<unknown>;
  readAgentLinkSwitch?: (reg: LifecycleRegistry) => Promise<{ enabled: boolean; revision: number }>;
};
// Resolved by name so each cell reports its own result before the admission writer exists.
const built = linkAuthority as unknown as Built;
const commit = (reg: LifecycleRegistry, run: Run, now: number) => {
  if (!built.commitAgentLinkAtRootMint) throw new Error("commitAgentLinkAtRootMint is not built");
  return built.commitAgentLinkAtRootMint(reg, run, now);
};
const readSwitch = (reg: LifecycleRegistry) => {
  if (!built.readAgentLinkSwitch) throw new Error("readAgentLinkSwitch is not built");
  return built.readAgentLinkSwitch(reg);
};

const dec = new TextDecoder();
const enc = new TextEncoder();

export async function checkAgentLinkAdmission(
  nc: NatsConnection,
  check: (name: string, value: boolean, extra?: unknown) => void,
): Promise<void> {
  // Its own space: these cells retire and damage lifecycles that other suites must not scan.
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), "link-admission");
  const reg = await openLifecycleRegistry(nc, "link-admission");
  const owner = `u_${"c".repeat(26)}`, managerInstance = "fixture-manager";
  const { authKv } = registryStores(reg);
  const now = () => Date.now();

  // An authority refusal prints its code only: its sentence can name credential identifiers.
  const describe = (e: unknown) => e instanceof EpEnvelopeError ? `code ${e.code}` : e instanceof Error ? e.message : String(e);
  const cell = async (name: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) { check(name, false, `threw: ${describe(e)}`); }
  };
  // A refusal counts only as an authority envelope with an expected code.
  const refuses = async (name: string, fn: () => Promise<unknown>, codes: string[]) => {
    try {
      const value = await fn();
      // Report only that something came back: a returned value can be credential material.
      check(name, false, { returned: value !== undefined });
    } catch (e) {
      check(name, e instanceof EpEnvelopeError && codes.includes(e.code), describe(e));
    }
  };
  const json = async (key: string) => {
    const found = await authKv.get(key);
    return found?.operation === "PUT" ? { value: JSON.parse(dec.decode(found.value)) as Record<string, unknown>, revision: found.revision } : undefined;
  };
  const identity = async (agentUid: string) => {
    const found = await json(agentIdentityKey(agentUid));
    return found && { record: parseAgentIdentityRecord(agentIdentityKey(agentUid), found.value), revision: found.revision };
  };

  /** A lifecycle whose exact link journal is reserved and bound, as an admission producer leaves it. */
  const bound = async (actor: string, agentUid: string, expectedIdentityRevision: number, linkSeq: number) => {
    const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner, actor, managerInstance });
    const operationId = randomBytes(16).toString("hex");
    const target = { space: reg.space, agentUid, operationId, owner, actor, lifecycleUid };
    const authorization = {
      kind: "owner" as const, principalRef: "fixture-installation", requestDigest: contractDigest(target),
      proofDigest: contractDigest(["fixture-proof", operationId]),
    };
    const custody = { incarnation: mintLifecycleUid(), custodianId: "fixture-custodian", managerInstance,
      originalDelegation: { kind: "independent" as const } };
    await linkAuthority.reserveAgentLinkJournal(reg, { ...target, authorization, custody, expectedIdentityRevision, linkSeq });
    await linkAuthority.bindAgentLinkIncarnation(reg, target, authorization.proofDigest, custody);
    return { target, run: { owner, actor, lifecycleUid } };
  };
  /** The durable state a crash right after the head stamp leaves: no bearer was signed yet. */
  const stamped = async (run: Run) => {
    const credentialId = mintLifecycleUid();
    const staged = await stageAgentMint(reg, { lifecycleUid: run.lifecycleUid, credentialId,
      holderPrincipal: `${run.owner}.${run.actor}`, sourceChain: ["root"], exp: now() + 60_000 });
    await finalizeAgentMint(reg, staged);
    await setCurrentRootCredential(reg, { ...run, credentialId });
    return credentialId;
  };
  /** Drive the retirement barrier's own head and gate transitions; `complete` reaches terminal. */
  const retire = async (run: Run, complete: boolean) => {
    const opId = mintLifecycleUid();
    const gate = (await observeGate(reg, run.lifecycleUid))!;
    const frozen = await freezeGate(reg, { lifecycleUid: run.lifecycleUid, revision: gate.revision, op: { opId, kind: "retirement" } });
    await beginHeadRetirementWithinBarrier(reg, { ...run, opId });
    if (!complete) return;
    await retireGate(reg, { lifecycleUid: run.lifecycleUid, revision: frozen.revision, opId });
    await completeHeadRetirementWithinBarrier(reg, { ...run, opId });
  };
  /** A committed first link, the predecessor for the successor cells. */
  const linked = async (actor: string) => {
    const agentUid = mintAgentUid();
    const first = await bound(actor, agentUid, 0, 1);
    await stamped(first.run);
    await commit(reg, first.run, now());
    const committed = await identity(agentUid);
    if (!committed) throw new Error("the first link wrote no identity record");
    return { agentUid, first, committed };
  };

  // 1. The admission writer commits the record and the winner for a bound, stamped lifecycle.
  await cell("admission commits agentid v1 and the winner for the exact bound lifecycle", async () => {
    const agentUid = mintAgentUid();
    const { target, run } = await bound("admita", agentUid, 0, 1);
    await stamped(run);
    await commit(reg, run, now());
    const id = await identity(agentUid);
    const winner = await json(`agentlinkwinner.${agentUid}`);
    const journal = await linkAuthority.readAgentLinkJournal(reg, target);
    check("admission commits agentid v1 and the winner for the exact bound lifecycle",
      id?.record.linkSeq === 1 && id.record.state === "active" && id.record.owner === owner && id.record.current.via === "owner" &&
      id.record.current.lifecycleUid === run.lifecycleUid && id.record.current.actor === run.actor &&
      winner?.value.operationId === target.operationId && journal?.row.stage === "release-prepared",
      { linkSeq: id?.record.linkSeq, state: id?.record.state, winner: winner !== undefined, stage: journal?.row.stage });
  });

  // 2. A crash after the head stamp cannot let the fast path return the credential unlinked.
  await cell("a stamped bound lifecycle does not get its credential back unlinked", async () => {
    const { run } = await bound("admitb", mintAgentUid(), 0, 1);
    await stamped(run);
    await refuses("a stamped bound lifecycle does not get its credential back unlinked",
      () => ensureRootCredential(reg, { ...run, managerInstance }), ["failed-precondition"]);
  });

  // 3. Two authorities racing the same exact commit converge on one record and one winner.
  await cell("concurrent exact commits converge on one identity revision and one winner", async () => {
    const agentUid = mintAgentUid();
    const { run } = await bound("admitc", agentUid, 0, 1);
    await stamped(run);
    const other = await openLifecycleRegistry(nc, reg.space);
    const [a, b] = await Promise.all([commit(reg, run, now()), commit(other, run, now())]);
    const id = await identity(agentUid);
    check("concurrent exact commits converge on one identity revision and one winner",
      JSON.stringify(a) === JSON.stringify(b) && id?.record.linkSeq === 1 && id.record.current.lifecycleUid === run.lifecycleUid,
      { same: JSON.stringify(a) === JSON.stringify(b), linkSeq: id?.record.linkSeq });
  });

  // 4. A live predecessor holds the ID: the successor gets a conflict and the record is unchanged.
  await cell("a live predecessor makes a successor link a conflict", async () => {
    const { agentUid, committed } = await linked("admitd1");
    const successor = await bound("admitd2", agentUid, committed.revision, 2);
    await stamped(successor.run);
    await refuses("a live predecessor makes a successor link a conflict", () => commit(reg, successor.run, now()), ["conflict"]);
    check("a refused successor leaves the identity record unchanged", (await identity(agentUid))?.revision === committed.revision);
  });

  // 5. With the switch absent, a bound lifecycle holds before any root is minted.
  await cell("switch absent: a bound lifecycle holds before the first root mint", async () => {
    const { run } = await bound("admite", mintAgentUid(), 0, 1);
    await refuses("switch absent: a bound lifecycle holds before the first root mint",
      () => ensureRootCredential(reg, { ...run, managerInstance }), ["failed-precondition"]);
    const head = await readLifecycleHeadForOperation(reg, owner, run.actor);
    check("a held first mint stamps no root credential", head?.mapping.currentCredentialId === undefined,
      { stamped: head?.mapping.currentCredentialId !== undefined });
  });

  // 6. Unknown settlement holds: a retiring or unreadable predecessor never yields a new link.
  await cell("a retiring predecessor holds the successor link", async () => {
    const { agentUid, first, committed } = await linked("admitf1");
    await retire(first.run, false);
    const successor = await bound("admitf2", agentUid, committed.revision, 2);
    await stamped(successor.run);
    await refuses("a retiring predecessor holds the successor link", () => commit(reg, successor.run, now()), ["unavailable"]);
    check("a held successor leaves the identity record unchanged", (await identity(agentUid))?.revision === committed.revision);
  });
  await cell("an unreadable predecessor gate holds the successor link", async () => {
    const { agentUid, first, committed } = await linked("admitg1");
    await authKv.delete(`gate.${first.run.lifecycleUid}`);
    const successor = await bound("admitg2", agentUid, committed.revision, 2);
    await stamped(successor.run);
    await refuses("an unreadable predecessor gate holds the successor link", () => commit(reg, successor.run, now()),
      ["unavailable", "failed-precondition"]);
    check("an unreadable predecessor leaves the identity record unchanged", (await identity(agentUid))?.revision === committed.revision);
  });

  // 7. An already retired predecessor (head and gate) lets the successor take linkSeq + 1.
  await cell("a retired predecessor lets the successor commit linkSeq 2", async () => {
    const { agentUid, first, committed } = await linked("admith1");
    await retire(first.run, true);
    const successor = await bound("admith2", agentUid, committed.revision, 2);
    await stamped(successor.run);
    await commit(reg, successor.run, now());
    const id = await identity(agentUid);
    const winner = await json(`agentlinkwinner.${agentUid}`);
    check("a retired predecessor lets the successor commit linkSeq 2",
      id?.record.linkSeq === 2 && id.record.current.lifecycleUid === successor.run.lifecycleUid &&
      winner?.value.operationId === successor.target.operationId,
      { linkSeq: id?.record.linkSeq, successor: id?.record.current.lifecycleUid === successor.run.lifecycleUid, winner: winner !== undefined });
  });

  // 8. An unbound lifecycle mints exactly as before and writes no link rows.
  await cell("an unbound lifecycle mints as before and writes no link rows", async () => {
    const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner, actor: "admiti", managerInstance });
    const credentialId = await ensureRootCredential(reg, { owner, actor: "admiti", lifecycleUid, managerInstance });
    const head = await readLifecycleHeadForOperation(reg, owner, "admiti");
    check("an unbound lifecycle mints as before and writes no link rows",
      head?.mapping.currentCredentialId === credentialId && await json(`agentlinkbinding.${lifecycleUid}`) === undefined,
      { stamped: head?.mapping.currentCredentialId === credentialId });
  });

  // A deletion marker is never absence: an unbound lifecycle with one on its binding key refuses.
  await cell("a deletion marker on an unbound lifecycle's binding key refuses", async () => {
    const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner, actor: "admitj", managerInstance });
    await authKv.delete(`agentlinkbinding.${lifecycleUid}`);
    await refuses("a deletion marker on an unbound lifecycle's binding key refuses",
      () => ensureRootCredential(reg, { owner, actor: "admitj", lifecycleUid, managerInstance }), ["failed-precondition"]);
  });

  // Runs unchanged on main as the baseline: an unreadable auth store refused an unbound mint
  // there too, so the binding read adds no new refusal for a lifecycle that never needed it.
  await cell("an unbound lifecycle with an unreadable auth store refuses as main does", async () => {
    const space = "link-unreadable";
    const jsm = await jetstreamManager(nc);
    await createEndpointStreams(jsm, new Kvm(nc), space);
    const lost = await openLifecycleRegistry(nc, space);
    const { mapping: { lifecycleUid } } = await activateLifecycle(lost, { owner, actor: "admitk", managerInstance });
    await jsm.streams.delete(`KV_${epAuthBucket(space)}`);
    let returned = false;
    try {
      await ensureRootCredential(lost, { owner, actor: "admitk", lifecycleUid, managerInstance });
      returned = true;
    } catch { /* The refusal itself is the expected outcome on both builds. */ }
    const head = await readLifecycleHeadForOperation(lost, owner, "admitk");
    check("an unbound lifecycle with an unreadable auth store refuses as main does",
      !returned && head?.mapping.state === "active" && head.mapping.currentCredentialId === undefined,
      { returned, stamped: head?.mapping.currentCredentialId !== undefined });
  });

  // The switch: absent means off, an unknown shape throws, and this release refuses "enabled".
  // Each shape is its own check so a later red names the shape that broke.
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), "link-switch");
  const own = await openLifecycleRegistry(nc, "link-switch");
  const switchKv = registryStores(own).authKv;
  const putSwitch = (value: unknown) => switchKv.put("agentlink.enable", enc.encode(JSON.stringify(value)));
  await cell("an absent agent link switch reads as off", async () => {
    const off = await readSwitch(own);
    check("an absent agent link switch reads as off", off.enabled === false && off.revision === 0, off);
  });
  await cell("a stored off agent link switch reads as off at its revision", async () => {
    const written = await putSwitch({ v: 1, enabled: false });
    const stored = await readSwitch(own);
    check("a stored off agent link switch reads as off at its revision", stored.enabled === false && stored.revision === written, stored);
  });
  await cell("this release refuses an enabled agent link switch", async () => {
    await putSwitch({ v: 1, enabled: true });
    await refuses("this release refuses an enabled agent link switch", () => readSwitch(own), ["failed-precondition"]);
  });
  await cell("an unknown agent link switch shape refuses", async () => {
    await putSwitch({ v: 2, enabled: false });
    await refuses("an unknown agent link switch shape refuses", () => readSwitch(own), ["failed-precondition"]);
  });
}
