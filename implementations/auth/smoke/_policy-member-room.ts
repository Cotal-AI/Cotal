import assert from "node:assert/strict";
import { accessRulePolicy } from "../src/access-rule-policy.js";
import {
  admitMember, admitMemberDocuments, commitMembershipEnd, commitMembershipEndDocuments, endKey, extendEndDocuments, installIntent,
  installIntentDocuments, ownerKey, policyOf, reserveChange, setForbidMarker, setStartedMark, settle, settleDocuments,
} from "../src/channel-tag-policy-head.js";
import { policyDocumentName } from "../src/policy-change-document.js";
import { readPolicy, writePolicyHead, type PolicyWriteBuild } from "../src/policy-head-write.js";
import { fixture, person } from "./_channel-tag-decision-fixture.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { sweepOrdinary, type TestRequest } from "./_policy-change-fixture.js";
import { completeEmptyStart, openPolicyTestWorld, preparePolicyCut, type Opened } from "./_policy-store-cells.js";
import { hex, key } from "./_policy-start-fixture.js";

const HEAD_LIMIT = 262_144;
const TAGS = 100;
const FORBIDS = 20;
const PREEXISTING = 245;
const member = (n: number) => key(10_000 + n);
const mark = hex(101), at = 1000;
const revision = (head: Parameters<PolicyWriteBuild>[0]) => policyOf(head).revision;
const write = (world: Opened, build: PolicyWriteBuild, reads: Parameters<typeof writePolicyHead>[1]["reads"] = () => []) => writePolicyHead(world.store, { reads, build });

async function read(world: Opened) {
  const found = await readPolicy(world.observer);
  assert(found.status === "read");
  return found;
}

async function counts(world: Opened) {
  const { state: { last_seq, messages } } = await world.observer.log.manager.streams.info(world.observer.log.stream);
  const { state: { messages: documents } } = await world.observer.log.manager.streams.info(`KV_cotal_policy_documents_${world.store.log.placement.space}`);
  return { last_seq, messages, documents };
}

async function land(world: Opened, build: PolicyWriteBuild, reads?: Parameters<typeof writePolicyHead>[1]["reads"]) {
  const result = await write(world, build, reads);
  assert(result.status === "landed", result.status);
  return result.head;
}

function tagInventory() {
  return Array.from({ length: TAGS }, (_, n) => {
    const object = { kind: "channel", id: `capacity.${n.toString().padStart(3, "0")}` }, tag = `team:capacity-${n}`;
    return { object, owner: person.id, tag, record: JSON.stringify({ v: 1, object, tag, writerOwner: person.id, addedBy: person, addedAt: at }) };
  });
}

async function fill(world: Opened) {
  const members = Object.fromEntries(Array.from({ length: PREEXISTING - 1 }, (_, n) => [ownerKey(member(n)), hex(n)]));
  await world.tagged.editFixtureHead(head => ({ ...head, members: { [ownerKey(person.id)]: "interval-1", ...members } }));
  await world.tagged.editPolicyHere({ assignments: tagInventory() });
  await land(world, head => setStartedMark(head, mark));
  await completeEmptyStart(world, mark);
  const begun = await land(world, setForbidMarker), policy = accessRulePolicy(world.store, () => {});
  let base = revision(begun);
  for (let n = 0; n < FORBIDS; n++) base = await policy.withdraw(person.id, `capacity.forbid.${n}`, base);

  let next = PREEXISTING - 1;
  while (true) {
    const before = await read(world), beforeCounts = await counts(world), id = member(next);
    const result = await write(world, (head, docs) => admitMember(head, docs, { person: id, fresh: hex(next) }, new Map()), admitMemberDocuments);
    if (result.status === "full") {
      assert.deepEqual(await counts(world), beforeCounts);
      assert.deepEqual(await read(world), before);
      const active = Object.values(before.head.members).filter(interval => interval !== null).length;
      assert.equal(active, next + 1);
      assert.equal(before.head.members[ownerKey(id)], undefined);
      return { head: before.head, active };
    }
    assert(result.status === "landed", result.status);
    next++;
  }
}

async function endMember(world: Opened, person: string, n: number, base: string) {
  const changeId = hex(20_000 + n), attempt = `member-room-${n}`;
  const request: TestRequest = { changeId, attempt, receiptKey: endKey(changeId), base, change: { kind: "end-membership", person },
    altered: [], reach: [{ kind: "person", id: person }], unresolved: [] };
  await land(world, head => reserveChange(head, world.change.reservationOf(request, head, at), at));
  const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan), bytes = world.change.documents[name];
  assert(bytes && await world.store.policy.putDocument(name, bytes) === "stored");
  await land(world, (head, docs) => installIntent(head, docs, { changeId, attempt, plan, change: request.change }), () => installIntentDocuments({ changeId, plan }));
  const ended = await land(world, (head, docs) => commitMembershipEnd(head, docs, { changeId, attempt, altered: [], obligations: [], unresolved: [], decisions: [],
    token: world.change.nextToken(), at }), head => commitMembershipEndDocuments(head, changeId));
  await land(world, (head, docs) => sweepOrdinary(head, docs, { changeId, token: world.change.nextToken() }), extendEndDocuments);
  const pruned = await write(world, (head, docs) => settle(head, docs, { token: world.change.nextToken(), runs: [] }), settleDocuments);
  assert(pruned.status === "landed" || pruned.status === "unchanged");
  return revision(ended);
}

export async function policyMemberRoom(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tagged = await fixture(broker, account, { maxHeadBytes: HEAD_LIMIT });
  try {
    const world = await openPolicyTestWorld(tagged, account);
    try {
      const { head, active } = await fill(world), assignments = policyOf(head).assignments;
      assert(Array.isArray(assignments));
      assert.deepEqual([assignments.length, head.cut?.records?.forbids], [TAGS, FORBIDS]);
      console.log(`POLICY-RECORDS head-limit=${HEAD_LIMIT} members=${active}`);
      assert(active >= PREEXISTING + 5);
      const commit = await preparePolicyCut(world, 800), cut = await commit(world.store);
      assert(cut.status === "landed");
      let base = revision(cut.head);
      for (const [n, name] of Object.keys(head.members).entries()) base = await endMember(world, JSON.parse(name) as string, n, base);
      const done = (await read(world)).head;
      assert.equal(Object.values(done.members).filter(interval => interval === null).length, active);
      assert.equal(done.cut?.records?.forbids, FORBIDS);
      assert.deepEqual(policyOf(done).assignments, assignments);
    } finally { for (const kind of ["runs", "documents"]) await world.store.log.manager.streams.delete(`KV_cotal_policy_${kind}_${account.space}`); }
  } finally { await tagged.close(); }
}
