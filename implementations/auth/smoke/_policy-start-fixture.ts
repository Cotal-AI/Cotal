import assert from "node:assert/strict";
import { agentIdentityKey, createEndpointStreams, mintLifecycleUid } from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  admissionNeedsRoots, admitMember, admitMemberDocuments, changeKey, commitMembershipEnd, commitMembershipEndDocuments,
  commitStart, endKey, extendEnd, extendEndDocuments, installIntent, ownerKey, policyOf, reserveChange, setStartedMark, settle, settleDocuments,
} from "../src/channel-tag-policy-head.js";
import { logTime } from "../src/channel-tag-log-broker.js";
import { finalizeAgentMint, markLedgerRowRevoked, stageAgentMint } from "../src/credential-ledger.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import { activateLifecycle, openLifecycleRegistry, registryStores } from "../src/lifecycle-registry.js";
import { policyDocumentName, readPolicyChangeDocument, type PolicyEntity } from "../src/policy-change-document.js";
import { readPolicy, writePolicyHead, type PolicyWriteBuild, type PolicyWriteReads } from "../src/policy-head-write.js";
import { readActiveRoots, readObligationOwners } from "../src/policy-root-reading.js";
import { fixture } from "./_channel-tag-decision-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import { completeRun, recordIn, type TestRequest } from "./_policy-change-fixture.js";
import { openPolicyTestWorld } from "./_policy-store-cells.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

export const hex = (n: number, width = 32): string => n.toString(16).padStart(width, "0");
export const key = (n: number): string => `u_${hex(n, 26).replace(/[0-9a-f]/g, digit => "abcdefghijklmnop"[Number.parseInt(digit, 16)]!)}`;
export const A = key(1), B = key(2), C = key(3), D = key(4), markId = hex(100);
export const personOf = (id: string): PolicyEntity => ({ kind: "person", id });
export type StartKeys = Parameters<typeof commitStart>[2]["keys"];
export type Obligation = StartKeys[number]["obligations"][number];

export async function startFixture(broker: HostedAuthFixture, account: HostedAuthAccount, maxHeadBytes?: number, tagSave = false) {
  const tagged = tagSave ? (await effectFixture(broker, account, neutralSave)).f
    : await fixture(broker, account, maxHeadBytes === undefined ? undefined : { maxHeadBytes });
  const world = await openPolicyTestWorld(tagged, account);
  const { writer, inspector } = tagged;
  await createEndpointStreams(await jetstreamManager(writer.nc), new Kvm(writer.nc), account.space);
  const scanFault = { afterFirstFetch: undefined as (() => Promise<void>) | undefined };
  const scanner = makeLedgerScannerOverConnection(inspector.nc, account.space, { afterFirstFetch: async () => { await scanFault.afterFirstFetch?.(); } });
  const registry = await openLifecycleRegistry(writer.nc, account.space);
  const reading = await openLifecycleRegistry(inspector.nc, account.space, scanner);
  const close = async () => {
    for (const kind of ["documents", "runs"]) await world.store.log.manager.streams.delete(`KV_cotal_policy_${kind}_${account.space}`);
    await tagged.close();
  };
  const read = async () => {
    const snapshot = await readPolicy(world.observer);
    assert(snapshot.status === "read");
    return snapshot;
  };
  const write = (build: PolicyWriteBuild, reads: PolicyWriteReads = () => []) => writePolicyHead(world.store, { reads, build });
  const land = async (build: PolicyWriteBuild, reads?: PolicyWriteReads) => {
    const answer = await write(build, reads);
    assert.equal(answer.status, "landed");
    return read();
  };
  return { ...world, close, read, write, land, registry, reading, scanFault };
}
export type StartFixture = Awaited<ReturnType<typeof startFixture>>;

export async function root(f: StartFixture, owner: string, n: number, actor = `root_${n}`, exp = Math.floor(Date.now() / 1000) + 3600) {
  const { mapping: { lifecycleUid } } = await activateLifecycle(f.registry, { owner, actor, managerInstance: "policy-start" });
  const credentialId = mintLifecycleUid();
  const staged = await stageAgentMint(f.registry, { lifecycleUid, credentialId, holderPrincipal: `${owner}.${actor}`, sourceChain: ["root"], exp });
  await finalizeAgentMint(f.registry, staged);
  return { lifecycle: lifecycleUid, credentialId, rowKey: staged.rowKey,
    obligation: { principal: personOf(owner), lifecycle: lifecycleUid, superseded: [credentialId], replace: false, readSteps: true } satisfies Obligation };
}

export async function agentRoot(f: StartFixture, owner: string, n: number) {
  const row = await root(f, owner, n), id = `ag_${key(n).slice(2)}`;
  const current = await activateLifecycle(f.registry, { owner, actor: `agent_current_${n}`, managerInstance: "policy-start" });
  await registryStores(f.registry).authKv.create(agentIdentityKey(id), new TextEncoder().encode(JSON.stringify({ v: 1, agentUid: id, owner,
    state: "active", linkSeq: 2, createdAt: 1, current: { lifecycleUid: current.mapping.lifecycleUid, actor: `agent_current_${n}`, linkedAt: 2, via: "owner" } })));
  return { ...row, obligation: { ...row.obligation, principal: { kind: "agent", id } as const } };
}

