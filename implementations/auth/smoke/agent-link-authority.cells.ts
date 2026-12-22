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
  openLifecycleRegistry, readLifecycleHeadForOperation, registryStores, retireGate, rotateCurrentRootCredential, setCurrentRootCredential,
  type LifecycleRegistry,
} from "../src/lifecycle-registry.js";
import {
  bindAgentLinkIncarnation, commitAgentLinkAtRootMint, committedLinkOf, readAgentLinkJournal, recordAgentLinkWinner,
  reserveAgentLinkJournal,
} from "../src/agent-link-authority.js";
import { assertChainAgrees, readAgentChain, registryLinkReader } from "../src/agent-link-reader.js";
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
  const root = async (run: Planned["run"]) => {
    const credentialId = mintLifecycleUid();
    await finalizeAgentMint(reg, await stageAgentMint(reg, { lifecycleUid: run.lifecycleUid, credentialId,
      holderPrincipal: `${run.owner}.${run.actor}`, sourceChain: ["root"], exp: Date.now() + 60_000 }));
    return credentialId;
  };
  const stamp = async (run: Planned["run"]) => {
    const credentialId = await root(run);
    await setCurrentRootCredential(reg, { ...run, credentialId });
    return credentialId;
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
  return { reg, authKv, owner, json, identity, planFor, bind, root, stamp, commit, retire };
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
  check("the reader returns nothing for a first link whose winner is not recorded", await readAgentChain(f.reg, agentUid) === undefined);
  await f.stamp(p.run);
  await f.commit(p.run);
  check("an exact retry adopts the identity row and the chain record and writes the winner",
    (await f.json(agentChainKey(agentUid)))?.revision === record?.revision && (await f.identity(agentUid))?.revision === id?.revision &&
    await f.json(`agentlinkwinner.${agentUid}`) !== undefined);
  check("the reader returns the record once the winner is recorded",
    canonicalJson((await readAgentChain(f.reg, agentUid))?.startChain) === canonicalJson(chain));
  return { agentUid, chain };
}

/** The control: a plan with no chain records none, as on main. */
async function chainlessCells(f: Fixture, check: Check): Promise<string> {
  const agentUid = mintAgentUid();
  const p = await f.planFor("chainnone", agentUid, 0, 1);
  await f.bind(p);
  await f.stamp(p.run);
  await f.commit(p.run);
  check("a first link whose plan carries no chain writes no chain record and commits",
    await f.json(agentChainKey(agentUid)) === undefined && (await f.identity(agentUid))?.record.linkSeq === 1);
  return agentUid;
}

