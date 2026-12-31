import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as deadline } from "node:timers/promises";
import { epAuthBucket, mintLifecycleUid, recordsBucket } from "@cotal-ai/core";
import {
  admitMember, admitMemberDocuments, changeKey, closeKey, commitMembershipEndDocuments, commitStart, dropAttempt, extendEnd, extendEndDocuments, installIntent,
  intentKey, ownerKey, policyOf, policyTransition, reserveChange, reservationKey, setForbidMarker, setOwner, setStartedMark,
  type Built,
} from "../src/channel-tag-policy-head.js";
import { appendRequestLog, logTime, readRequestLog } from "../src/channel-tag-log-broker.js";
import { encodeLogEvent, transitionHeader } from "../src/channel-tag-log-records.js";
import { checkCutAgentRequest } from "../src/cut-agent-request.js";
import { issuanceFenceRead } from "../src/cut-fence-reads.js";
import { activateLifecycleAtUid, registryStores } from "../src/lifecycle-registry.js";
import { encodePolicyChangeDocument, policyDocumentName, readPolicyChangeDocument } from "../src/policy-change-document.js";
import { ensureRootCredential } from "../src/root-credential.js";
import { writePolicyHead, type PolicyWriteBuild, type PolicyWriteResult } from "../src/policy-head-write.js";
import { readActiveRoots, readObligationOwners } from "../src/policy-root-reading.js";
import { widestPolicyHead } from "../src/policy-head-room.js";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { endAllAtEdge, retainedForms } from "./_policy-store-cells.js";
import { decide, person as tagWriter, pin } from "./_channel-tag-decision-fixture.js";
import { seedCustody } from "./closed-ledger-scans.cells.js";
import {
  A, B, C, D, activeOn, agentRoot, commit as commitStartFixture, endDocument, hex, join as joinFixture, key, mark, markId, ordinaryEnd, personOf,
  planStart, revoke, root, settleRoots, startFixture, swept as sweepFixture, type Obligation, type StartFixture, type StartKeys,
} from "./_policy-start-fixture.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

type Cell = (broker: HostedAuthFixture, account: HostedAuthAccount) => Promise<void>;

function reportUnobserved(result: PolicyWriteResult): PolicyWriteResult {
  if (result.status === "unobserved") console.log(result.cause instanceof Error ? result.cause.message : String(result.cause));
  return result;
}

function withObservationMessages<Args extends unknown[]>(write: (...args: Args) => Promise<PolicyWriteResult>) {
  return (...args: Args) => write(...args).then(reportUnobserved);
}

const commit = withObservationMessages(commitStartFixture);
const join = withObservationMessages(joinFixture);
const swept = withObservationMessages(sweepFixture);

const onSpace = (body: (f: StartFixture) => Promise<void>): Cell => async (broker, account) => {
  const f = await startFixture(broker, account);
  try { await body(f); } finally { await f.close(); }
};
const bytes = (head: unknown) => Buffer.byteLength(JSON.stringify(head));
const own = (person: string, ...obligations: Obligation[]): StartKeys[number] => ({ person, open: false, obligations });
const cid = changeKey(markId);
const countDocuments = async (f: StartFixture) => (await f.observer.log.manager.streams.info(`KV_cotal_policy_documents_${f.observer.log.placement.space}`)).state.messages;

