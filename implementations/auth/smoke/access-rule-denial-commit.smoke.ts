import assert from "node:assert/strict";
import { EpEnvelopeError } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { accessRulePolicy } from "../src/access-rule-policy.js";
import { logTime } from "../src/channel-tag-log-broker.js";
import { ownerKey, POLICY_HEAD_CAPS, policyOf, setForbidMarker, setStartedMark } from "../src/channel-tag-policy-head.js";
import { readPolicy, writePolicyHead } from "../src/policy-head-write.js";
import { fixture, person } from "./_channel-tag-decision-fixture.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { completeEmptyStart, openPolicyTestWorld, preparePolicyCut } from "./_policy-store-cells.js";

const reader = person.id, other = `u_${"b".repeat(26)}`;
const verify = async () => {};

function deferred() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

type World = Awaited<ReturnType<typeof openPolicyTestWorld>>;
type Policy = ReturnType<typeof accessRulePolicy>;

async function checkReadOverlapsWrite({ store }: World, revision: string) {
  const found = deferred(), resume = deferred();
  let pause = true;
  const guarded = accessRulePolicy({ ...store, policy: { ...store.policy, async readDocuments(names) {
    if (!pause) return store.policy.readDocuments(names);
    pause = false;
    const read = await store.policy.readDocuments(names);
    found.release();
    await resume.ready;
    return read;
  } } }, () => {});
  let sends = 0;
  const read = guarded.release(reader, "overlap", verify, async () => { sends++; });
  const refused = assert.rejects(read, /changed during the response check/);
  let written: string;
  try {
    await Promise.race([found.ready, read.then(() => assert.fail("the reader did not pause after proving the head"))]);
    written = await guarded.withdraw(reader, "overlap", revision);
  } finally { resume.release(); }
  await refused;
  assert.equal(sends, 0);
  assert.equal(await guarded.check(other, "overlap"), written);
  assert.equal(await guarded.check(reader, "allowed"), written);
  return written;
}

async function withholdHeldResponse(policy: Policy, revision: string) {
  const paused = deferred(), resume = deferred();
  let sends = 0;
  const held = policy.release(reader, "held", async () => { paused.release(); await resume.ready; }, async () => { sends++; });
  const refused = assert.rejects(held, /withdrawn/);
  let written: string;
  try {
    await Promise.race([paused.ready, held.then(() => assert.fail("the response was not held"))]);
    written = await policy.withdraw(reader, "held", revision);
  } finally { resume.release(); }
  await refused;
  assert.equal(sends, 0);
  return written;
}

async function writeWhileReceiptOpen(world: World, policy: Policy, stale: string, revision: string) {
  const channel = "restricted", sent = deferred(), receipt = deferred();
  let sends = 0;
  const prior = policy.release(reader, channel, verify, (...args: unknown[]) => {
    assert.deepEqual(args, [], "a response handoff receives no policy revision");
    sends++;
    sent.release();
    return receipt.ready;
  });
  let written: string;
  try {
    await Promise.race([sent.ready, prior.then(() => assert.fail("the response settled before the receipt"))]);
    await assert.rejects(policy.withdraw(reader, channel, stale), { code: "conflict" });
    assert.equal(await policy.check(reader, channel), revision);
    const paused = deferred(), resume = deferred();
    world.tagged.placementAuthority.beforeAccept = async cut => {
      if (cut.kind === "policy") { paused.release(); await resume.ready; }
    };
    const writing = policy.withdraw(reader, channel, revision);
    try {
      await Promise.race([paused.ready, writing.then(() => assert.fail("the append did not pause before acceptance"))]);
      await assert.rejects(policy.check(reader, channel), /changed during the response check/);
      assert.equal(await policy.check(other, channel), revision);
      assert.equal(await policy.check(reader, "allowed"), revision);
    } finally { resume.release(); world.tagged.placementAuthority.beforeAccept = undefined; }
    written = await writing;
    await policy.release(other, channel, verify, verify);
    await policy.release(reader, "allowed", verify, verify);
  } finally { receipt.release(); }
  await prior;
  await assert.rejects(policy.release(reader, channel, verify, async () => { sends++; }), /withdrawn/);
  assert.equal(sends, 1);
  return written;
}