/** Cell 55 (later link): a chain is never carried past the first link, and a successor leaves the record alone. */
async function laterLinkCells(f: Fixture, check: Check, rejects: Rejects, first: { agentUid: string; chain: Chain; run: Run }): Promise<void> {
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

/** The fence on a first link: its plan agrees on sequence and revision, and nothing is written for a link that is not its ID's reserved first link. */
async function fenceCells(f: Fixture, check: Check, rejects: Rejects, chainless: string) {
  const chain: Chain = [{ kind: "person", id: f.owner }];
  const written = async (agentUid: string) => ({
    chain: await f.json(agentChainKey(agentUid)) !== undefined, reserve: await f.json(`agentlinkreserve.${agentUid}`) !== undefined,
  });
  const untouched = async (agentUid: string) => { const w = await written(agentUid); return !w.chain && !w.reserve; };

  const poisoned = mintAgentUid();
  await rejects("a plan at link 1 that expects an identity revision of 1 is refused", async () =>
    reserveAgentLinkJournal(f.reg, (await f.planFor("fenceseqa", poisoned, 1, 1, chain)).plan), "failed-precondition");
  await rejects("a plan at link 2 that expects no identity record is refused", async () =>
    reserveAgentLinkJournal(f.reg, (await f.planFor("fenceseqb", poisoned, 0, 2)).plan), "failed-precondition");
  check("the refused plans left no reservation and no chain for the unused ID", await untouched(poisoned));
  const free = await f.planFor("fenceseqc", poisoned, 0, 1, chain);
  await f.bind(free);
  await f.stamp(free.run);
  await f.commit(free.run);
  check("the same ID is still free: a clean first link writes its chain", canonicalJson((await f.json(agentChainKey(poisoned)))?.value) ===
    canonicalJson({ v: 1, agentUid: poisoned, startChain: chain }));

  const stopped = await f.planFor("fencestatea", chainless, 0, 1, chain);
  const refusal = await reserveAgentLinkJournal(f.reg, stopped.plan).then(() => undefined, (e: unknown) => e);
  check("a chain-carrying first-link plan for an ID that committed a chainless first link is stopped at its reservation row",
    refusal instanceof EpEnvelopeError && refusal.code === "conflict" &&
    refusal.message.startsWith(`the row agentlinkreserve.${chainless} exists with FOREIGN content`));
  check("the stopped plan left no journal", await readAgentLinkJournal(f.reg, stopped.target) === undefined);
  check("the committed chainless ID gained no chain record", await f.json(agentChainKey(chainless)) === undefined);
  const fresh = mintAgentUid();
  await bindStampCommit(f, await f.planFor("fencestateb", fresh, 0, 1, chain));
  check("the control: the same plan for a fresh ID commits its chain", canonicalJson((await f.json(agentChainKey(fresh)))?.value) ===
    canonicalJson({ v: 1, agentUid: fresh, startChain: chain }));

  const planted = mintAgentUid();
  const other = await f.planFor("fenceplanta", mintAgentUid(), 0, 1);
  await f.bind(other);
  await f.stamp(other.run);
  await f.commit(other.run);
  const foreign = (await f.identity(other.target.agentUid))!.record;
  await f.authKv.put(agentIdentityKey(planted), new TextEncoder().encode(JSON.stringify({ ...foreign, agentUid: planted })));
  const behind = await f.planFor("fenceplantb", planted, 0, 1, chain);
  await f.bind(behind);
  await f.stamp(behind.run);
  await rejects("a first link finding another identity row for its ID is refused", () => f.commit(behind.run), "failed-precondition");
  check("the refused first link wrote no chain record and no winner",
    await f.json(agentChainKey(planted)) === undefined && await f.json(`agentlinkwinner.${planted}`) === undefined);

  const moved = mintAgentUid();
  const stolen = await f.planFor("fencemovea", moved, 0, 1, chain);
  await f.bind(stolen);
  await f.stamp(stolen.run);
  await f.authKv.put(`agentlinkreserve.${moved}`, new TextEncoder().encode(canonicalJson({ v: 1, ...other.target, agentUid: moved })));
  await rejects("a first link whose ID is reserved for another link is refused", () => f.commit(stolen.run), "failed-precondition");
  check("the refused first link wrote no chain record and no identity record",
    await f.json(agentChainKey(moved)) === undefined && await f.identity(moved) === undefined);
}

/** A chainless first link finds the chain key empty: a record, a deletion marker and garbage bytes each refuse. */
async function chainlessFenceCells(f: Fixture, check: Check, rejects: Rejects) {
  const shapes: [string, (agentUid: string) => Promise<unknown>][] = [
    ["a chain record", agentUid => f.authKv.put(agentChainKey(agentUid), new TextEncoder().encode(JSON.stringify({ v: 1, agentUid, startChain: [] })))],
    ["a deletion marker", agentUid => f.authKv.delete(agentChainKey(agentUid))],
    ["bytes that are not a record", agentUid => f.authKv.put(agentChainKey(agentUid), new Uint8Array([0xff, 0x00, 0x7b]))],
  ];
  for (const [index, [name, plant]] of shapes.entries()) {
    const agentUid = mintAgentUid();
    await plant(agentUid);
    const p = await f.planFor(`fencenone${index}`, agentUid, 0, 1);
    await f.bind(p);
    await f.stamp(p.run);
    await rejects(`a chainless first link finding ${name} at its chain key is refused`, () => f.commit(p.run), "failed-precondition");
    check(`the refused chainless first link finding ${name} wrote no identity record and no winner`,
      await f.identity(agentUid) === undefined && await f.json(`agentlinkwinner.${agentUid}`) === undefined);
  }
  const clean = mintAgentUid();
  const control = await f.planFor("fencenonec", clean, 0, 1);
  await f.bind(control);
  await f.stamp(control.run);
  await f.commit(control.run);
  check("the control: a chainless first link with an empty chain key commits", (await f.identity(clean))?.record.linkSeq === 1 &&
    await f.json(`agentlinkwinner.${clean}`) !== undefined && await f.json(agentChainKey(clean)) === undefined);
}

const utf8 = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const answerOf = (f: Fixture, agentUid: string) =>
  readAgentChain(f.reg, agentUid).then(() => "returned", e => e instanceof EpEnvelopeError ? e.code : "other");
const chainOf = async (f: Fixture, agentUid: string) => canonicalJson((await readAgentChain(f.reg, agentUid))?.startChain);

async function bindStampCommit(f: Fixture, p: Awaited<ReturnType<Fixture["planFor"]>>) {
  await f.bind(p);
  await f.stamp(p.run);
  await f.commit(p.run);
  return p;
}

const committedLink = async (f: Fixture, actor: string, chain?: Chain) => bindStampCommit(f, await f.planFor(actor, mintAgentUid(), 0, 1, chain));

const winnerFields = ["v", "space", "agentUid", "operationId", "owner", "actor", "lifecycleUid", "journalRevision", "bindingRevision", "pins"];
const winnerWrongTypes: [string, unknown][] = [["v", "1"], ["space", 7], ["agentUid", 7], ["operationId", 7], ["owner", 7],
  ["actor", 7], ["lifecycleUid", 7], ["journalRevision", "1"], ["bindingRevision", "1"], ["pins", []]];

async function committedWinnerRow(f: Fixture, agentUid: string) {
  const key = `agentlinkwinner.${agentUid}`;
  const found = await f.json(key);
  if (typeof found?.value !== "object" || found.value === null) throw new Error("the committed winner row is missing");
  return { key, row: found.value, revision: found.revision };
}

async function winnerAuthorityCells(f: Fixture, check: Check, rejects: Rejects) {
  // No shipped path reaches the commit while the link switch is off, so these cells call it directly.
  const accepted = await committedLink(f, "winnerauth");
  const { agentUid } = accepted.target;
  const { key, row: real, revision } = await committedWinnerRow(f, agentUid);
  const reader = registryLinkReader(f.reg);
  const linked = () => reader.linkedAgent(accepted.run);
  const put = (row: unknown) => f.authKv.put(key, utf8(row));
  const accepts = async (revision: number) =>
    await f.commit(accepted.run) === revision && (await linked())?.agentUid === agentUid && (await linked())?.linkSeq === 1;
  const damage = async (name: string, plant: () => Promise<unknown>) => {
    await plant();
    await rejects(`${name} makes the link commit refuse`, () => f.commit(accepted.run), "failed-precondition");
    await rejects(`${name} makes the linked agent unavailable`, linked, "unavailable");
    const restored = await put(real);
    check(`the real row restored after ${name} is accepted by both authority entry points`, await accepts(restored));
  };

  check("a real winner row is accepted by both authority entry points", await accepts(revision));
  for (const field of winnerFields) {
    await damage(`a winner row missing ${field}`,
      () => put(Object.fromEntries(Object.entries(real).filter(([name]) => name !== field))));
  }
  await damage("a winner row with an extra field", () => put({ ...real, note: "x" }));
  for (const [field, value] of winnerWrongTypes) {
    await damage(`a winner row holding ${field} of the wrong type`, () => put({ ...real, [field]: value }));
  }
  await damage("a winner row that is a JSON list", () => put([]));
  await put({ ...real, agentUid: mintAgentUid() });
  const foreignId = await f.commit(accepted.run).then(() => undefined, (error: unknown) => error);
  check("a winner row for another permanent ID keeps its parser refusal reason",
    foreignId instanceof EpEnvelopeError && foreignId.code === "failed-precondition" &&
    foreignId.message === "Agent link has a winner row for another permanent ID.");
  await put(real);
  await damage("a winner row bound to another permanent ID", () => put({ ...real, agentUid: mintAgentUid() }));
  await damage("a winner row of another space", () => put({ ...real, space: "link-other" }));
  await damage("a winner row with a lifecycleUid that is not a lifecycle token", () => put({ ...real, lifecycleUid: "bad" }));
  const pins: unknown = Reflect.get(real, "pins");
  if (typeof pins !== "object" || pins === null) throw new Error("the committed winner pins are missing");
  await damage("a winner row with a pins.rootId that is not a lifecycle token", () => put({ ...real, pins: { ...pins, rootId: "bad" } }));
  await damage("a winner row with bytes that are not JSON", () => f.authKv.put(key, new Uint8Array([0xff, 0x00])));
  await damage("a winner row with a deletion marker", () => f.authKv.delete(key));
  await damage("a winner row with a purge marker", () => f.authKv.purge(key));

  const absent = await f.planFor("winnerabsent", mintAgentUid(), 0, 1);
  await f.bind(absent);
  await f.stamp(absent.run);
  check("a never-written winner reads as uncommitted", await registryLinkReader(f.reg).linkedAgent(absent.run) === undefined);
  await f.commit(absent.run);
  check("the commit records a never-written winner", (await registryLinkReader(f.reg).linkedAgent(absent.run))?.agentUid === absent.target.agentUid);
}

async function occupyingWinnerCells(f: Fixture, check: Check, rejects: Rejects) {
  const first = await committedLink(f, "occupyfirst");
  const { agentUid } = first.target;
  const identityRevision = (await f.identity(agentUid))!.revision;
  const successor = await f.planFor("occupysecond", agentUid, identityRevision, 2);
  await f.bind(successor);
  await f.stamp(successor.run);
  check("a real winner for another operation leaves the successor uncommitted", await committedLinkOf(f.reg, successor.run) === undefined);
  await rejects("a live predecessor winner makes a successor conflict", () => f.commit(successor.run), "conflict");
  check("the conflicting successor leaves the identity revision unchanged", (await f.identity(agentUid))?.revision === identityRevision);
  const { key, row: real } = await committedWinnerRow(f, agentUid);
  await f.authKv.put(key, utf8({ ...real, note: "x" }));
  await rejects("a damaged predecessor winner makes a successor refuse", () => f.commit(successor.run), "failed-precondition");
  check("the refused successor leaves the identity revision unchanged", (await f.identity(agentUid))?.revision === identityRevision);
  await f.authKv.put(key, utf8(real));
  await rejects("the restored predecessor winner makes the successor conflict again", () => f.commit(successor.run), "conflict");
  check("the restored conflict leaves the identity revision unchanged", (await f.identity(agentUid))?.revision === identityRevision);
}

async function secondRootWinnerCell(f: Fixture, check: Check, rejects: Rejects) {
  const linked = await committedLink(f, "winnerroot");
  const { agentUid } = linked.target;
  const { key, row: real } = await committedWinnerRow(f, agentUid);
  const from = (await readLifecycleHeadForOperation(f.reg, linked.run.owner, linked.run.actor))!;
  const credentialId = await f.root(linked.run);
  await rotateCurrentRootCredential(f.reg, { ...linked.run, from: from.mapping.currentCredentialId!, credentialId, headRevision: from.revision });
  await f.authKv.put(key, utf8({ ...real, note: "x" }));
  const identityRevision = (await f.identity(agentUid))!.revision;
  const winnerRevision = (await f.authKv.get(key))!.revision;
  const headRevision = (await readLifecycleHeadForOperation(f.reg, linked.run.owner, linked.run.actor))!.revision;
  await rejects("a damaged winner makes a second-root link commit refuse", () => f.commit(linked.run), "failed-precondition");
  check("the refused second-root commit leaves the identity revision unchanged", (await f.identity(agentUid))?.revision === identityRevision);
  check("the refused second-root commit leaves the winner and head revisions unchanged",
    (await f.authKv.get(key))?.revision === winnerRevision &&
    (await readLifecycleHeadForOperation(f.reg, linked.run.owner, linked.run.actor))?.revision === headRevision);
  const restored = await f.authKv.put(key, utf8(real));
  check("the restored winner lets the same second-root link commit return", await f.commit(linked.run) === restored);
}

/** The winner row is read through its closed parser: the real row reads, and each way it can differ from it is unavailable. */
async function winnerRowCells(f: Fixture, check: Check) {
  const chain: Chain = [{ kind: "person", id: f.owner }];
  const { agentUid } = (await committedLink(f, "winnerrow", chain)).target;
  const key = `agentlinkwinner.${agentUid}`;
  const real = (await f.json(key))?.value;
  if (typeof real !== "object" || real === null) throw new Error("the committed winner row is missing");
  const put = (row: unknown) => f.authKv.put(key, utf8(row));
  const unavailable = async () => await answerOf(f, agentUid) === "unavailable";
  check("a committed winner row returns the recorded chain", await chainOf(f, agentUid) === canonicalJson(chain));
  check("the real winner row carries exactly the fields the parser reads", canonicalJson(Object.keys(real).sort()) === canonicalJson([...winnerFields].sort()));
  for (const name of winnerFields) {
    await put(Object.fromEntries(Object.entries(real).filter(([field]) => field !== name)));
    check(`a winner row missing ${name} is unavailable`, await unavailable());
  }
  await put({ ...real, note: "x" });
  check("a winner row with an extra field is unavailable", await unavailable());
  for (const [name, value] of winnerWrongTypes) {
    await put({ ...real, [name]: value });
    check(`a winner row holding ${name} of the wrong type is unavailable`, await unavailable());
  }
  await put([]);
  check("a winner row that is a JSON list is unavailable", await unavailable());
  await put({ ...real, agentUid: mintAgentUid() });
  check("a winner row bound to another permanent ID is unavailable", await unavailable());
  await put({ ...real, space: "link-other" });
  check("a winner row of another space is unavailable", await unavailable());
  await f.authKv.delete(key);
  check("a winner row with a deletion marker is unavailable", await unavailable());
  await f.authKv.put(key, new Uint8Array([0xff, 0x00]));
  check("a winner row with bad bytes is unavailable", await unavailable());
  await put({ ...real, lifecycleUid: mintLifecycleUid() });
  check("a well-formed winner row that names another run still returns the recorded chain", await chainOf(f, agentUid) === canonicalJson(chain));
  await put(real);
  check("the real winner row reads again", await chainOf(f, agentUid) === canonicalJson(chain));
}

/** A chain record that is deleted, unparsable or bound to another ID is unavailable and never skipped. */
async function chainRecordCells(f: Fixture, check: Check) {
  const chain: Chain = [{ kind: "person", id: f.owner }];
  const { agentUid } = (await committedLink(f, "chainrow", chain)).target;
  const key = agentChainKey(agentUid);
  const real = (await f.authKv.get(key))!.value;
  const unavailable = async () => await answerOf(f, agentUid) === "unavailable";
  check("a committed ID with a chain record returns the recorded chain", await chainOf(f, agentUid) === canonicalJson(chain));
  await f.authKv.delete(key);
  check("a chain record with a deletion marker is unavailable", await unavailable());
  await f.authKv.put(key, new Uint8Array([0xff, 0x00]));
  check("a chain record with bad bytes is unavailable", await unavailable());
  await f.authKv.put(key, utf8({ v: 1, agentUid: mintAgentUid(), startChain: chain }));
  check("a chain record bound to another permanent ID is unavailable", await unavailable());
  await f.authKv.put(key, real);
  check("the real chain record reads again", await chainOf(f, agentUid) === canonicalJson(chain));
}

/** The first link's chain is the ID's chain whichever link is current: a successor mid-commit or retired leaves it readable. */
async function successorReadCells(f: Fixture, check: Check, rejects: Rejects) {
  const chain: Chain = [{ kind: "person", id: f.owner }];
  const first = await committedLink(f, "windowfirst", chain);
  const { agentUid } = first.target;
  const winnerLifecycle = async () => {
    const row = (await f.json(`agentlinkwinner.${agentUid}`))?.value;
    return typeof row === "object" && row !== null ? Reflect.get(row, "lifecycleUid") : undefined;
  };
  const firstChain = async () => await chainOf(f, agentUid) === canonicalJson(chain);
  check("before a successor starts, the reader returns the first link's chain", await firstChain());
  await f.retire(first.run);
  const second = await f.planFor("windowsecond", agentUid, (await f.identity(agentUid))!.revision, 2);
  await f.bind(second);
  await rejects("a successor with no stamped root stops after it moves the identity record", () => f.commit(second.run), "failed-precondition");
  check("mid-commit, the identity record is at link 2 while the winner still names the first link",
    (await f.identity(agentUid))?.record.linkSeq === 2 && await winnerLifecycle() === first.run.lifecycleUid);
  check("mid-commit, the reader returns the first link's chain, and an ID with no winner reads none",
    await firstChain() && await readAgentChain(f.reg, mintAgentUid()) === undefined);
  await f.stamp(second.run);
  await f.retire(second.run);
  check("a successor whose gate retired leaves the first link's chain readable", await firstChain());
}

function codeOf(fn: () => void): string {
  try { fn(); return "none"; } catch (e) { return e instanceof EpEnvelopeError ? e.code : "other"; }
}

/** Cell 55 (disagreement): the record is read with its identity, kept after revocation, and a differing row is unavailable. */
async function readerCells(f: Fixture, check: Check, withChain: { agentUid: string; chain: Chain }, without: string) {
  const { agentUid } = withChain;
  const read = await readAgentChain(f.reg, withChain.agentUid);
  check("the reader returns the recorded chain after a successor link committed", canonicalJson(read?.startChain) === canonicalJson(withChain.chain));
  check("an ID with no chain record reads none", (await readAgentChain(f.reg, without))?.startChain === undefined);
  const agrees = (rowChain: unknown) => codeOf(() => assertChainAgrees(agentUid, withChain.chain, rowChain));
  const copy = () => withChain.chain.map(entry => ({ ...entry }));
  check("a row chain that differs from the record is unavailable", agrees([]) === "unavailable");
  check("a row with no chain against a recorded chain is unavailable", agrees(undefined) === "unavailable");
  check("a row chain equal to the record passes", codeOf(() => assertChainAgrees(agentUid, withChain.chain, withChain.chain)) === "none");
  check("an equal plain copy of the record passes", agrees(copy()) === "none");
  const head = copy()[0]!, tail = copy()[1]!;
  check("a row chain with a hole is unavailable", agrees(new Array(withChain.chain.length)) === "unavailable" && agrees([undefined, tail]) === "unavailable");
  check("a row chain with a hole in place of an entry is unavailable", agrees(Object.assign(new Array(2), { 1: tail })) === "unavailable");
  check("a row chain entry with an extra field is unavailable", agrees([{ ...head, note: "x" }, tail]) === "unavailable");
  check("a row chain entry with inherited fields is unavailable", agrees([Object.create(head), tail]) === "unavailable");
  check("a row chain entry with a getter is unavailable",
    agrees([Object.defineProperty({ id: head.id }, "kind", { get: () => head.kind, enumerable: true }), tail]) === "unavailable");
  check("a row chain that is a getter list is unavailable", agrees(Object.defineProperty([head, tail], 0, { get: () => head, enumerable: true })) === "unavailable");
}

/** Cell 55: the chain stays readable once its identity record is revoked. */
async function revokedReadCell(f: Fixture, check: Check, subject: { agentUid: string; chain: Chain }) {
  const id = (await f.identity(subject.agentUid))!.record;
  await f.authKv.put(agentIdentityKey(subject.agentUid), new TextEncoder().encode(JSON.stringify({ ...id, state: "revoked", revokedAt: 5 })));
  const read = await readAgentChain(f.reg, subject.agentUid);
  check("the chain is read after the identity record is revoked",
    (await f.identity(subject.agentUid))?.record.state === "revoked" && canonicalJson(read?.startChain) === canonicalJson(subject.chain));
}

/**
 * The parity cell: for JSON-decoded input, which carries no prototype, accessor or hole, core's chain
 * parser and the managed row's chain check accept and refuse the same cases. The cases only a live
 * object can express are listed apart, where the two differ.
 */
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
    ["two persons, the first not last", [human(person), human(person)], false],
    ["a repeated agent before a last person, which reaches the duplicate check", [agent(other), agent(other), human(person)], false],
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
  const live = (fields: object, hidden?: [string | symbol, unknown]) => {
    const entry = { ...fields };
    return hidden ? Object.defineProperty(entry, hidden[0], { value: hidden[1], enumerable: false }) : entry;
  };
  const oneSided: [string, unknown][] = [
    ["an entry with another prototype", [Object.create({}, { kind: { value: "agent", enumerable: true }, id: { value: other, enumerable: true } })]],
    ["an entry whose kind is a getter", [Object.defineProperty({ id: other }, "kind", { get: () => "agent", enumerable: true })]],
    ["an entry with a symbol property", [live(agent(other), [Symbol("x"), 1])]],
    ["an entry with a hidden extra property", [live(agent(other), ["note", "x"])]],
  ];
  for (const [name, chain] of oneSided) {
    const core = accepts(() => parseAgentStartChain(chain, uid));
    const row = accepts(() => assertRecordedStartChain({ startChain: chain, agentUid: uid }, "managed-agent"));
    check(`chain one-sided: ${name} is refused by core and accepted by the managed row check, which reads JSON-decoded input`, !core && row);
  }
}

export async function checkAgentLinkChain(nc: NatsConnection, check: Check, rejects: Rejects): Promise<void> {
  const f = await chainFixture(nc);
  const first = await firstLinkCells(f, check, rejects);
  const pending = await pendingLinkCells(f, check, rejects);
  const chainless = await chainlessCells(f, check);
  await laterLinkCells(f, check, rejects, first);
  await foreignRecordCells(f, check, rejects);
  await fenceCells(f, check, rejects, chainless);
  await chainlessFenceCells(f, check, rejects);
  await readerCells(f, check, first, chainless);
  await winnerRowCells(f, check);
  await winnerAuthorityCells(f, check, rejects);
  await occupyingWinnerCells(f, check, rejects);
  await secondRootWinnerCell(f, check, rejects);
  await chainRecordCells(f, check);
  await successorReadCells(f, check, rejects);
  await revokedReadCell(f, check, pending);
  parityCells(check);
}