const markRace = onSpace(async f => {
  await f.tagged.editFixtureHead(head => ({ ...head, members: { [ownerKey(A)]: `${markId}.${hex(2)}` } }));
  const before = await f.read();
  assert.deepEqual(await f.write(head => setStartedMark(head, markId)), { status: "no-commit" });
  assert.deepEqual(await f.read(), before);
  await f.tagged.editFixtureHead(head => ({ ...head, members: { [ownerKey(A)]: "before-start" } }));
  const { nc } = f.tagged.writer, request = nc.request;
  let lost = false;
  nc.request = async function (subject, data, options) {
    const reply = await request.call(this, subject, data, options);
    if (!lost && subject === f.tagged.subject) { lost = true; throw new Error("withheld mark acknowledgement"); }
    return reply;
  };
  try {
    const before = await f.read();
    let firstReading: (() => void) | undefined, release: (() => void) | undefined;
    const read = new Promise<void>(resolve => { firstReading = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const second = writePolicyHead(f.observer, { reads: () => [], observe: async () => { firstReading?.(); await gate; },
      build: head => setStartedMark(head, hex(101)) }).then(reportUnobserved);
    let first;
    try {
      await Promise.race([read, second.then(result => { throw new Error(`second writer returned ${result.status} before observing`); }),
        deadline(10_000, undefined, { ref: false }).then(() => { throw new Error("second writer did not reach observe"); })]);
      first = await f.write(head => setStartedMark(head, markId));
    }
    finally { release?.(); }
    const other = await second;
    const after = await f.read(), id = after.head.cut?.start?.changeId;
    assert(id && lost);
    assert.equal(after.position.sequence, before.position.sequence + 1);
    assert.equal(policyOf(after.head).revision, policyOf(before.head).revision);
    assert.equal(first.status, "landed");
    assert.deepEqual(other, { status: "started", changeId: markId });
    assert.deepEqual(await f.write(head => setStartedMark(head, hex(102))), { status: "started", changeId: id });
  } finally { nc.request = request; }
});

const startSizes: Cell = async (broker, account) => {
  const sizes: number[] = [];
  // Use independent incarnations so all three writes start at the same policy revision.
  for (const count of [0, 1, 300]) {
    const f = await startFixture(broker, account);
    try {
      const keys: StartKeys[number][] = [];
      for (let n = 0; n < count; n++) {
        const owner = key(n + 50), row = await root(f, owner, n + 1000);
        keys.push(own(owner, row.obligation));
      }
      await mark(f); await planStart(f, keys.map(row => row.person));
      const before = await f.read();
      assert.equal((await commit(f, keys)).status, "landed");
      const after = await f.read(), entry = after.head.cut?.changes[cid]; assert(entry);
      sizes.push(bytes({ ...entry, open: false })); // The boolean spelling is independent of the key count.
      assert.deepEqual([after.head.members, policyOf(after.head)], [before.head.members, policyOf(before.head)]);
      assert.equal((await endDocument(f)).keys.length, count);
      assert.equal(after.head.cut?.start?.done, count === 0 ? true : undefined);
    } finally { await deleteLedgerStores(f); await f.close(); }
  }
  assert.equal(new Set(sizes).size, 1, "the variable-size key list does not enter the head");
};

async function deleteLedgerStores(f: StartFixture) {
  const { space } = registryStores(f.registry);
  await Promise.all([epAuthBucket(space), recordsBucket(space)].map(bucket => f.observer.log.manager.streams.delete(`KV_${bucket}`)));
}

const selectKeys = onSpace(async f => {
  const active = await root(f, A, 1), ended = await root(f, B, 2, "expired_root", 1), absent = await root(f, C, 3), between = await root(f, D, 4);
  const returned = key(5), revoked = key(6), late = key(7);
  await root(f, returned, 5);
  await revoke(f, await root(f, revoked, 6));
  await seedCustody(f.registry, { reservation: true });
  await f.tagged.editFixtureHead(head => ({ ...head, members: { [ownerKey(A)]: "active", [ownerKey(B)]: null, [ownerKey(D)]: "ends-between", [ownerKey(returned)]: "returned" } }));
  await mark(f); await ordinaryEnd(f, D, 30);
  await planStart(f, [B, C, D]);
  let readings = 0;
  // The competing admission sees no root for late. A root arriving behind it is excluded by membership on the new base.
  const answer = await commit(f, [own(B, ended.obligation), own(C, absent.obligation), own(D, between.obligation)], undefined, async () => {
    const rows = await readActiveRoots(f.reading);
    if (++readings === 1) {
      assert.equal((await join(f, late, 71)).status, "landed");
      await root(f, late, 71);
    }
    return rows;
  });
  assert.equal(answer.status, "restart");
  assert.equal(readings, 2);
  await planStart(f, [B, C, D], undefined, false);
  assert.equal((await commit(f, [own(B, ended.obligation), own(C, absent.obligation), own(D, between.obligation)])).status, "landed");
  assert.deepEqual((await endDocument(f)).keys.map(row => row.person), [B, C, D]);
  assert.equal(activeOn(await f.read(), late), `${markId}.${hex(71)}`);
  assert.equal((await readActiveRoots(f.reading)).get(A)?.[0]?.credentialId, active.credentialId, "an active member's root was read, then excluded");
});

const sameRevisionRetry: Cell = async (broker, account) => {
  const f = await startFixture(broker, account, undefined, true);
  try {
    const tag = await f.tagged.register(tagWriter, "6", "team:eng"), a = await root(f, A, 1), b = await root(f, B, 2);
    await mark(f); await planStart(f, [A, B]);
    const before = await f.read(), observations: string[][] = [];
    const candidates = [own(A, a.obligation), own(B, b.obligation)];
    const result = await writePolicyHead(f.store, { reads: head => commitMembershipEndDocuments(head, markId), observe: async () => {
      const owners = await readObligationOwners(f.reading, candidates.flatMap(row => row.obligations));
      const roots = await readActiveRoots(f.reading), keys = candidates.filter(row => roots.has(row.person));
      observations.push(keys.map(row => row.person));
      if (observations.length === 1) {
        assert.equal((await decide(f.tagged, tag, await pin(f.tagged))).kind, "stopped");
        const moved = await f.read();
        assert(moved.position.sequence > before.position.sequence);
        assert.equal(policyOf(moved.head).revision, policyOf(before.head).revision);
        await revoke(f, b);
      }
      return { roots, owners, keys };
    }, build: (head, docs, { roots, owners, keys }) => commitStart(head, docs,
      { changeId: markId, attempt: "start-attempt", token: f.change.nextToken(), at: 1000, keys }, roots, owners) }).then(reportUnobserved);
    assert.equal(result.status, "landed");
    assert.deepEqual(observations, [[A, B], [A]]);
    assert.deepEqual((await endDocument(f)).keys.map(row => row.person), [A]);
  } finally { await f.close(); }
};

const rootBetweenReadings = onSpace(async f => {
  const a = await root(f, A, 1);
  await mark(f); await planStart(f, [A]);
  const before = await f.read(), count = await countDocuments(f);
  let added: Awaited<ReturnType<typeof root>> | undefined;
  const first = await commit(f, [own(A, a.obligation)], undefined, async () => {
    added = await root(f, A, 2);
    return readActiveRoots(f.reading);
  });
  assert.deepEqual(first, { status: "no-commit" });
  assert.deepEqual(await f.read(), before);
  assert.equal(await countDocuments(f), count);
  assert(added);
  assert.equal((await commit(f, [own(A, a.obligation, added.obligation)])).status, "landed");
});

const refusedReadings = onSpace(async f => {
  const first = await root(f, A, 1), { authKv } = registryStores(f.registry);
  await mark(f); await planStart(f, [A]);
  const failEvery = async (attempt: () => Promise<{ status: string }>) => {
    const before = await f.read(), count = await countDocuments(f);
    assert.equal((await attempt()).status, "unobserved");
    assert.deepEqual(await f.read(), before);
    assert.equal(await countDocuments(f), count);
  };
  const scans = async (attempt: () => Promise<{ status: string }>) => {
    const stored = await authKv.get(first.rowKey); assert(stored);
    await authKv.put(first.rowKey, new TextEncoder().encode("{}"));
    try { await failEvery(attempt); } finally { await authKv.put(first.rowKey, stored.value); }
    const wrong = await root(f, "local", 90 + ++wrongCount);
    try { await failEvery(attempt); } finally { await revoke(f, wrong); }
    f.scanFault.afterFirstFetch = async () => { throw new Error("scan stopped after the first fetch"); };
    try { await failEvery(attempt); } finally { f.scanFault.afterFirstFetch = undefined; }
  };
  let wrongCount = 0;
  await scans(() => join(f, B, 20));
  assert.equal((await join(f, B, 20)).status, "landed");
  await planStart(f, [A], undefined, false);
  await scans(() => commit(f, [own(A, first.obligation)]));
  await failEvery(() => commit(f, [own(A, first.obligation, { ...first.obligation, lifecycle: mintLifecycleUid() })]));
  assert.equal((await commit(f, [own(A, first.obligation)])).status, "landed");
  await scans(() => swept(f, [A]));
  assert.equal((await swept(f, [A])).status, "no-commit", "a whole reading sees the active row");
  await revoke(f, first);
  assert.equal((await swept(f, [A])).status, "landed");
});

const eightRounds = onSpace(async f => {
  let readings = 0;
  const before = await f.read();
  const result = await writePolicyHead(f.store, { reads: () => [], observe: async () => {
    await f.land(head => setOwner(head, key(100 + ++readings)));
  }, build: head => setStartedMark(head, markId) }).then(reportUnobserved);
  assert.deepEqual(result, { status: "moved" });
  const after = await f.read();
  assert.equal(readings, 8);
  assert.equal(after.position.sequence, before.position.sequence + 8);
  assert.equal(after.head.cut?.start, undefined);
  assert.equal((await mark(f)).head.cut?.start?.changeId, markId);
});

const checksOwners = onSpace(async f => {
  const a = await root(f, A, 1), b = await root(f, B, 2), outsider = await agentRoot(f, C, 3);
  const owned = await agentRoot(f, A, 4), chat = await root(f, A, 5, "chat_a"), historical = await root(f, A, 6);
  await revoke(f, historical);
  assert.equal((await join(f, C, 1)).status, "landed");
  await mark(f); await planStart(f, [A]);
  const aWork = [a.obligation, owned.obligation, chat.obligation, historical.obligation];
  const complete = [own(A, ...aWork), own(B, b.obligation)], before = await f.read();
  assert.equal((await commit(f, [complete[0]!])).status, "no-commit");
  assert.equal((await commit(f, [...complete, own(C, outsider.obligation)])).status, "no-commit");
  assert.equal((await commit(f, complete)).status, "replan");
  assert.deepEqual(await f.read(), before);
  await planStart(f, [A, B], undefined, false);
  const planned = await f.read();
  for (const bad of [own(A, ...aWork.slice(1)), own(A, ...aWork, outsider.obligation), own(A, ...aWork, { ...a.obligation, principal: outsider.obligation.principal }),
    own(A, ...aWork, { ...outsider.obligation, principal: personOf(A) }),
    own(A, ...aWork, { ...a.obligation, principal: personOf(C) })]) {
    assert.equal((await commit(f, [bad, complete[1]!])).status, "no-commit");
  }
  assert.deepEqual(await f.read(), planned);
  assert.equal((await commit(f, complete)).status, "landed");
  assert.deepEqual((await endDocument(f)).obligations.map(row => row.lifecycle), [...aWork, b.obligation].map(row => row.lifecycle));
});

const independentKeys = onSpace(async f => {
  const [a, b, c] = await Promise.all([root(f, A, 1), root(f, B, 2), root(f, C, 3)]);
  await mark(f); await planStart(f, [A, B, C]);
  assert.equal((await commit(f, [own(A, a.obligation), own(B, b.obligation), own(C, c.obligation)])).status, "landed");
  await revoke(f, a);
  assert.equal((await swept(f, [A])).status, "landed");
  assert.deepEqual((await endDocument(f)).keys.map(row => row.swept), [true, false, false]);
  assert.equal((await f.read()).head.cut?.start?.done, undefined);
  assert.equal((await join(f, B, 10)).status, "landed");
  assert.equal((await join(f, C, 11)).status, "landed");
  await ordinaryEnd(f, C, 20);
  await settleRoots(f, [a.lifecycle, b.lifecycle]);
  assert.deepEqual((await endDocument(f)).keys.map(row => row.swept), [true, true, true]);
  assert.equal((await f.read()).head.cut?.start?.done, undefined, "open work still blocks completion");
  const end = await settleRoots(f, [c.lifecycle]);
  assert.equal(end.head.cut?.changes[cid]?.open, false);
  assert.deepEqual(end.head.cut?.start, { changeId: markId, done: true });
});

const settleAndPrune = onSpace(async f => {
  const a = await root(f, A, 1);
  await mark(f); await planStart(f, [A]);
  assert.equal((await commit(f, [own(A, a.obligation)])).status, "landed");
  assert.equal((await join(f, A, 30)).status, "landed");
  await ordinaryEnd(f, A, 31);
  await revoke(f, a);
  assert.equal((await swept(f, [A], hex(31))).status, "landed");
  for (let n = 0; n < 8; n++) {
    const person = key(n + 50);
    assert.equal((await join(f, person, n + 40)).status, "landed");
    await ordinaryEnd(f, person, n + 50);
    assert.equal((await swept(f, [person], hex(n + 50))).status, "landed");
  }
  const before = await f.read();
  assert.equal(Object.values(before.head.cut?.changes ?? {}).filter(row => !row.open).length, 9, "extend removed nothing");
  assert.equal((await endDocument(f)).keys[0]?.swept, false);
  const after = await settleRoots(f, [a.lifecycle]);
  assert.equal(after.head.cut?.changes[changeKey(hex(31))], undefined);
  assert.equal((await endDocument(f)).keys[0]?.swept, true);
  assert.equal(after.head.cut?.start?.done, true);
});

const sameRevision = onSpace(async f => {
  assert.equal((await join(f, A, 1)).status, "landed");
  await ordinaryEnd(f, A, 30);
  assert.equal((await swept(f, [A], hex(30))).status, "landed");
  await mark(f); await planStart(f, []);
  assert.equal((await commit(f, [])).status, "landed");
  for (let n = 0; n < 7; n++) {
    const person = key(n + 40);
    assert.equal((await join(f, person, n + 10)).status, "landed");
    await ordinaryEnd(f, person, n + 40);
    assert.equal((await swept(f, [person], hex(n + 40))).status, "landed");
  }
  const before = await f.read(), changes = before.head.cut?.changes; assert(changes);
  assert.equal(changes[cid]?.revision, changes[changeKey(hex(30))]?.revision);
  assert.equal(Object.keys(changes).length, 9);
  const after = await settleRoots(f);
  assert.equal(after.head.cut?.changes[changeKey(hex(30))], undefined);
  assert(after.head.cut?.changes[cid]);
});

function close(f: StartFixture, changeId: string, person: string, obligations: readonly Obligation[]) {
  return writePolicyHead(f.store, { reads: extendEndDocuments,
    observe: async () => {
      const owners = await readObligationOwners(f.reading, obligations);
      return { owners, roots: await readActiveRoots(f.reading) };
    },
    build: (head, docs, { roots, owners }) => closeKey(head, docs, { changeId, person, obligations, token: f.change.nextToken() }, roots, owners) }).then(reportUnobserved);
}

function sweepWork(f: StartFixture, changeId: string, person: string, sweep: readonly Obligation[]) {
  return writePolicyHead(f.store, { reads: extendEndDocuments, observe: async () => sweep.length ? readObligationOwners(f.reading, sweep) : undefined,
    build: (head, docs, owners) => extendEnd(head, docs, { changeId, token: f.change.nextToken(), keys: [{ person, sweep }] }, undefined, owners) }).then(reportUnobserved);
}

function fenceKey(snapshot: Awaited<ReturnType<StartFixture["read"]>>, owner: string, changeId: string) {
  assertFenced(snapshot, owner, "open-key", changeId);
  assert.equal(issuanceFenceRead(snapshot, snapshot.documents, { kind: "person", person: D }).answer, "clear");
}

function subjectsOf(owner: string): Parameters<typeof issuanceFenceRead>[2][] {
  const agentUid = `ag_${key(89).slice(2)}`;
  return [{ kind: "person", person: owner }, { kind: "chat-session", row: { owner } },
    { kind: "agent", record: { owner, agentUid }, chain: { v: 1, agentUid, startChain: [] } }];
}

function assertFenced(snapshot: Awaited<ReturnType<StartFixture["read"]>>, owner: string, why: "open-key" | "reached", changeId: string) {
  for (const subject of subjectsOf(owner)) {
    const answer = issuanceFenceRead(snapshot, snapshot.documents, subject);
    assert(answer.answer === "fenced" && answer.why === why);
    assert(why === "open-key" ? answer.ends.includes(changeId) : answer.intents.includes(intentKey(changeId)));
  }
}

const openKeys = onSpace(async f => {
  assert.equal((await join(f, A, 1)).status, "landed");
  const a = await root(f, A, 1), other = await agentRoot(f, B, 2);
  const ended = await ordinaryEnd(f, A, 40, true);
  fenceKey(ended, A, hex(40));
  assert.deepEqual(await join(f, A, 2), { status: "open-key", changeId: hex(40) });
  await mark(f); await planStart(f, [A, B]);
  assert.equal((await commit(f, [{ ...own(A, a.obligation), open: true }, own(B, other.obligation)])).status, "landed");
  const after = await settleRoots(f, [a.lifecycle, other.lifecycle]);
  fenceKey(after, A, markId);
  assert.equal(after.head.cut?.changes[changeKey(hex(40))]?.later, true);
  assert.equal((await endDocument(f, hex(40))).keys[0]?.swept, false, "a later start cannot sweep an open key");
  assert.equal((await endDocument(f)).keys[0]?.open, true);
  const refuse = [[], [a.obligation, other.obligation], [a.obligation, { ...other.obligation, principal: personOf(A) }],
    [a.obligation, { ...a.obligation, principal: other.obligation.principal }]];
  for (const obligations of refuse) assert.equal((await close(f, markId, A, obligations)).status, "no-commit");
  assert.deepEqual(await f.read(), after);
  assert.equal((await close(f, hex(40), A, [a.obligation])).status, "landed");
  assert.equal((await close(f, markId, A, [a.obligation])).status, "landed");
  assert.equal((await endDocument(f)).keys[0]?.open, false);
  assert.equal((await endDocument(f)).obligations.at(-1)?.mark.state, "open");
  await settleRoots(f, [a.lifecycle]);
  const fresh = await root(f, A, 3);
  for (const obligation of [other.obligation, { ...other.obligation, principal: personOf(A) }, { ...fresh.obligation, principal: other.obligation.principal }]) {
    assert.equal((await sweepWork(f, markId, A, [obligation])).status, "no-commit");
  }
  assert.equal((await sweepWork(f, markId, A, [fresh.obligation])).status, "landed");
});

function missingOwner(person: string, n: number): Obligation {
  return { principal: personOf(person), lifecycle: mintLifecycleUid(), superseded: [hex(n)], replace: false, readSteps: true };
}

const missingReservation = onSpace(async f => {
  const a = await root(f, A, 1);
  const reserve = (obligation: Obligation, actor: string) => activateLifecycleAtUid(f.registry,
    { owner: A, actor, lifecycleUid: obligation.lifecycle, managerInstance: "policy-start" });
  const unobserved = async (attempt: () => Promise<{ status: string }>) => {
    const before = await f.read(), count = await countDocuments(f);
    assert.equal((await attempt()).status, "unobserved");
    const after = await f.read();
    assert.deepEqual(after, before);
    assert.equal(await countDocuments(f), count);
    return after;
  };
  await mark(f); await planStart(f, [A]);
  const start = missingOwner(A, 100), closing = missingOwner(A, 101), sweeping = missingOwner(A, 102);
  const startCall = () => commit(f, [{ ...own(A, a.obligation, start), open: true }]);
  const planned = await unobserved(startCall);
  assert(planned.head.cut?.intents[intentKey(markId)]);
  assert.equal(planned.head.cut?.start?.done, undefined);
  assertFenced(planned, A, "reached", markId);
  await reserve(start, "known_start");
  assert.equal((await startCall()).status, "landed");
  await settleRoots(f, [a.lifecycle, start.lifecycle]);
  await revoke(f, a);

  const closeCall = () => close(f, markId, A, [closing]);
  const open = await unobserved(closeCall);
  assert.equal((await endDocument(f)).keys[0]?.open, true);
  fenceKey(open, A, markId);
  assert.deepEqual(await join(f, A, 99), { status: "open-key", changeId: markId });
  await reserve(closing, "known_close");
  assert.equal((await closeCall()).status, "landed");
  const settled = await settleRoots(f, [closing.lifecycle]);
  for (const subject of subjectsOf(A)) {
    assert.equal(issuanceFenceRead(settled, settled.documents, subject).answer, "clear", `${subject.kind} is clear after closing the key and settling its work`);
  }

  const sweepCall = () => sweepWork(f, markId, A, [sweeping]);
  const unswept = await unobserved(sweepCall);
  assert.equal(unswept.head.cut?.changes[cid]?.open, true);
  assert.equal((await endDocument(f)).keys[0]?.swept, false);
  await reserve(sweeping, "known_sweep");
  assert.equal((await sweepCall()).status, "landed");
});

const closeWithPriorCoverage = onSpace(async f => {
  const first = await root(f, A, 1);
  await mark(f); await planStart(f, [A]);
  assert.equal((await commit(f, [{ ...own(A, first.obligation), open: true }])).status, "landed");
  const second = await root(f, A, 2), before = await f.read();
  assert.deepEqual(await close(f, markId, A, []), { status: "no-commit" });
  assert.deepEqual(await f.read(), before);
  assert.equal((await close(f, markId, A, [second.obligation])).status, "landed");
  const document = await endDocument(f);
  assert.deepEqual(document.keys, [{ person: A, open: false, swept: false }]);
  assert.deepEqual(document.obligations.map(row => row.lifecycle), [first.lifecycle, second.lifecycle]);
});

const admissions = onSpace(async f => {
  let reads = 0;
  const observe = () => { reads++; return readActiveRoots(f.reading); };
  assert.equal((await join(f, A, 1, observe)).status, "landed");
  assert.deepEqual([reads, activeOn(await f.read(), A)], [0, hex(1)]);
  const old = await root(f, B, 2);
  await mark(f);
  assert.deepEqual(await join(f, B, 2, observe), { status: "old-access" });
  assert.equal(reads, 1);
  assert.equal((await join(f, C, 3, observe)).status, "landed");
  assert.deepEqual([reads, activeOn(await f.read(), C)], [2, `${markId}.${hex(3)}`]);
  await planStart(f, [B]);
  assert.equal((await commit(f, [own(B, old.obligation)])).status, "landed");
  assert.equal((await join(f, B, 4, observe)).status, "landed");
  assert.deepEqual([reads, activeOn(await f.read(), B)], [2, `${markId}.${hex(4)}`]);
  const before = await f.read(), entry = before.head.cut?.changes[cid]; assert(entry);
  const name = policyDocumentName(markId, entry.document);
  for (const docs of [{}, { ...before.documents, [name]: new Uint8Array([0]) }]) {
    const refused = await f.write(head => {
      const { head: sameHead } = before;
      assert.deepEqual(head, sameHead);
      return admitMember(head, docs, { person: D, fresh: hex(9) });
    });
    assert.deepEqual(refused, { status: "unreadable", changeId: markId });
    assert.deepEqual(await f.read(), before);
  }
});

const admissionRace = onSpace(async f => {
  const old = await root(f, A, 1);
  let rounds = 0;
  const result = await writePolicyHead(f.store, { reads: admitMemberDocuments, observe: async head => {
    if (++rounds === 1) { await mark(f); return undefined; }
    assert.equal(head.cut?.start?.changeId, markId);
    return readActiveRoots(f.reading);
  }, build: (head, docs, roots) => admitMember(head, docs, { person: A, fresh: hex(1) }, roots) }).then(reportUnobserved);
  assert.deepEqual(result, { status: "old-access" });
  assert.equal(rounds, 2);
  assert.equal(activeOn(await f.read(), A), undefined);
  await revoke(f, old);
  assert.equal((await join(f, A, 1)).status, "landed");
});

const deadWorker = onSpace(async f => {
  await mark(f);
  const first = await planStart(f, [], "first");
  const before = await f.read(), row = before.head.cut?.intents[intentKey(markId)]; assert(row);
  const reserve = (attempt: string) => f.write(head => reserveChange(head, { ...f.change.reservationOf(first, head, row.deadline), attempt }, row.deadline));
  assert.deepEqual(await reserve("first"), { status: "unchanged" });
  assert.deepEqual(await reserve("second"), { status: "attempted", changeId: markId });
  assert.deepEqual(await f.write(head => dropAttempt(head, { changeId: markId, now: row.deadline })), { status: "no-commit" });
  assert.equal(commitStart(before.head, before.documents, { changeId: markId, attempt: "first", token: hex(6), at: 1000, keys: [] },
    new Map(), { lifecycles: new Map(), agents: new Map() }).status, "next", "the original can still finish without a replacement");
  await f.land(head => dropAttempt(head, { changeId: markId, now: row.deadline + 1 }));
  await planStart(f, [], "second");
  assert.deepEqual(await reserve("first"), { status: "attempted", changeId: markId });
  const plan = f.change.planFor(first);
  assert.deepEqual(await f.write((head, documents) => installIntent(head, documents, { changeId: markId, attempt: "first", plan, change: first.change })), { status: "no-commit" });
  assert.deepEqual(await f.write(head => dropAttempt(head, { changeId: markId, attempt: "first" })), { status: "no-commit" });
  assert.deepEqual(await commit(f, [], "first"), { status: "no-commit" });
  assert.equal((await commit(f, [], "second")).status, "landed");
  assert.deepEqual(await reserve("first"), { status: "replay" });
});

const exactEdge: Cell = async (broker, account) => {
  for (const count of [1, 100]) {
    const seed = async (f: StartFixture) => {
      const members = Object.fromEntries(Array.from({ length: count }, (_, n) => [ownerKey(key(n + 400)), "original-interval"]));
      await f.tagged.editFixtureHead(head => ({ ...head, members }));
    };
    const measuring = await startFixture(broker, account);
    let limit: number;
    try {
      await seed(measuring);
      const before = await measuring.read(), start = setStartedMark(before.head, markId); assert(start.status === "next");
      const forms = retainedForms(measuring, start.head);
      limit = forms.checkpoint.body + forms.checkpoint.header;
      assert(limit > forms.next.body + forms.next.header);
    } finally { await measuring.close(); }
    const short = await startFixture(broker, account, limit - 1);
    try {
      await seed(short);
      const before = await short.read();
      assert.deepEqual(await short.write(head => setStartedMark(head, markId)), { status: "full" });
      assert.deepEqual(await short.read(), before);
      assert.equal(await countDocuments(short), 0);
    } finally { await short.close(); }
    const f = await startFixture(broker, account, limit);
    try {
      await seed(f);
      const keys: StartKeys[number][] = [], rows: Awaited<ReturnType<typeof root>>[] = [];
      for (let n = 0; n < 300; n++) {
        const person = key(n + 20), row = await root(f, person, n + 2000);
        rows.push(row); keys.push(own(person, row.obligation));
      }
      const size = (head: Parameters<PolicyWriteBuild>[0]) => bytes(widestPolicyHead(head));
      let bound = size((await mark(f)).head);
      const checkRoom = async () => {
        const { head } = await f.read(), next = size(head);
        assert(bytes(head) <= next && next <= bound, "every step stays within its reserved head size");
        bound = next;
      };
      await planStart(f, keys.map(row => row.person)); await checkRoom();
      assert.equal((await commit(f, keys)).status, "landed"); await checkRoom();
      for (const row of rows) await revoke(f, row);
      assert.equal((await swept(f, keys.map(row => row.person))).status, "landed"); await checkRoom();
      await settleRoots(f, rows.map(row => row.lifecycle)); await checkRoom();
      assert.equal((await f.read()).head.cut?.start?.done, true);
      await endAllAtEdge(f, count, bytes, size);
    } finally { await deleteLedgerStores(f); await f.close(); }
  }
};

const typedLog = onSpace(async f => {
  const from = (build: Built) => { assert(build.status === "next"); return build; };
  const reject = async (build: Built, kind: "policy" | "end", damage: (head: Parameters<PolicyWriteBuild>[0]) => Parameters<PolicyWriteBuild>[0]) => {
    const before = await f.read(), good = from(build), bad = damage(good.head);
    assert.equal(policyTransition(before.head, good.head), kind);
    assert.equal(policyTransition(before.head, bad), undefined);
    const history = await readRequestLog(f.store.log);
    await assert.rejects(() => appendRequestLog(f.store.log, history, bad, { kind, epoch: f.store.log.epoch }), /ChannelTagTransitionUnproved/);
    assert.deepEqual(await f.read(), before);
  };
  const notStarted = await f.read(), fresh = hex(40);
  await reject(admitMember(notStarted.head, notStarted.documents, { person: D, fresh }), "policy",
    head => ({ ...head, members: { ...head.members, [ownerKey(D)]: `${markId}.${fresh}` } }));
  assert.equal((await join(f, D, 40)).status, "landed");
  const admitted = await f.read();
  assert.equal(activeOn(admitted, D), fresh);
  await reject(setStartedMark(admitted.head, markId), "policy", head => ({ ...head, auditSeq: 1 }));
  await mark(f);
  const a = await root(f, A, 1);
  assert.equal((await join(f, B, 9)).status, "landed");
  await ordinaryEnd(f, B, 9);
  const before = await f.read();
  const reserve = (head: typeof before.head) => {
    const at = logTime(f.store.log);
    return reserveChange(head, { v: 1, changeId: markId, kind: "start", attempt: "first", base: policyOf(head).revision,
      deadline: at + 100, receiptKey: `memberend.${markId}` }, at);
  };
  await reject(reserve(before.head), "end", head => {
    const cut = head.cut!, reservation = cut.reservations[reservationKey(markId)]!;
    return { ...head, cut: { ...cut, reservations: { [reservationKey(markId)]: { ...reservation, receiptKey: `memberend.${hex(901)}` } } } };
  });
  await f.land(reserve);
  const reservation = await f.read();
  const dropped = dropAttempt(reservation.head, { changeId: markId, attempt: "first" });
  await reject(dropped, "end", head => ({ ...head, cut: { ...head.cut!, start: { changeId: hex(900) } } }));
  await f.land(() => dropped);
  await planStart(f, [A]);
  const planned = await f.read(), owners = await readObligationOwners(f.reading, [a.obligation]), roots = await readActiveRoots(f.reading);
  const active = await f.read(), starter = personOf(A);
  const agentUid = `ag_${key(89).slice(2)}`;
  const subjects: Parameters<typeof issuanceFenceRead>[2][] = [{ kind: "person", person: starter.id }, { kind: "chat-session", row: { owner: A } },
    { kind: "agent", record: { agentUid, owner: A }, chain: { v: 1, agentUid, startChain: [] } }];
  for (const subject of subjects) {
    const result = issuanceFenceRead(active, active.documents, subject);
    assert(result.answer === "fenced" && result.why === "reached");
  }
  const outsider = issuanceFenceRead(active, active.documents, { kind: "person", person: D });
  assert.equal(outsider.answer, "unfenced-by-reach");
  const built = from(commitStart(planned.head, planned.documents, { changeId: markId, attempt: "start-attempt", at: 1000, token: hex(40), keys: [own(A, a.obligation)] }, roots, owners));
  await reject(built, "end", head => ({ ...head, members: { ...head.members, [ownerKey(A)]: null } }));
  await reject(built, "end", head => ({ ...head, cut: { ...head.cut!, start: { changeId: markId, done: true } } }));
  const cut = built.head.cut!, oldKey = changeKey(hex(9)), old = cut.changes[oldKey]; assert(old?.open);
  const wrong = { ...built.head, cut: { ...cut, changes: { ...cut.changes, [oldKey]: { ...old, later: true as const } } } };
  assert.equal(policyTransition(planned.head, wrong), "end");
  assert.deepEqual(await f.write(() => ({ ...built, head: wrong })), { status: "unproved" });
  assert.deepEqual(await f.read(), planned);
  assert.equal((await f.write(() => built)).status, "landed");
  const committed = await f.read();
  await reject(admitMember(committed.head, committed.documents, { person: A, fresh: hex(4) }), "policy",
    head => ({ ...head, members: { ...head.members, [ownerKey(A)]: `${hex(900)}.${hex(4)}` } }));
  assert.equal((await join(f, A, 4)).status, "landed");
  const accepted = await readRequestLog(f.observer.log), prior = accepted.points.at(-1), head = accepted.snapshot?.head;
  assert(prior && head);
  const added = from(admitMember(head, (await f.read()).documents, { person: C, fresh: hex(40) }));
  const invalid = { ...added.head, members: { ...added.head.members, [ownerKey(C)]: hex(40) } };
  const headers = tagAppendHeaders(f.store.log.stream, `${f.store.log.placement.incarnation}:${randomUUID()}`, prior.seq, prior.id);
  headers.set(transitionHeader, encodeLogEvent({ kind: "policy", epoch: f.store.log.epoch }));
  await f.store.log.manager.jetstream().publish(f.store.log.subject, JSON.stringify(invalid), { headers, retries: 1 });
  await assert.rejects(() => readRequestLog(f.observer.log), /invalid retained history transition/);
});

const cutGate = onSpace(async f => {
  const body = { requestId: "request", agent: `ag_${key(38).slice(2)}`, action: "read", which: { kind: "channel", id: "work.pay" } };
  const before = await mark(f);
  assert.deepEqual(setForbidMarker(before.head), { status: "no-commit" });
  assert.equal(checkCutAgentRequest(body, before.head).ok, false);
  const forged = { ...before.head, cut: { ...before.head.cut!, forbidWrite: true as const },
    policy: { ...policyOf(before.head), revision: String(BigInt(policyOf(before.head).revision) + 1n) } };
  assert.equal(policyTransition(before.head, forged), undefined);
  const history = await readRequestLog(f.store.log);
  await assert.rejects(() => appendRequestLog(f.store.log, history, forged, { kind: "policy", epoch: f.store.log.epoch }), /ChannelTagTransitionUnproved/);
  await planStart(f, []);
  assert.equal((await commit(f, [])).status, "landed");
  const completed = await f.read(), allowed = setForbidMarker(completed.head);
  assert(allowed.status === "next");
  const cut = allowed.head.cut; assert(cut?.start?.done);
  assert.equal(policyTransition(completed.head, allowed.head), "policy");
  const lostDone = { ...allowed.head, cut: { ...cut, start: { changeId: cut.start.changeId } } };
  assert.equal(policyTransition(completed.head, lostDone), undefined);
  const completedHistory = await readRequestLog(f.store.log);
  await assert.rejects(() => appendRequestLog(f.store.log, completedHistory, lostDone, { kind: "policy", epoch: f.store.log.epoch }), /ChannelTagTransitionUnproved/);
  assert.deepEqual(await f.read(), completed);
  const done = await f.land(setForbidMarker);
  assert.equal(checkCutAgentRequest(body, done.head).ok, true);
});

const rootIdInDocument = onSpace(async f => {
  assert.equal(f.tagged.inspector.nc.info?.version, "2.15.1");
  assert.notEqual(f.tagged.writer.nc, f.tagged.inspector.nc);
  const actor = "document_root", lifecycleUid = mintLifecycleUid();
  const credentialId = await ensureRootCredential(f.registry, { owner: A, actor, lifecycleUid, managerInstance: "policy-start" });
  const { space, incarnation } = f.store.log.placement, changeId = hex(995), token = hex(996);
  const encode = (id: string) => encodePolicyChangeDocument({ v: 1, space, incarnation, changeId, kind: "cut", base: "1", revision: "2", at: 1,
    affected: 1, obligations: [{ id: `${changeId}.${token}.1`, principal: personOf(A), lifecycle: lifecycleUid, superseded: [id],
      replace: true, readSteps: false, from: "commit", mark: { state: "open" } }], decisions: [], decisionsServed: true, unresolved: [], waits: { records: [], unresolved: [] } }, token);
  assert.match(credentialId, /^[a-z0-9]{26,32}$/);
  const encoded = encode(credentialId);
  assert.equal(await f.store.policy.putDocument(encoded.name, encoded.bytes), "stored");
  const back = await f.observer.policy.readDocuments([encoded.name]);
  assert(back.status === "read");
  const read = readPolicyChangeDocument(back.documents, encoded.locator, { space, incarnation, changeId, kind: "cut", revision: "2" });
  assert(read.status === "read");
  assert.deepEqual(read.document.obligations[0]?.superseded, [credentialId]);
  for (const id of [`a.${"a".repeat(24)}`, `A${"a".repeat(25)}`, "a".repeat(25), `sha256-${hex(1, 64)}`])
    assert.throws(() => encode(id), /policy-document: credential id/);
});

export const policyStartCells: readonly (readonly [string, Cell])[] = [
  ["change documents name real root credentials and refuse malformed IDs", rootIdInDocument],
  ["1 the first mark wins a race and survives its lost acknowledgement", markRace],
  ["3 zero, one and 300 keys have the same head entry size", startSizes],
  ["4 selects only nonmembers with active roots and rereads on a moved head", selectKeys],
  ["4 a tag attempt moves the head at the same revision and the second reading selects the keys", sameRevisionRetry],
  ["4 a root appearing after the ownership reading must be covered", rootBetweenReadings],
  ["5 refused registry reads write neither a head nor its documents", refusedReadings],
  ["6 eight head moves cause eight observations and no mark", eightRounds],
  ["7 commit proves the complete keys, active roots and both owners", checksOwners],
  ["8 each key sweeps independently and the last closed obligation completes the mark", independentKeys],
  ["9 settle sweeps a superseded key before pruning its later end", settleAndPrune],
  ["10 a start is newer than an ordinary end at the same revision", sameRevision],
  ["11 open keys fence releases and only the right close and sweep work is accepted", openKeys],
  ["11 close adds only work not already covered by an open obligation", closeWithPriorCoverage],
  ["11 a missing reservation leaves the intent or key in place and the same write can retry", missingReservation],
  ["12 admissions read roots only before start commits and refuse damaged open ends", admissions],
  ["13 an admission crossing the mark observes roots on retry", admissionRace],
  ["14 a replacement uses the mark ID and a fresh attempt", deadWorker],
  ["15 the exact byte edge covers 300 keys and every active membership", exactEdge],
  ["16 typed appends refuse damaged transitions and the writer proves later flags", typedLog],
  ["17 the forbid marker and cut requests wait for completion", cutGate],
];
