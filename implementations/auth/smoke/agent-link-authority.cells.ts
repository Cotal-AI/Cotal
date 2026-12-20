import { randomBytes } from "node:crypto";
import type { NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  agentChainKey, agentIdentityKey, canonicalJson, contractDigest, createEndpointStreams, EpEnvelopeError, mintAgentUid, mintLifecycleUid,
  parseAgentIdentityRecord, parseAgentStartChain, type AgentChainEntry,
} from "@cotal-ai/core";
import { finalizeAgentMint, stageAgentMint, credRowKey } from "../src/credential-ledger.js";
import {
  activateLifecycle, beginHeadRetirementWithinBarrier, completeHeadRetirementWithinBarrier, freezeGate, observeGate,
  openLifecycleRegistry, readLifecycleHeadForOperation, registryStores, retireGate, setCurrentRootCredential, type LifecycleRegistry,
} from "../src/lifecycle-registry.js";
import {
  bindAgentLinkIncarnation, commitAgentLinkAtRootMint, copyAgentChain, readAgentLinkJournal, recordAgentLinkWinner,
  reserveAgentLinkJournal,
} from "../src/agent-link-authority.js";
import { assertChainAgrees, readAgentChain } from "../src/agent-link-reader.js";
import { assertRecordedStartChain } from "../src/spawner-chain.js";

type Check = (name: string, value: boolean) => void;
type Rejects = (name: string, fn: () => Promise<unknown>, code?: string) => Promise<void>;
type Chain = AgentChainEntry[];
type Run = { owner: string; actor: string; lifecycleUid: string };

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
  await checkAgentLinkChain(nc, check, rejects);
}


/** A space of its own, so the retirements and planted records here reach no other cell. */
async function chainFixture(nc: NatsConnection) {
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), "link-chain");
  const reg = await openLifecycleRegistry(nc, "link-chain");
  const { authKv } = registryStores(reg);
  const owner = `u_${"f".repeat(26)}`, managerInstance = "fixture-manager";
  const json = async (key: string) => {
    const found = await authKv.get(key);
    return found?.operation === "PUT" ? { value: JSON.parse(new TextDecoder().decode(found.value)) as unknown, revision: found.revision } : undefined;
  };
  const identity = async (agentUid: string) => {
    const found = await json(agentIdentityKey(agentUid));
    return found && { record: parseAgentIdentityRecord(agentIdentityKey(agentUid), found.value), revision: found.revision };
  };
  const planFor = async (actor: string, agentUid: string, expectedIdentityRevision: number, linkSeq: number, startChain?: Chain) => {
    const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner, actor, managerInstance });
    const operationId = randomBytes(16).toString("hex");
    const target = { space: reg.space, agentUid, operationId, owner, actor, lifecycleUid };
    const authorization = { kind: "owner" as const, principalRef: "fixture-installation", requestDigest: contractDigest(target),
      proofDigest: contractDigest(["fixture-proof", operationId]) };
    const custody = { incarnation: mintLifecycleUid(), custodianId: "fixture-custodian", managerInstance,
      originalDelegation: { kind: "independent" as const } };
    const plan = { ...target, authorization, custody, expectedIdentityRevision, linkSeq, ...(startChain ? { startChain } : {}) };
    return { target, run: { owner, actor, lifecycleUid }, plan, custody, proofDigest: authorization.proofDigest };
  };
  type Planned = Awaited<ReturnType<typeof planFor>>;
  const bind = async (p: Planned) => {
    await reserveAgentLinkJournal(reg, p.plan);
    await bindAgentLinkIncarnation(reg, p.target, p.proofDigest, p.custody);
  };
  const stamp = async (run: Planned["run"]) => {
    const credentialId = mintLifecycleUid();
    await finalizeAgentMint(reg, await stageAgentMint(reg, { lifecycleUid: run.lifecycleUid, credentialId,
      holderPrincipal: `${run.owner}.${run.actor}`, sourceChain: ["root"], exp: Date.now() + 60_000 }));
    await setCurrentRootCredential(reg, { ...run, credentialId });
  };
  const commit = (run: Planned["run"]) => commitAgentLinkAtRootMint(reg, run, Date.now());
  const retire = async (run: Planned["run"]) => {
    const opId = mintLifecycleUid();
    const gate = (await observeGate(reg, run.lifecycleUid))!;
    const frozen = await freezeGate(reg, { lifecycleUid: run.lifecycleUid, revision: gate.revision, op: { opId, kind: "retirement" } });
    await beginHeadRetirementWithinBarrier(reg, { ...run, opId });
    await retireGate(reg, { lifecycleUid: run.lifecycleUid, revision: frozen.revision, opId });
    await completeHeadRetirementWithinBarrier(reg, { ...run, opId });
  };
  return { reg, authKv, owner, json, identity, planFor, bind, stamp, commit, retire };
}
type Fixture = Awaited<ReturnType<typeof chainFixture>>;

