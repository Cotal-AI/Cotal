import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MAX_CHANNEL_LENGTH } from "@cotal-ai/core";
import type { PersonReadForbid } from "../src/access-rule-record.js";
import { logTime, readRequestLog } from "../src/channel-tag-log-broker.js";
import { encodeCheckpoint, encodeLogEvent, logDigest, transitionHeader } from "../src/channel-tag-log-records.js";
import {
  admitMember, admitMemberDocuments, changeKey, commitPersonReadForbid, endKey, ownerKey, POLICY_HEAD_CAPS, policyOf,
  removePersonReadForbid, reserveChange, setForbidMarker, setStartedMark, type PolicyHeadState,
} from "../src/channel-tag-policy-head.js";
import type { RegistrationHead } from "../src/channel-tag-store.js";
import { widestPolicyHead } from "../src/policy-head-room.js";
import { readPolicy, writePolicyHead, type PolicyWriteBuild } from "../src/policy-head-write.js";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { fixture, person } from "./_channel-tag-decision-fixture.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { B, C, D, hex, markId } from "./_policy-start-fixture.js";
import { completeEmptyStart, endAllAtEdge, openPolicyTestWorld, preparePolicyCut, retainedForms } from "./_policy-store-cells.js";

type Cell = (broker: HostedAuthFixture, account: HostedAuthAccount) => Promise<void>;
type World = Awaited<ReturnType<typeof openPolicyTestWorld>>;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const projectedBytes = (head: RegistrationHead) => bytes(widestPolicyHead(head));
const makeRule = (n: number, id = hex(500 + n)): PersonReadForbid => ({ v: 1, id, who: person, action: "read",
  which: { kind: "channel", id: `${"a".repeat(MAX_CHANNEL_LENGTH - 2)}.${n}` }, effect: "may-not", createdAt: 1000 });
const write = ({ store }: World, build: PolicyWriteBuild) => writePolicyHead(store, { reads: () => [], build });
const addRule = (head: RegistrationHead, rule: PersonReadForbid) => commitPersonReadForbid(head, rule, policyOf(head).revision);
const setRule = (world: World, rule: PersonReadForbid) => write(world, head => addRule(head, rule));
const removeRule = (world: World, rule: PersonReadForbid) => write(world,
  head => removePersonReadForbid(head, rule.who.id, rule.which.id, policyOf(head).revision, 1000));

async function snapshot({ observer }: World) {
  const found = await readPolicy(observer);
  assert(found.status === "read");
  return found;
}

async function inWorld<T>(broker: HostedAuthFixture, account: HostedAuthAccount, maxHeadBytes: number | undefined, run: (world: World) => Promise<T>) {
  const tagged = await fixture(broker, account, maxHeadBytes === undefined ? undefined : { maxHeadBytes });
  const world = await openPolicyTestWorld(tagged, account);
  try { return await run(world); }
  finally {
    try { for (const kind of ["documents", "runs"]) await world.store.log.manager.streams.delete(`KV_cotal_policy_${kind}_${account.space}`); }
    finally { await tagged.close(); }
  }
}

async function admit({ store }: World, person: string, n: number) {
  return writePolicyHead(store, { reads: admitMemberDocuments, build: (head, docs) => admitMember(head, docs, { person, fresh: hex(n) }) });
}

async function startAndEnable(world: World) {
  for (const [n, member] of [B, C].entries()) assert.equal((await admit(world, member, n + 1)).status, "landed");
  assert.equal((await write(world, head => setStartedMark(head, markId))).status, "landed");
  assert((await completeEmptyStart(world, markId)).cut?.start?.done);
  assert.equal((await write(world, setForbidMarker)).status, "landed");
}

function exactLimit(world: World, head: RegistrationHead) {
  const forms = retainedForms(world, head);
  return Math.max(forms.next.body + forms.next.header, forms.checkpoint.body + forms.checkpoint.header);
}

function limitWithRules(broker: HostedAuthFixture, account: HostedAuthAccount, count: number) {
  return inWorld(broker, account, undefined, async world => {
    await startAndEnable(world);
    let { head } = await snapshot(world);
    for (let n = 1; n <= count; n++) {
      const made = addRule(head, makeRule(n));
      assert(made.status === "next");
      head = made.head;
    }
    return exactLimit(world, head);
  });
}