async function checkCommit(world: World) {
  const { store, observer, tagged } = world;
  const fenced = new EpEnvelopeError("unavailable", "synthetic continuity loss");
  let serving = true;
  const policy = accessRulePolicy(store, () => { if (!serving) throw fenced; });
  const first = await policy.check(reader, "restricted");
  await assert.rejects(policy.withdraw(reader, "restricted", first), /forbid-write marker is unset/);
  assert.equal(await policy.check(reader, "restricted"), first);
  const startId = "e".repeat(32);
  assert.equal((await writePolicyHead(store, { reads: () => [], build: head => setStartedMark(head, startId) })).status, "landed");
  await completeEmptyStart(world, startId);
  assert.equal((await writePolicyHead(store, { reads: () => [], build: setForbidMarker })).status, "landed");
  const revision = await policy.check(reader, "restricted");
  await assert.rejects(policy.withdraw(`u_${"c".repeat(26)}`, "restricted", revision), /no readable space membership binding/);
  await assert.rejects(policy.withdraw(reader, "foo/bar", revision), { code: "bad-request" });
  await assert.rejects(policy.withdraw(reader, "restricted", "0\n"), { code: "bad-request" });
  await assert.rejects(policy.release(reader, "", verify, verify), { code: "bad-request" });

  tagged.placementAuthority.beforeAccept = async cut => { if (cut.kind === "policy") serving = false; };
  try { await assert.rejects(policy.withdraw(reader, "uncommitted", revision), fenced); }
  finally { serving = true; tagged.placementAuthority.beforeAccept = undefined; }
  assert.equal(await policy.check(reader, "uncommitted"), revision, "continuity loss before dispatch stores nothing");

  const overlap = await checkReadOverlapsWrite(world, revision);
  const held = await withholdHeldResponse(policy, overlap);
  const committed = await writeWhileReceiptOpen(world, policy, revision, held);
  assert.equal(await policy.withdraw(reader, "restricted", committed), committed, "a current retry does not add another audit row");
  const snapshot = await readPolicy(observer);
  assert.equal(snapshot.status, "read");
  assert.equal(policyOf(snapshot.head).revision, committed);
  assert.equal(snapshot.head.owners, undefined);
  const rules = Object.values(snapshot.head.cut?.personReadForbids ?? {}).sort((left, right) => left.audit.seq - right.audit.seq);
  assert.deepEqual(rules.map(({ rule }) => rule.which.id), ["overlap", "held", "restricted"]);
  const at = logTime(store.log);
  assert.deepEqual(rules.map(({ rule, audit }) => [audit.writer, audit.seq, audit.at, rule.createdAt]),
    [1, 2, 3].map(seq => ["local operator", seq, at, at]));
  assert.deepEqual(rules.map(({ audit }) => audit.after), rules.map(({ rule }) => rule));
  return { committed, used: rules.length };
}

async function checkIndependentLimits(world: World, current: string, used: number) {
  const { store, observer } = world;
  const policy = accessRulePolicy(store, () => {});
  for (let n = used; n < POLICY_HEAD_CAPS.personReadForbids; n++) {
    current = await policy.withdraw(reader, `bounded.${n}`, current);
  }
  const full = await readPolicy(observer);
  assert.equal(full.status, "read");
  assert.equal(Object.keys(full.head.cut?.personReadForbids ?? {}).length, POLICY_HEAD_CAPS.personReadForbids);
  assert.deepEqual(full.head.cut?.rules, {});
  await assert.rejects(policy.withdraw(reader, "too-many", current), { code: "resource-exhausted" });
  assert.deepEqual(await readPolicy(observer), full, "a full person table refuses only the new entry");
  const cut = await (await preparePolicyCut(world, 1))(store);
  assert.equal(cut.status, "landed");
  assert.equal(Object.keys(cut.head.cut?.rules ?? {}).length, 1);
  assert.deepEqual(cut.head.cut?.personReadForbids, full.head.cut?.personReadForbids);
  await assert.rejects(policy.check(reader, "restricted"), /withdrawn/);
  current = policyOf(cut.head).revision;
  assert.equal(await policy.check(other, "work.pay"), current);
  const removed = await policy.remove(reader, "restricted", current);
  const after = await readPolicy(observer);
  assert.equal(after.status, "read");
  assert.equal(Object.keys(after.head.cut?.personReadForbids ?? {}).length, POLICY_HEAD_CAPS.personReadForbids);
  assert.deepEqual(after.head.cut?.rules, cut.head.cut?.rules);
  assert.equal(await policy.check(reader, "restricted"), removed, "removal still commits with no free person forbid slot");
}

const suite = createSuite(), broker = await startHostedAuthFixture("denial-commit", 1);
try {
  const account = broker.accounts[0]!;
  const tagged = await fixture(broker, account);
  try {
    await tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "interval-2" } }));
    const world = await openPolicyTestWorld(tagged, account);
    const { committed, used } = await checkCommit(world);
    suite.check("denial and audit commit together, withhold held reads, and do not wait for an earlier receipt", true);
    await checkIndependentLimits(world, committed, used);
    suite.check("an agent cut still commits when the person forbid table is full", true);
  } finally { await tagged.close(); }
} finally { await broker.close(); }
suite.finish();