/** Cell 55 (first link), cell 46 run 3 (chain written), the plan checks and the control without a chain. */
async function firstLinkCells(f: Fixture, check: Check, rejects: Rejects) {
  const agentUid = mintAgentUid();
  const chain: Chain = [{ kind: "agent", id: mintAgentUid() }, { kind: "person", id: f.owner }];
  const first = await f.planFor("chainfirst", agentUid, 0, 1, chain);
  await f.bind(first);
  check("a start chain survives the journal round trip", canonicalJson((await readAgentLinkJournal(f.reg, first.target))?.row.startChain) === canonicalJson(chain));
  await f.stamp(first.run);
  await f.commit(first.run);
  const record = await f.json(agentChainKey(agentUid));
  const id = await f.identity(agentUid);
  check("a first link writes its chain record", canonicalJson(record?.value) === canonicalJson({ v: 1, agentUid, startChain: chain }));
  check("the chain record is created before the identity record", record !== undefined && id !== undefined && record.revision < id.revision);
  check("the first link still commits its identity and winner",
    id?.record.linkSeq === 1 && id.record.state === "active" && await f.json(`agentlinkwinner.${agentUid}`) !== undefined);
  await f.commit(first.run);
  check("an exact retry of a committed first link rewrites no chain record", (await f.json(agentChainKey(agentUid)))?.revision === record?.revision);

  const badPlan = async (actor: string, startChain: (uid: string) => Chain) => {
    const { plan } = await f.planFor(actor, mintAgentUid(), 0, 1);
    return { ...plan, startChain: startChain(plan.agentUid) };
  };
  await rejects("a plan whose chain has a person before its last entry is refused", async () =>
    reserveAgentLinkJournal(f.reg, await badPlan("chainbada", () => [{ kind: "person", id: f.owner }, { kind: "agent", id: mintAgentUid() }])),
    "failed-precondition");
  await rejects("a plan whose chain names the agent itself is refused", async () =>
    reserveAgentLinkJournal(f.reg, await badPlan("chainbadb", uid => [{ kind: "agent", id: mintAgentUid() }, { kind: "agent", id: uid }])),
    "failed-precondition");
  return { agentUid, chain, run: first.run };
}

/** Cell 82 run 24: the first link's commit stops after the identity record, and the retry adopts both records. */
async function pendingLinkCells(f: Fixture, check: Check, rejects: Rejects): Promise<{ agentUid: string; chain: Chain }> {
  const agentUid = mintAgentUid();
  const chain: Chain = [{ kind: "person", id: f.owner }];
  const p = await f.planFor("chainpend", agentUid, 0, 1, chain);
  await f.bind(p);
  await rejects("a first link with no stamped root stops after its identity record", () => f.commit(p.run), "failed-precondition");
  const record = await f.json(agentChainKey(agentUid));
  const id = await f.identity(agentUid);
  check("the stopped link left its chain record and identity record and no winner",
    record !== undefined && id !== undefined && record.revision < id.revision &&
    (await readAgentLinkJournal(f.reg, p.target))?.row.stage === "bound" && await f.json(`agentlinkwinner.${agentUid}`) === undefined);
  await f.stamp(p.run);
  await f.commit(p.run);
  check("the retry adopts both records and writes the winner",
    (await f.json(agentChainKey(agentUid)))?.revision === record?.revision && (await f.identity(agentUid))?.revision === id?.revision &&
    await f.json(`agentlinkwinner.${agentUid}`) !== undefined);
  return { agentUid, chain };
}