async function eightRules(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const count = POLICY_HEAD_CAPS.personReadForbids, limit = await limitWithRules(broker, account, count);
  await inWorld(broker, account, limit, async world => {
    await startAndEnable(world);
    const checkRoom = (head: RegistrationHead) => assert(bytes(head) <= projectedBytes(head), "the stored head fits within its projection");
    const checkStored = async () => {
      const { head } = await snapshot(world);
      checkRoom(head);
      return head;
    };
    const rules = Array.from({ length: count }, (_, n) => makeRule(n + 1));
    let head = await checkStored();
    for (const rule of rules) {
      assert.equal((await setRule(world, rule)).status, "landed");
      head = await checkStored();
    }
    const entries = head.cut?.personReadForbids;
    assert(entries && Object.keys(entries).length === count);
    console.log(`policy head: ${bytes(head)} bytes; one stored person rule entry: ${bytes(entries[rules[0]!.id])} bytes`);

    const cut = await preparePolicyCut(world, 1, checkRoom);
    assert.equal((await cut(world.store)).status, "landed");
    await checkStored();
    await endAllAtEdge(world, 3, bytes, projectedBytes, 0);
    head = await checkStored();
    assert.deepEqual(head.cut?.personReadForbids, entries);
    for (const rule of rules) {
      assert.equal((await removeRule(world, rule)).status, "landed");
      head = await checkStored();
    }
    assert(Object.values(head.cut?.personReadForbids ?? {}).every(entry => entry.removal));
    assert.equal(Object.keys(head.cut?.personReadForbids ?? {}).length, count);
  });
}

const atOneRule = (run: (world: World) => Promise<void>): Cell => async (broker, account) => {
  const limit = await limitWithRules(broker, account, 1);
  await inWorld(broker, account, limit, async world => {
    await startAndEnable(world);
    assert.equal((await setRule(world, makeRule(1))).status, "landed");
    await run(world);
  });
};

const ruleFull = atOneRule(async world => {
  const before = await snapshot(world);
  assert.deepEqual(await setRule(world, makeRule(2)), { status: "full" });
  assert.deepEqual(await snapshot(world), before);
  await endAllAtEdge(world, 3, bytes, projectedBytes, 0);
});

const memberFull = atOneRule(async world => {
  const before = await snapshot(world);
  assert.deepEqual(await admit(world, D, 3), { status: "full" });
  assert.deepEqual(await snapshot(world), before);
  await endAllAtEdge(world, 3, bytes, projectedBytes, 0);
});

function handmadeHead(head: RegistrationHead, count: number): RegistrationHead {
  const personReadForbids: NonNullable<PolicyHeadState["personReadForbids"]> = {};
  for (let seq = 1; seq <= count; seq++) {
    const rule = makeRule(seq);
    personReadForbids[rule.id] = { rule, audit: { v: 1, seq, op: "write", writer: "local operator", at: rule.createdAt, before: null, after: rule } };
  }
  return { ...head, auditSeq: count, cut: { forbidWrite: true, rules: {}, receipts: {}, reservations: {}, intents: {}, changes: {}, personReadForbids } };
}

async function seedUnusualCheckpoint({ store }: World, makeHead: (head: RegistrationHead) => RegistrationHead) {
  const { log } = store, history = await readRequestLog(log), previous = history.points.at(-1), snapshot = history.snapshot;
  assert(previous && snapshot && history.rows.size === 0);
  const head = makeHead(snapshot.head), id = `${log.placement.incarnation}:${randomUUID()}`;
  const before = { position: previous.seq, id: previous.id, digest: previous.digest, revision: previous.revision, floor: previous.floor };
  const body = Buffer.from(encodeCheckpoint({ v: 1, before, rows: [], head }));
  const headers = tagAppendHeaders(log.stream, id, previous.seq, previous.id);
  headers.set(transitionHeader, encodeLogEvent({ kind: "checkpoint", epoch: log.epoch }));
  headers.set("Nats-Rollup", "sub");
  const point = { ...previous, id, seq: previous.seq + 1, digest: logDigest(JSON.stringify([previous.digest, headers.toString(), logDigest(body)])) };
  // Only a fixture checkpoint can supply this state without making that state a writable transition.
  assert(log.proofs.witness.begin(previous, point));
  const ack = await log.manager.jetstream().publish(log.subject, body, { headers, retries: 1 });
  assert.equal(ack.seq, point.seq);
  log.proofs.witness.settle(point, "landed");
}

async function markWithRules(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const limit = await inWorld(broker, account, undefined, async world => {
    const initial = await snapshot(world), marked = setStartedMark(handmadeHead(initial.head, 1), markId);
    assert(marked.status === "next");
    return exactLimit(world, marked.head);
  });
  await inWorld(broker, account, limit, async world => {
    await seedUnusualCheckpoint(world, head => handmadeHead(head, 2));
    const before = await snapshot(world);
    assert.deepEqual(await write(world, head => setStartedMark(head, markId)), { status: "full" });
    assert.deepEqual(await snapshot(world), before);
    assert.equal(before.head.cut?.start, undefined);
    await seedUnusualCheckpoint(world, head => handmadeHead(head, 1));
    assert.equal((await write(world, head => setStartedMark(head, markId))).status, "landed");
    assert((await completeEmptyStart(world, markId)).cut?.start?.done);
    assert.deepEqual((await snapshot(world)).head.cut?.personReadForbids, handmadeHead(before.head, 1).cut?.personReadForbids);
  });
}