export const revoke = (f: StartFixture, row: { rowKey: string }) => markLedgerRowRevoked(registryStores(f.registry).authKv, row.rowKey);
export const mark = (f: StartFixture) => f.land(head => setStartedMark(head, markId));

async function intent(f: StartFixture, request: TestRequest) {
  const plan = f.change.planFor(request), name = policyDocumentName(request.changeId, plan), bytes = f.change.documents[name];
  assert(bytes);
  assert.equal(await f.store.policy.putDocument(name, bytes), "stored");
  return f.land((head, documents) => installIntent(head, documents, { changeId: request.changeId, attempt: request.attempt, change: request.change, plan }), () => [name]);
}

export async function planStart(f: StartFixture, people: readonly string[], attempt = "start-attempt", reserve = true) {
  const before = await f.read(), reach = people.map(personOf);
  const request: TestRequest = { changeId: markId, attempt, receiptKey: endKey(markId), base: policyOf(before.head).revision,
    change: { kind: "start" }, altered: reach, reach, unresolved: [] };
  if (reserve) await f.land(head => {
    const now = logTime(f.store.log);
    return reserveChange(head, f.change.reservationOf(request, head, now), now);
  });
  await intent(f, request);
  return request;
}

export function commit(f: StartFixture, keys: StartKeys, attempt = "start-attempt", observe = () => readActiveRoots(f.reading)) {
  return writePolicyHead(f.store, { reads: head => commitMembershipEndDocuments(head, markId),
    observe: async () => {
      const owners = await readObligationOwners(f.reading, keys.flatMap(row => row.obligations));
      return { owners, roots: await observe() };
    },
    build: (head, docs, { roots, owners }) => commitStart(head, docs, { changeId: markId, attempt, token: f.change.nextToken(), at: 1000, keys }, roots, owners) });
}

export function join(f: StartFixture, person: string, n: number, observe = () => readActiveRoots(f.reading)) {
  return writePolicyHead(f.store, { reads: admitMemberDocuments, observe: async head => admissionNeedsRoots(head) ? observe() : undefined,
    build: (head, docs, roots) => admitMember(head, docs, { person, fresh: hex(n) }, roots) });
}

export async function ordinaryEnd(f: StartFixture, person: string, n: number, open?: true) {
  const { head } = await f.read(), changeId = hex(n), attempt = `end-${n}`;
  const request: TestRequest = { changeId, attempt, receiptKey: endKey(changeId), base: policyOf(head).revision,
    change: { kind: "end-membership", person }, altered: [], reach: [personOf(person)], unresolved: [] };
  await f.land(current => {
    const at = logTime(f.store.log);
    return reserveChange(current, f.change.reservationOf(request, current, at), at);
  });
  await intent(f, request);
  return f.land((head, docs) => commitMembershipEnd(head, docs, { changeId, attempt, open, token: hex(n + 1000), at: 1000,
    altered: [], obligations: [], decisions: [], unresolved: [] }), head => commitMembershipEndDocuments(head, changeId));
}

export async function endDocument(f: StartFixture, changeId = markId) {
  const before = await f.read(), entry = before.head.cut?.changes[changeKey(changeId)]; assert(entry);
  const { head, position, documents } = before;
  const result = readPolicyChangeDocument(documents, entry.document, { changeId, space: head.space, incarnation: position.incarnation, kind: entry.kind, revision: entry.revision });
  assert(result.status === "read" && result.document.kind !== "cut");
  return result.document;
}

export function swept(f: StartFixture, people: readonly string[], changeId = markId, observe = () => readActiveRoots(f.reading)) {
  return writePolicyHead(f.store, { reads: extendEndDocuments, observe,
    build: (head, docs, roots) => extendEnd(head, docs, { changeId, token: f.change.nextToken(), keys: people.map(person => ({ person, swept: true })) }, roots) });
}

export async function settleRoots(f: StartFixture, lifecycles: readonly string[] = []) {
  const before = await f.read(), changes = Object.entries(before.head.cut?.changes ?? {}).filter(([, entry]) => entry.open);
  const documents = changes.map(([name, entry]) => {
    const read = readPolicyChangeDocument(before.documents, entry.document, { space: before.head.space, incarnation: before.position.incarnation,
      kind: entry.kind, revision: entry.revision, changeId: name.slice("policychange.".length) });
    assert(read.status === "read");
    return read.document;
  });
  const runs = lifecycles.map(lifecycle => completeRun(recordIn(documents, lifecycle)));
  return f.land((head, docs) => settle(head, docs, { token: f.change.nextToken(), runs }), settleDocuments);
}

export const activeOn = (snapshot: Awaited<ReturnType<StartFixture["read"]>>, person: string) => snapshot.head.members[ownerKey(person)];