/** The control: a plan with no chain records none, as on main. */
async function chainlessCells(f: Fixture, check: Check) {
  const agentUid = mintAgentUid();
  const p = await f.planFor("chainnone", agentUid, 0, 1);
  await f.bind(p);
  await f.stamp(p.run);
  await f.commit(p.run);
  check("a first link whose plan carries no chain writes no chain record and commits",
    await f.json(agentChainKey(agentUid)) === undefined && (await f.identity(agentUid))?.record.linkSeq === 1);
  return { agentUid, run: p.run };
}

/** Cell 55 (later link): a chain is never carried past the first link, and a successor leaves the record alone. */
async function laterLinkCells(f: Fixture, check: Check, rejects: Rejects, first: { agentUid: string; chain: Chain; run: Run }): Promise<Run> {
  const recorded = await f.json(agentChainKey(first.agentUid));
  await f.retire(first.run);
  const second = await f.planFor("chainsecond", first.agentUid, (await f.identity(first.agentUid))!.revision, 2);
  await rejects("a plan past the first link that carries a chain is refused",
    () => reserveAgentLinkJournal(f.reg, { ...second.plan, startChain: first.chain }), "failed-precondition");
  await f.bind(second);
  check("the same plan without a chain is accepted", (await readAgentLinkJournal(f.reg, second.target))?.row.stage === "bound");
  await f.stamp(second.run);
  await f.commit(second.run);
  const after = await f.json(agentChainKey(first.agentUid));
  check("a successor link commits linkSeq 2", (await f.identity(first.agentUid))?.record.linkSeq === 2);
  check("a successor leaves the chain record as it was", after?.revision === recorded?.revision && canonicalJson(after?.value) === canonicalJson(recorded?.value));
  return second.run;
}

/** A different record already at the key is a conflict, and the identity record is not written. */
async function foreignRecordCells(f: Fixture, check: Check, rejects: Rejects) {
  const agentUid = mintAgentUid();
  const chain: Chain = [{ kind: "person", id: f.owner }];
  await f.authKv.put(agentChainKey(agentUid), new TextEncoder().encode(JSON.stringify({ v: 1, agentUid, startChain: [] })));
  const p = await f.planFor("chainfoe", agentUid, 0, 1, chain);
  await f.bind(p);
  await f.stamp(p.run);
  await rejects("a different record at the chain key makes the first link conflict", () => f.commit(p.run), "conflict");
  check("the refused first link wrote no identity record", await f.identity(agentUid) === undefined);
}

function codeOf(fn: () => void): string {
  try { fn(); return "none"; } catch (e) { return e instanceof EpEnvelopeError ? e.code : "other"; }
}

/** Cell 55 (disagreement): the record is read with its identity, kept after revocation, and a differing row is unavailable. */
async function readerCells(f: Fixture, check: Check, withChain: { agentUid: string; chain: Chain }, without: string) {
  const read = await readAgentChain(f.reg, withChain.agentUid);
  check("the reader returns the identity record with its chain",
    read?.identity.agentUid === withChain.agentUid && canonicalJson(read.startChain) === canonicalJson(withChain.chain));
  check("an ID with no chain record reads none", (await readAgentChain(f.reg, without))?.startChain === undefined);
  check("a row chain that differs from the record is unavailable", codeOf(() => assertChainAgrees(withChain.chain, [])) === "unavailable");
  check("a row with no chain against a recorded chain is unavailable", codeOf(() => assertChainAgrees(withChain.chain, undefined)) === "unavailable");
  check("a row chain equal to the record passes", codeOf(() => assertChainAgrees(withChain.chain, withChain.chain)) === "none");
}

/** Cell 55: the chain stays readable once its identity record is revoked. */
async function revokedReadCell(f: Fixture, check: Check, subject: { agentUid: string; chain: Chain }) {
  const id = (await f.identity(subject.agentUid))!.record;
  await f.authKv.put(agentIdentityKey(subject.agentUid), new TextEncoder().encode(JSON.stringify({ ...id, state: "revoked", revokedAt: 5 })));
  const read = await readAgentChain(f.reg, subject.agentUid);
  check("the chain is read after the identity record is revoked",
    read?.identity.state === "revoked" && canonicalJson(read.startChain) === canonicalJson(subject.chain));
}