async function lastRoomRace(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const limit = await limitWithRules(broker, account, 1);
  await inWorld(broker, account, limit, async world => {
    await startAndEnable(world);
    const before = await snapshot(world), seen: string[] = [];
    const { placementAuthority } = world.tagged;
    let entered!: () => void, resume!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { resume = resolve; });
    placementAuthority.beforeAccept = async cut => {
      if (cut.kind !== "policy") return;
      placementAuthority.beforeAccept = undefined;
      entered();
      await wait;
    };
    const loser = write(world, head => { seen.push(policyOf(head).revision); return addRule(head, makeRule(1)); });
    let winner: Awaited<ReturnType<typeof setRule>>;
    try {
      await Promise.race([paused, loser.then(() => assert.fail("the first writer did not reach acceptance"))]);
      winner = await writePolicyHead(world.observer, { reads: () => [], build: head => addRule(head, makeRule(2)) });
    } finally { placementAuthority.beforeAccept = undefined; resume(); }
    assert(winner.status === "landed");
    assert.deepEqual(await loser, { status: "full" });
    assert.deepEqual(seen, [policyOf(before.head).revision, policyOf(winner.head).revision]);
    const after = await snapshot(world);
    assert.deepEqual(after.head, winner.head);
    assert.equal(after.position.sequence, before.position.sequence + 1);
  });
}

async function distinctIds(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await inWorld(broker, account, undefined, async world => {
    await seedUnusualCheckpoint(world, head => handmadeHead(head, 1));
    const rule = makeRule(1);
    assert.deepEqual(await write(world, head => setStartedMark(head, rule.id)), { status: "no-commit" });
    assert.equal((await removeRule(world, rule)).status, "landed");
    const removed = await snapshot(world);
    assert.deepEqual(await write(world, head => setStartedMark(head, rule.id)), { status: "no-commit" });
    assert.deepEqual(await snapshot(world), removed);
    assert.equal((await write(world, head => setStartedMark(head, markId))).status, "landed");
    await completeEmptyStart(world, markId);
    assert.deepEqual(await setRule(world, makeRule(2, markId)), { status: "no-commit" });
    const { head } = await snapshot(world);
    const cutState = head.cut;
    assert(cutState?.start?.done && cutState.changes[changeKey(markId)]);
    assert.deepEqual(addRule({ ...head, cut: { ...cutState, changes: {} } }, makeRule(2, markId)), { status: "no-commit" },
      "the mark still holds its ID after the finished start is pruned");
    assert.deepEqual(await setRule(world, makeRule(2, rule.id)), { status: "no-commit" });

    const reserve = (head: RegistrationHead, id: string) => {
      const at = logTime(world.store.log);
      return reserveChange(head, { v: 1, kind: "end-membership", changeId: id, attempt: "end-attempt", receiptKey: endKey(id),
        base: policyOf(head).revision, deadline: at + 100, person: person.id, interval: head.members[ownerKey(person.id)] }, at);
    };
    assert.deepEqual(await write(world, head => reserve(head, rule.id)), { status: "replay" });
    const endId = hex(531), cutId = 530;
    assert.equal((await write(world, head => reserve(head, endId))).status, "landed");
    const cut = await preparePolicyCut(world, cutId);
    assert.equal((await cut(world.store)).status, "landed");
    assert.deepEqual(await setRule(world, makeRule(2, endId)), { status: "no-commit" });
    assert.deepEqual(await setRule(world, makeRule(2, hex(cutId))), { status: "no-commit" });
    assert.equal((await setRule(world, makeRule(2))).status, "landed");
    assert((await snapshot(world)).head.cut?.changes[changeKey(markId)]);
  });
}

export const policyStartRuleCells: readonly (readonly [string, Cell])[] = [
  ["join 1 eight longest person rules leave every end, a cut and all removals room", eightRules],
  ["join 2 a person rule at the byte limit stores nothing and ends still land", ruleFull],
  ["join 3 an admission without room for its end stores nothing and ends still land", memberFull],
  ["join 4 a start with existing rules must fit before its mark can land", markWithRules],
  ["join 5 the writer rereads after losing a race for the last rule's room", lastRoomRace],
  ["join 6 start, end, cut and person rule ids cannot collide, including removed rules", distinctIds],
];