/** Cell 55 (pre-release ID): a copy from the row's chain, only while the first link is the current committed link. */
async function copyCells(f: Fixture, check: Check, rejects: Rejects, chainless: { agentUid: string; run: Run }, past: { first: Run; second: Run }) {
  const chain: Chain = [{ kind: "agent", id: mintAgentUid() }, { kind: "person", id: f.owner }];
  const revision = await copyAgentChain(f.reg, chainless.run, chain);
  check("a first link committed before chain records gets a copy of its row's chain",
    canonicalJson((await f.json(agentChainKey(chainless.agentUid)))?.value) === canonicalJson({ v: 1, agentUid: chainless.agentUid, startChain: chain }));
  await rejects("an ID past its first link gets no copy", () => copyAgentChain(f.reg, past.second, chain), "failed-precondition");
  await rejects("a first link that is not the current link gets no copy", () => copyAgentChain(f.reg, past.first, chain), "failed-precondition");
  await rejects("a second copy with another chain conflicts", () => copyAgentChain(f.reg, chainless.run, []), "conflict");
  check("a second copy with the same chain is accepted", await copyAgentChain(f.reg, chainless.run, chain) === revision);
}

/** The parity cell: core's chain parser and the managed row's chain check accept and refuse the same cases. */
function parityCells(check: Check) {
  const uid = `ag_${"a".repeat(26)}`, other = `ag_${"b".repeat(26)}`, third = `ag_${"c".repeat(26)}`;
  const person = `u_${"d".repeat(26)}`;
  const agent = (id: string) => ({ kind: "agent", id }), human = (id: string) => ({ kind: "person", id });
  const cases: [string, unknown, boolean][] = [
    ["agents then a person last", [agent(other), agent(third), human(person)], true],
    ["the empty chain", [], true],
    ["a person alone", [human(person)], true],
    ["a person before the last entry", [human(person), agent(other)], false],
    ["a repeated agent", [agent(other), agent(other)], false],
    ["a repeated person", [human(person), human(person)], false],
    ["the record's own agent", [agent(other), agent(uid)], false],
    ["an entry with an extra field", [{ ...agent(other), note: "x" }], false],
    ["an entry with no id", [{ kind: "agent" }], false],
    ["an unknown entry kind", [{ kind: "service", id: other }], false],
    ["an agent entry with a malformed ID", [agent("ag_short")], false],
    ["a person entry with an alias", [human("alice")], false],
    ["an entry whose id is not a string", [{ kind: "agent", id: 7 }], false],
    ["a chain that is not a list", { 0: agent(other) }, false],
    ["a person entry naming an agent ID, which passes isAgentUid and not isDerivedOwner", [human(other)], false],
    ["an agent entry naming a person key", [agent(person)], false],
  ];
  const accepts = (fn: () => unknown) => { try { fn(); return true; } catch { return false; } };
  for (const [name, chain, expected] of cases) {
    const core = accepts(() => parseAgentStartChain(chain, uid));
    const row = accepts(() => assertRecordedStartChain({ startChain: chain, agentUid: uid }, "managed-agent"));
    check(`chain parity: ${name} is ${expected ? "accepted" : "refused"} by core and by the managed row check`, core === expected && row === expected);
  }
}

export async function checkAgentLinkChain(nc: NatsConnection, check: Check, rejects: Rejects): Promise<void> {
  const f = await chainFixture(nc);
  const first = await firstLinkCells(f, check, rejects);
  const pending = await pendingLinkCells(f, check, rejects);
  const chainless = await chainlessCells(f, check);
  const secondRun = await laterLinkCells(f, check, rejects, first);
  await foreignRecordCells(f, check, rejects);
  await readerCells(f, check, first, chainless.agentUid);
  await copyCells(f, check, rejects, chainless, { first: first.run, second: secondRun });
  await revokedReadCell(f, check, pending);
  parityCells(check);
}
