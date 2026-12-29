import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { encodeAuditRecord, readAuditArchive, type TagAuditRecord } from "../src/channel-tag-audit-archive.js";
import { enterChannelTagWrite, type EntryAuthority } from "../src/channel-tag-entry.js";
import { appendRequestLog, checkpointRequestLog, openRequestLog, readRequestLog } from "../src/channel-tag-log-broker.js";
import { policyHeadDocuments } from "../src/channel-tag-policy-head.js";
import type { RequestLogCut } from "../src/channel-tag-log-proof.js";
import { decodeCheckpoint, transitionHeader, type RequestCheckpoint } from "../src/channel-tag-log-records.js";
import { removableRows } from "../src/channel-tag-log-write.js";
import type { SavedTagCharge, SavedTagNative, TagSave, TagSaveWork } from "../src/channel-tag-save-records.js";
import type { TagGate6Authority } from "../src/channel-tag-staging.js";
import type { Registration, RegistrationAudit, RegistrationSnapshot } from "../src/channel-tag-store.js";
import type { StoredTagTerminal } from "../src/channel-tag-terminal.js";
import { decide, decisionModule, fixture, fixtureAudit, limitsFor, person, pin, policyModule, reply, revision, silent, type Creator, type Fixture,
  type FixtureHead } from "./_channel-tag-decision-fixture.js";
import { changedReply } from "./_channel-tag-log-checkpoint-cells.js";
import { openPolicyTestWorld, preparePolicyCut } from "./_policy-store-cells.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { assignment, bob, effectFixture, fact, grant, rule, worker } from "./channel-tag-decision-effects.js";
import { emptyGuarantee, mixedInventory, pathAuthority, policyClose } from "./channel-tag-decision-staging.js";

type Read = Awaited<ReturnType<Fixture["read"]>>;
type Trace = Parameters<typeof pathAuthority>[0];
type Answer = ReturnType<Fixture["writer"]["nc"]["request"]>;
type Saved = { original: Creator; row: Registration; audit: TagSave["audit"];
  save: { attempt: string; position: number; id: string; digest: string } };

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const operationAt = (at: number, index: number) => {
  const stamp = at.toString(16).padStart(12, "0");
  return `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8001-${index.toString(16).padStart(12, "0")}`;
};
// A tag is stored only when a read rule names it; "missing" keeps the rule from ever matching.
const naming = (...tags: string[]) => ({ ...neutralSave, rules: [rule("01", { tags: [...tags, "missing"] })] });
const attemptsIn = (head: FixtureHead) => Object.values(head.registrations).map(row => row.attempt);

function nowOf(head: FixtureHead) {
  assert(head.now !== null);
  return head.now;
}

/** The horizon stays 100, so the live floor is the new time minus 99. */
const moveTime = (f: Fixture, by: number) => f.editFixtureHead(head => ({ ...head, now: nowOf(head) + by }));

async function currentRevision(f: Fixture) {
  return ((await f.read()).head.policy as { revision: string }).revision;
}

/** STAND-IN: answers a close as the cell says, true by default, and keeps every attempt it was asked for. */
function closingGate(answer: (attempt: string) => boolean = () => true) {
  const asked: string[] = [];
  const gate = { ...pathAuthority([]), close: async (_space: string, _key: string, attempt: string) => {
    asked.push(attempt);
    return answer(attempt);
  } } satisfies TagGate6Authority;
  return { asked, gate };
}

/** Every cut that asked the authority for a checkpoint. The stand-in proves nothing about the audit in it, so the cells compare it. */
function watchCuts(f: Fixture) {
  const cuts: RequestLogCut[] = [], authority = f.placementAuthority, accept = authority.accept.bind(authority);
  authority.accept = (cut, append) => {
    if (cut.kind === "checkpoint") cuts.push(cut);
    return accept(cut, append);
  };
  return cuts;
}

/** Every copy or every checkpoint that the writer sends goes through `answer`, with its number and the real send. */
function watchSends(f: Fixture, kind: "copy" | "checkpoint", answer: (count: number, send: () => Answer) => Answer = (_count, send) => send()) {
  const nc = f.writer.nc, request = nc.request, prefix = `$KV.cotal_tag_audit_${f.openOptions.space}.`;
  let count = 0;
  nc.request = async function(subject, data, options) {
    const send = () => request.call(this, subject, data, options);
    const watched = kind === "copy" ? subject.startsWith(prefix)
      : subject === f.subject && options?.headers?.get(transitionHeader)?.startsWith("checkpoint:");
    return watched ? answer(++count, send) : send();
  };
  return { count: () => count, restore: () => { nc.request = request; } };
}

/** Save one tag through the real decision and keep what the head and the log hold right after it. */
async function saveTag(f: Fixture, tag: string, id: string): Promise<Saved> {
  const original = await f.register(person, await currentRevision(f), tag, id), decided = await decide(f, original, await pin(f));
  assert.equal(decided.kind, "stored", `${tag}: ${JSON.stringify(decided)}`);
  const { head, position } = await f.read(), row = head.registrations[original.key], terminal = row?.terminal;
  assert(row && terminal?.kind === "stored");
  const entry = await f.manager.streams.getMessage(f.stream, { seq: position });
  assert(entry?.header);
  assert.equal(entry.header.get(transitionHeader), `save:1:${original.attempt}`);
  const nativeId = entry.header.get("Nats-Msg-Id").slice(f.openOptions.incarnation.length + 1);
  return { original, row, audit: terminal.audit, save: { attempt: original.attempt, position, id: nativeId, digest: sha256(entry.data) } };
}

const firstAudit = (f: Fixture, account: HostedAuthAccount) =>
  fixtureAudit(f.manager, account.accountPublicKey, account.space, f.openOptions.incarnation);

/** What the archive has to hold after copying these saves in this order, worked out from what each save left behind. */
function copied(account: HostedAuthAccount, initial: RegistrationAudit, saves: readonly Saved[]) {
  let previous = initial.digest;
  const entries = saves.map(({ audit, save }) => {
    const text = JSON.stringify({ v: 1, previous, save, audit });
    previous = sha256(text);
    return { subject: `$KV.cotal_tag_audit_${account.space}.${audit.seq}`, text };
  });
  return { entries, audit: { created: initial.created, last: saves.length, digest: previous } };
}

async function archive(f: Fixture) {
  const { state } = await f.manager.streams.info(f.auditStream), entries: { subject: string; text: string }[] = [];
  assert.equal(state.messages, state.last_seq);
  for (let seq = 1; seq <= state.last_seq; seq++) {
    const message = await f.manager.streams.getMessage(f.auditStream, { seq });
    assert(message);
    entries.push({ subject: message.subject, text: Buffer.from(message.data).toString() });
  }
  return entries;
}

/** The entry right after `before` is a checkpoint of that head with only the named fields changed. */
async function checkpointAfter(f: Fixture, before: Read, changed: Pick<FixtureHead, "floor" | "audit" | "registrations">) {
  const entry = await f.manager.streams.getMessage(f.stream, { seq: before.position + 1 });
  assert(entry);
  assert.equal(entry.header?.get(transitionHeader), "checkpoint:1");
  const text = Buffer.from(entry.data).toString(), body = JSON.parse(text) as RequestCheckpoint;
  assert.equal(body.before.position, before.position);
  assert.equal(body.before.floor, before.head.floor);
  assert.deepEqual(body.head, { ...before.head, ...changed });
  return { text, body };
}

async function historyOf(f: Fixture) {
  return readRequestLog(await openRequestLog({ ...f.openOptions, ...f.inspector }));
}

/** The same space through a second binding with its own owner, because `f.call` and `editFixtureHead` wait for a running decision. */
async function successor(f: Fixture) {
  assert(policyModule);
  const owner = "fixture-successor";
  const store = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector, withExclusiveSelection: run => run(() => owner) });
  const authority: EntryAuthority = { ...f.authority, owner, store };
  const call = (operationId: string) => enterChannelTagWrite(authority, { requester: person, transportId: "successor",
    raw: Buffer.from(JSON.stringify({ form: "submit", operationId, channel: "build", tag: "team:eng", expectedRevision: "7" })) });
  const submit = async (operationId: string) => {
    const result = await call(operationId);
    assert(result.kind === "registered");
    return result;
  };
  return { store, call, submit };
}

async function repeatedRemoval(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tags = Array.from({ length: 10 }, (_, index) => `e${index + 1}`);
  const run = async (capacity: 3 | 32) => {
    const { f } = await effectFixture(broker, account, naming(...tags), { capacity });
    try {
      const initial = await firstAudit(f, account), cuts = watchCuts(f), saves: Saved[] = [];
      for (const [index, tag] of tags.entries()) {
        const before = await f.read(), at = nowOf(before.head), saved = await saveTag(f, tag, operationAt(at, index));
        if (capacity === 3 && index > 0 && index % 3 === 0) {
          const { audit } = copied(account, initial, saves), floor = at - 99;
          const { body } = await checkpointAfter(f, before, { floor, audit, registrations: {} });
          assert.deepEqual(body.rows, []);
          assert.equal(before.head.audit?.last, index - 3);
          assert.equal(audit.last, index);
          assert.equal(cuts.length, index / 3);
          assert.deepEqual(cuts.at(-1), { kind: "checkpoint", epoch: 1, at, floor, audit });
        }
        saves.push(saved);
        if (index % 3 === 2) await moveTime(f, 200);
      }
      assert.deepEqual(saves.map(({ audit }) => audit.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const { head } = await f.read(), gone = capacity === 3 ? saves.slice(0, 9) : [];
      assert.deepEqual(await archive(f), copied(account, initial, gone).entries);
      assert.deepEqual(head.audit, copied(account, initial, gone).audit);
      assert.deepEqual(head.registrations, Object.fromEntries(saves.slice(gone.length).map(({ original, row }) => [original.key, row])));
      for (const { save } of gone) assert.equal(await f.manager.streams.getMessage(f.stream, { seq: save.position }), null);
      return { removals: cuts.length, policy: head.policy, auditSeq: head.auditSeq };
    } finally { await f.close(); }
  };
  const small = await run(3), roomy = await run(32);
  assert.deepEqual(small, { removals: 3, policy: roomy.policy, auditSeq: 10 });
  assert.deepEqual(roomy, { removals: 0, policy: small.policy, auditSeq: 10 });
}

async function outOfOrder(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tag = "project:eng", { f } = await effectFixture(broker, account, { ...neutralSave, workerOwner: bob.id,
    assignments: [assignment(worker, tag, bob, bob.id)], grants: [grant("owner", fact(person)), grant("peer-cap", fact(bob))],
    rules: [rule("01", { tags: [{ kind: "value-join", category: "project" }], author: bob, trustedOwners: [person.id, bob.id] }),
      rule("02", { tags: ["n2", "n3", "n4", "n5", "n6", "missing"] })],
    extraEvidence: { gate6: pathAuthority([]) } }, { capacity: 3 });
  try {
    const initial = await firstAudit(f, account), first = await saveTag(f, tag, operationAt(1000, 1));
    assert(first.row.terminal?.kind === "stored");
    assert.deepEqual(first.row.terminal.work, { gains: [fact(worker)], losses: [], controls: [], native: [], charges: { member: null, outside: null } });
    const saves = [await saveTag(f, "n2", operationAt(1000, 2)), await saveTag(f, "n3", operationAt(1000, 3))];
    const allocation = (await historyOf(f)).rows.get(first.save.attempt);
    assert(allocation);
    await moveTime(f, 200);
    for (const [index, copies] of [2, 4].entries()) {
      const before = await f.read(), at = nowOf(before.head), { audit, entries } = copied(account, initial, saves);
      const next = await saveTag(f, `n${copies + 2}`, operationAt(at, copies + 2));
      const { body } = await checkpointAfter(f, before, { floor: at - 99, audit, registrations: { [first.original.key]: first.row } });
      assert.deepEqual(body.rows, [{ attempt: first.save.attempt, ...allocation }], "the registration with work and its row stay as they were");
      assert.deepEqual(await archive(f), entries);
      assert.deepEqual(entries.map(({ subject }) => Number(subject.split(".").at(-1))), [2, 3, 4, 5].slice(0, copies));
      saves.push(next);
      if (index === 0) {
        saves.push(await saveTag(f, "n5", operationAt(at, 5)));
        await moveTime(f, 200);
      }
    }
  } finally { await f.close(); }
}

async function promisedPlaces(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const charge = 16_384 + Buffer.byteLength(`$KV.cotal_tag_operations_${account.space}.entry.v1`) + 34;
  for (const limits of [{ maxRetainedMessages: 14 }, { maxRetainedMessages: 64, maxHeadBytes: 16_384, maxRetainedBytes: 14 * charge }]) {
    for (const by of [100, 99]) {
      const { asked, gate } = closingGate(), f = await fixture(broker, account, { capacity: 8, ...limits, evidence: { gate6: gate } });
      try {
        const audit = await firstAudit(f, account), cuts = watchCuts(f);
        const open = [await f.register(person, revision, "team:eng", operationAt(1000, 1)), await f.register(person, revision, "team:eng", operationAt(1000, 2))];
        await moveTime(f, by);
        const before = await f.read(), answer = await f.call(person, "submit", "third", operationAt(1000 + by, 3));
        if (by === 100) {
          assert(answer.kind === "registered");
          assert.deepEqual(asked, open.map(({ attempt }) => attempt));
          assert.deepEqual(cuts, [{ kind: "checkpoint", epoch: 1, at: 1100, floor: 1001, audit }]);
          await checkpointAfter(f, before, { floor: 1001, audit, registrations: {} });
          assert.deepEqual(attemptsIn((await f.read()).head), [answer.attempt]);
        } else {
          assert.deepEqual(answer, reply("third", "V"));
          assert.deepEqual([asked, cuts], [[], []]);
          assert.deepEqual(await f.read(), before);
        }
        assert.deepEqual(await archive(f), []);
      } finally { await f.close(); }
    }
  }
}

async function atTheFloor(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, naming("w1", "w2", "w3"), { capacity: 3 });
  try {
    const initial = await firstAudit(f, account), leaving = [await saveTag(f, "w1", operationAt(1000, 1)), await saveTag(f, "w2", operationAt(1000, 2))];
    await moveTime(f, 1);
    const stays = await saveTag(f, "w3", operationAt(1001, 3));
    await moveTime(f, 99);
    const next = await f.register(person, await currentRevision(f), "w1", operationAt(1100, 4)), { head } = await f.read();
    assert.equal(head.floor, 1001);
    assert.deepEqual(head.registrations[stays.original.key], stays.row);
    assert.deepEqual(attemptsIn(head), [stays.save.attempt, next.attempt]);
    assert.deepEqual(await archive(f), copied(account, initial, leaving).entries);
  } finally { await f.close(); }
}

async function closeAnswers(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const saves: Saved[] = [];
  let settled = false;
  const { asked, gate } = closingGate(attempt => {
    const index = saves.findIndex(({ save }) => save.attempt === attempt);
    if (settled || index === 3) return true;
    if (index === 2) throw new Error("close failed");
    return index === 1 ? undefined as unknown as boolean : false;
  });
  const { f } = await effectFixture(broker, account, { ...naming("c1", "c2", "c3", "c4"), extraEvidence: { gate6: gate } }, { capacity: 4 });
  try {
    const initial = await firstAudit(f, account);
    for (const index of [1, 2, 3, 4]) saves.push(await saveTag(f, `c${index}`, operationAt(1000, index)));
    await moveTime(f, 200);
    const all = saves.map(({ save }) => save.attempt), kept = saves.slice(0, 3), fourth = saves.slice(3);
    const next = await f.register(person, await currentRevision(f), "c1", operationAt(1200, 5));
    assert.deepEqual(asked, all);
    assert.deepEqual(attemptsIn((await f.read()).head), [...all.slice(0, 3), next.attempt]);
    assert.deepEqual(await archive(f), copied(account, initial, fourth).entries);
    settled = true;
    const last = await f.register(person, await currentRevision(f), "c1", operationAt(1200, 6));
    assert.deepEqual(asked, [...all, ...all.slice(0, 3)]);
    assert.deepEqual(attemptsIn((await f.read()).head), [next.attempt, last.attempt]);
    assert.deepEqual(await archive(f), copied(account, initial, [...fourth, ...kept]).entries);
  } finally { await f.close(); }
}

async function earlierCopies(broker: HostedAuthFixture, account: HostedAuthAccount) {
  let refused: string | undefined;
  const { gate } = closingGate(attempt => attempt !== refused);
  const { f } = await effectFixture(broker, account, { ...naming("p1", "p2", "p3"), extraEvidence: { gate6: gate } }, { capacity: 3 });
  try {
    const initial = await firstAudit(f, account), cuts = watchCuts(f), saves: Saved[] = [];
    for (const index of [1, 2, 3]) saves.push(await saveTag(f, `p${index}`, operationAt(1000, index)));
    await moveTime(f, 200);
    const before = await f.read(), policyRevision = await currentRevision(f), cut = { kind: "checkpoint", epoch: 1, at: 1200, floor: 1101 };
    const first = copied(account, initial, saves.slice(1)), second = copied(account, initial, [...saves.slice(1), ...saves.slice(0, 1)]);
    refused = saves[0]?.save.attempt;
    f.placementAuthority.archiveHeld = false;
    assert.deepEqual(await f.call(person, "submit", "not-held", operationAt(1200, 4), policyRevision), reply("not-held", "V"));
    assert.deepEqual(await f.read(), before, "a refused checkpoint moves neither the head nor the position");
    assert.deepEqual(await archive(f), first.entries);
    refused = undefined;
    f.placementAuthority.archiveHeld = true;
    const next = await f.register(person, policyRevision, "p1", operationAt(1200, 5));
    assert.deepEqual(await archive(f), second.entries, "the two copies stay as they are and the third follows them");
    assert.deepEqual(attemptsIn((await f.read()).head), [next.attempt]);
    assert.deepEqual(cuts, [{ ...cut, audit: first.audit }, { ...cut, audit: second.audit }]);
  } finally { await f.close(); }
}

async function lostCopyAck(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const stored of [true, false]) {
    const { f } = await effectFixture(broker, account, naming("l1"), { capacity: 1 });
    try {
      const initial = await firstAudit(f, account), saved = await saveTag(f, "l1", operationAt(1000, 1));
      await moveTime(f, 200);
      // The first copy loses its acknowledgement, once after it reached the archive and once before.
      const copies = watchSends(f, "copy", async (count, send) => {
        if (count > 1) return send();
        if (stored) await send();
        throw new Error("copy acknowledgement lost");
      });
      let next: Creator;
      try { next = await f.register(person, await currentRevision(f), "l1", operationAt(1200, 2)); }
      finally { copies.restore(); }
      assert.equal(copies.count(), stored ? 1 : 2);
      assert.deepEqual(await archive(f), copied(account, initial, [saved]).entries);
      assert.deepEqual(attemptsIn((await f.read()).head), [next.attempt]);
    } finally { await f.close(); }
  }
}

async function whoMayLeave(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, naming("t1"), { capacity: 2 });
  try {
    const { original, row, audit } = await saveTag(f, "t1", operationAt(1000, 1));
    await moveTime(f, 200);
    const history = await historyOf(f), snapshot = history.snapshot, terminal = row.terminal;
    assert(snapshot && terminal?.kind === "stored");
    const listed = (changed: StoredTagTerminal) => removableRows({ ...history, snapshot: { ...snapshot, head: { ...snapshot.head,
      registrations: { ...snapshot.head.registrations, [original.key]: { ...row, terminal: changed } } } } }).map(candidate => candidate.row.attempt);
    assert.deepEqual(listed(terminal), [original.attempt]);

    const right = fact(worker), charge: SavedTagCharge = { revision: "1", start: 0, end: 2, limit: 2, spent: 0, carry: 0, units: 1 };
    const native: SavedTagNative = { profile: "old", lineage: null, placement: "native", generation: "g1", accepted: null, coverage: [], outside: null,
      priorShare: null, bound: null, replacement: null, accounting: null };
    const work: Record<string, Partial<TagSaveWork>> = { gains: { gains: [right] }, losses: { losses: [right] }, controls: { controls: [policyClose(right)] },
      native: { native: [native] }, member: { charges: { member: charge, outside: null } }, outside: { charges: { member: null, outside: charge } } };
    for (const [part, changed] of Object.entries(work)) {
      assert.deepEqual(listed({ ...terminal, work: { ...terminal.work, ...changed } }), [], `a save with ${part} stays`);
    }

    const written = JSON.parse(audit.after.record) as Record<string, unknown>, { writerOwner: _writerOwner, ...legacy } = written;
    const withRecord = (record: string) => listed({ ...terminal, audit: { ...audit, after: { ...audit.after, record } } });
    const records = { object: JSON.stringify({ ...written, object: { kind: "channel", id: "other" } }), tag: JSON.stringify({ ...written, tag: "t2" }),
      owner: JSON.stringify({ ...written, writerOwner: bob.id }), text: "not json" };
    for (const [part, record] of Object.entries(records)) assert.deepEqual(withRecord(record), [], `a record with another ${part} stays`);
    assert.deepEqual(withRecord(JSON.stringify(legacy)), [original.attempt], "an old record without a writer owner may leave");
  } finally { await f.close(); }
}

async function onlyEligible(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await atTheFloor(broker, account);
  await closeAnswers(broker, account);
  await earlierCopies(broker, account);
  await lostCopyAck(broker, account);
  await whoMayLeave(broker, account);
}

async function whileDeciding(broker: HostedAuthFixture, account: HostedAuthAccount, phase: "register" | "acquire", removal: boolean) {
  const { controls, grants, profile, rules } = mixedInventory(), trace: Trace = [], base = pathAuthority(trace, { profiles: [profile] });
  let arrive = () => {}, proceed = () => {};
  const arrived = new Promise<void>(resolve => { arrive = resolve; }), released = new Promise<void>(resolve => { proceed = resolve; });
  const wait = async (step: typeof phase) => {
    if (step !== phase) return;
    arrive();
    await released;
  };
  const gate = { ...base,
    register: async (...args: Parameters<typeof base.register>) => { await wait("register"); return base.register(...args); },
    acquire: async (...args: Parameters<typeof base.acquire>) => { await wait("acquire"); return base.acquire(...args); },
  } satisfies TagGate6Authority;
  const { f } = await effectFixture(broker, account, { privateSave: true, rules, grants, profiles: [profile], childOwner: person.id,
    guarantee: emptyGuarantee, extraEvidence: { gate6: gate } }, { capacity: 1 });
  try {
    const original = await f.register(person, "7"), decision = decide(f, original, await pin(f));
    try {
      assert(await Promise.race([arrived.then(() => true), decision.then(() => false)]), "the decision waits inside the gate");
      let next: Creator | undefined;
      if (removal) {
        await f.editHere(head => ({ ...head, now: nowOf(head) + 100 }));
        next = await (await successor(f)).submit(operationAt(1100, 2));
      }
      proceed();
      const result = await decision, acquired = trace.filter(([step]) => step === "acquire").map(([, control]) => control);
      assert.equal(result.kind, removal ? "unresolved" : "stored", JSON.stringify(result));
      assert.deepEqual(acquired, removal ? [] : controls);
      assert.deepEqual(attemptsIn((await f.read()).head), [removal ? next?.attempt : original.attempt]);
      assert.deepEqual(await archive(f), []);
    } finally {
      proceed();
      await decision.catch(() => undefined);
    }
  } finally { await f.close(); }
}

async function closedForGood(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const phase of ["register", "acquire"] as const) {
    await whileDeciding(broker, account, phase, true);
    await whileDeciding(broker, account, phase, false);
  }

  const state: NonNullable<NonNullable<Parameters<typeof pathAuthority>[1]>["state"]> = { installed: new Map(), closed: new Set() };
  const f = await fixture(broker, account, { capacity: 1, evidence: { gate6: pathAuthority([], { state }) } });
  try {
    const original = await f.register(person, revision, "team:eng", operationAt(1000, 1));
    await moveTime(f, 100);
    await f.register(person, revision, "team:eng", operationAt(1100, 2));
    const trace: Trace = [], restarted = pathAuthority(trace, { state }), intent = policyClose(fact(worker));
    const operation = { space: account.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: 0 };
    assert.equal(await restarted.register(operation, [intent]), false);
    assert.equal(await restarted.acquire(operation, intent), false);
    assert.deepEqual(trace, []);
    const other = { ...operation, attempt: operationAt(1100, 3) };
    assert.equal(await restarted.register(other, [intent]), true, "another attempt under the same key is not closed");
    assert.equal(await restarted.acquire(other, intent), true);
  } finally { await f.close(); }
}

async function goneRegistration(broker: HostedAuthFixture, account: HostedAuthAccount) {
  assert(decisionModule);
  const { recoverStagedChannelTagWrite } = decisionModule;
  let answer = () => true;
  const { asked, gate } = closingGate(() => answer()), f = await fixture(broker, account, { capacity: 1, evidence: { gate6: gate } });
  try {
    const original = await f.register(person, revision, "team:eng", operationAt(1000, 1));
    const ticket = { key: original.key, attempt: original.attempt, basis: (await f.read()).position };
    await moveTime(f, 100);
    const next = await f.register(person, revision, "team:eng", operationAt(1100, 2)), after = await f.read(), basis = await pin(f);
    assert(basis);
    assert.deepEqual(asked.splice(0), [original.attempt], "the removal asked for it");
    const recover = async (changed: Partial<typeof ticket> = {}) => {
      const result = await recoverStagedChannelTagWrite(basis, { ...ticket, ...changed });
      return { result, asked: asked.splice(0) };
    };
    assert.deepEqual(await recover(), { result: "reconciled", asked: [original.attempt] });
    f.withholdHistory();
    assert.deepEqual(await recover(), { result: "owed", asked: [] });
    f.restoreHistory();
    assert.deepEqual(await recover({ basis: after.position }), { result: "owed", asked: [] });
    assert.deepEqual(await recover({ attempt: next.attempt }), { result: "owed", asked: [] }, "a registration under another key carries this attempt");
    for (const refusal of [() => false, () => { throw new Error("close failed"); }]) {
      answer = refusal;
      assert.deepEqual(await recover(), { result: "owed", asked: [original.attempt] });
      answer = () => true;
      assert.deepEqual(await recover(), { result: "reconciled", asked: [original.attempt] });
    }
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

async function replacedAttempt(broker: HostedAuthFixture, account: HostedAuthAccount) {
  assert(decisionModule && policyModule);
  const { controls, grants, profile, rules } = mixedInventory(), asked: string[] = [];
  const state: NonNullable<NonNullable<Parameters<typeof pathAuthority>[1]>["state"]> = { installed: new Map(), closed: new Set() };
  const base = pathAuthority([], { profiles: [profile], state });
  const gate = { ...base, close: async (space: string, key: string, attempt: string) => {
    asked.push(attempt);
    return base.close(space, key, attempt);
  } } satisfies TagGate6Authority;
  const { f } = await effectFixture(broker, account, { privateSave: true, rules, grants, profiles: [profile], childOwner: person.id,
    guarantee: emptyGuarantee, extraEvidence: { gate6: gate } });
  try {
    const id = operationAt(1000, 1), before = await f.read(), nc = f.writer.nc, request = nc.request;
    let withheld = 0;
    nc.request = function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(transitionHeader)?.startsWith("registration:")) {
        withheld++;
        throw new Error("registration withheld");
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await f.call(person, "submit", "first", id, "7"), silent); }
    finally { nc.request = request; }
    assert.equal(withheld, 1);
    assert.deepEqual(await f.read(), before);
    const [ticket] = f.abandoned;
    assert(ticket);
    // STAND-IN: the witness is told that the withheld entry can no longer land.
    f.placementAuthority.witness.certifyDrained(before.position + 1, 1);
    const { store, submit } = await successor(f), second = await submit(id);
    assert.equal(second.key, ticket.key);
    assert.notEqual(second.attempt, ticket.attempt);
    const decided = await decide(f, second, await policyModule.pinChannelTagSpace(store));
    assert.equal(decided.kind, "stored", JSON.stringify(decided));
    const after = await f.read(), installed = [...state.installed], basis = await pin(f);
    assert(basis);
    assert.equal(installed.length, controls.length);
    assert(installed.every(([, operation]) => operation.attempt === second.attempt));
    assert.equal(await decisionModule.recoverStagedChannelTagWrite(basis, ticket), "reconciled");
    assert.deepEqual(asked, [ticket.attempt]);
    assert.deepEqual(await f.read(), after);
    assert.deepEqual([...state.installed], installed);
  } finally { await f.close(); }
}

async function absentRecovery(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await goneRegistration(broker, account);
  await replacedAttempt(broker, account);
}

async function floorTransitions(broker: HostedAuthFixture, account: HostedAuthAccount) {
  let refused: string | undefined;
  const { gate } = closingGate(attempt => attempt !== refused), f = await fixture(broker, account, { capacity: 2, evidence: { gate6: gate } });
  try {
    const audit = await firstAudit(f, account), cuts = watchCuts(f), { incarnation } = f.openOptions;
    await f.register(person, revision, "team:eng", operationAt(1000, 1));
    const second = await f.register(person, revision, "team:eng", operationAt(1000, 2));
    refused = second.attempt;
    await moveTime(f, 200);
    let before = await f.read(), row = before.head.registrations[second.key];
    assert(row);
    assert.equal(before.head.floor, 0);
    const third = await f.register(person, revision, "team:eng", operationAt(1200, 3));
    const removal = await checkpointAfter(f, before, { floor: 1101, audit, registrations: { [second.key]: row } });

    const bound = await openRequestLog({ ...f.openOptions, ...f.inspector }), history = await readRequestLog(bound), head = history.snapshot?.head;
    assert(head);
    assert.deepEqual(head, (await f.read()).head);
    assert.equal(head.floor, 1101);
    assert.equal(await appendRequestLog(bound, history, { ...head, fence: head.fence + 1 }, { kind: "control", epoch: bound.epoch }), "landed");

    refused = undefined;
    before = await f.read();
    row = before.head.registrations[third.key];
    assert(row);
    assert.equal(before.head.floor, 1101);
    await f.register(person, revision, "team:eng", operationAt(1200, 4));
    const sameFloor = await checkpointAfter(f, before, { floor: 1101, audit, registrations: { [third.key]: row } });

    await moveTime(f, 50);
    before = await f.read();
    const later = await readRequestLog(bound), current = later.snapshot?.head;
    assert(current);
    assert.equal(await checkpointRequestLog(bound, later, { ...current, fence: current.fence + 1 }, { kind: "control", epoch: bound.epoch }), "moved");
    await checkpointAfter(f, before, { floor: 1101, audit, registrations: before.head.registrations });
    const cut = { kind: "checkpoint", epoch: 1, at: 1200, floor: 1101, audit };
    assert.deepEqual(cuts, [cut, cut, { kind: "checkpoint", epoch: 1, at: 1250, floor: 1151 }], "a plain checkpoint carries no audit");

    for (const { text, body } of [removal, sameFloor]) assert.deepEqual(decodeCheckpoint(text, incarnation), body);
    const refuses = ({ body }: typeof removal, changed: Partial<FixtureHead>) =>
      assert.equal(decodeCheckpoint(JSON.stringify({ ...body, head: { ...body.head, ...changed } }), incarnation), undefined, JSON.stringify(changed));
    refuses(removal, { floor: 1100 });
    refuses(removal, { floor: 1102 });
    refuses(sameFloor, { floor: 1100 });
    refuses(removal, { capacity: 0 });
  } finally { await f.close(); }
}

async function stoppedWriter(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, naming("i1", "i2", "i3", "i4"), { capacity: 4 });
  try {
    const initial = await firstAudit(f, account), saves: Saved[] = [];
    for (const index of [1, 2, 3]) saves.push(await saveTag(f, `i${index}`, operationAt(1000, index)));
    await moveTime(f, 200);
    const open = await f.register(person, await currentRevision(f), "i4", operationAt(1200, 4)), before = await f.read();
    const stopped = watchSends(f, "copy", (count, send) => count === 1 ? send() : Promise.reject(new Error("the writer stopped")));
    try { assert.deepEqual(await f.call(person, "submit", "stopped", operationAt(1200, 5), await currentRevision(f)), reply("stopped", "V")); }
    finally { stopped.restore(); }
    assert.equal(stopped.count(), 3, "one copy landed and the second was sent twice");
    assert.deepEqual(await f.read(), before);
    assert.deepEqual(await archive(f), copied(account, initial, saves.slice(0, 1)).entries);

    assert.equal((await decide(f, open, await pin(f))).kind, "stored", "another save lands in between");
    const fresh = await f.read(), row = fresh.head.registrations[open.key], copies = watchSends(f, "copy");
    assert(row?.terminal?.kind === "stored");
    let next: Creator;
    try { next = await f.register(person, await currentRevision(f), "i1", operationAt(1200, 6)); }
    finally { copies.restore(); }
    const { audit, entries } = copied(account, initial, saves);
    assert.equal(copies.count(), 2, "the copy that is there is not sent again");
    assert.deepEqual(await archive(f), entries);
    await checkpointAfter(f, fresh, { floor: 1101, audit, registrations: { [open.key]: row } });
    assert.deepEqual(attemptsIn((await f.read()).head), [open.attempt, next.attempt]);
  } finally { await f.close(); }
}

async function lostRemovalAck(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, naming("r1", "r2"), { capacity: 2 });
  try {
    const initial = await firstAudit(f, account), saves = [await saveTag(f, "r1", operationAt(1000, 1)), await saveTag(f, "r2", operationAt(1000, 2))];
    await moveTime(f, 200);
    const before = await f.read(), { audit, entries } = copied(account, initial, saves);
    const sends = watchSends(f, "checkpoint", async (_count, send) => {
      await send();
      throw new Error("checkpoint acknowledgement lost");
    });
    let next: Creator;
    try { next = await f.register(person, await currentRevision(f), "r1", operationAt(1200, 3)); }
    finally { sends.restore(); }
    assert.equal(sends.count(), 1, "a removal is never sent twice");
    await checkpointAfter(f, before, { floor: 1101, audit, registrations: {} });
    const { head, position } = await f.read();
    assert.equal(position, before.position + 2);
    assert.deepEqual(attemptsIn(head), [next.attempt]);
    assert.deepEqual(await archive(f), entries);
  } finally { await f.close(); }
}

async function overtakenRemoval(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, naming("o1", "o2"), { capacity: 2 });
  try {
    const initial = await firstAudit(f, account), saves = [await saveTag(f, "o1", operationAt(1000, 1)), await saveTag(f, "o2", operationAt(1000, 2))];
    await moveTime(f, 200);
    const before = await f.read(), { audit, entries } = copied(account, initial, saves), { store } = await successor(f);
    let competing: RegistrationSnapshot | undefined, between: Read | undefined, refusal = "";
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "checkpoint") competing ??= await store.read(); };
    const copies = watchSends(f, "copy"), sends = watchSends(f, "checkpoint", async (count, send) => {
      if (count > 1) return send();
      assert(competing);
      assert.equal(await store.append(competing, { ...competing.head, fence: competing.head.fence + 1 }), "landed");
      const answer = await send();
      refusal = answer.string();
      between = await f.read();
      return answer;
    });
    let next: Creator;
    try { next = await f.register(person, await currentRevision(f), "o1", operationAt(1200, 3)); }
    finally {
      sends.restore();
      copies.restore();
      f.placementAuthority.beforeAccept = undefined;
    }
    assert.match(refusal, /wrong last sequence/i, "the first removal lost its position and did not land");
    assert(between);
    assert.deepEqual(between, { position: before.position + 1, head: { ...before.head, fence: before.head.fence + 1 } },
      "after that loss, with both copies in the archive, the head still holds the results");
    assert.equal(sends.count(), 2);
    assert.equal(copies.count(), 2, "the second try takes both copies over");
    await checkpointAfter(f, between, { floor: 1101, audit, registrations: {} });
    assert.deepEqual(attemptsIn((await f.read()).head), [next.attempt]);
    assert.deepEqual(await archive(f), entries);
  } finally { await f.close(); }
}

async function policyCutBetweenCopiesAndRemoval(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, naming("k1", "k2", "k3"), { capacity: 2 });
  try {
    const world = await openPolicyTestWorld(f, account);
    const initial = await firstAudit(f, account), saves = [await saveTag(f, "k1", operationAt(1000, 1)), await saveTag(f, "k2", operationAt(1000, 2))];
    await moveTime(f, 200);
    const cut = await preparePolicyCut(world, 1950), copies = watchSends(f, "copy"), sends = watchSends(f, "checkpoint"), cuts = watchCuts(f);
    let cutAnswer: Awaited<ReturnType<typeof cut>> | undefined, afterCut: Read | undefined, held = false;
    f.placementAuthority.beforeAccept = async request => {
      if (request.kind !== "checkpoint" || held) return;
      held = true;
      cutAnswer = await cut(world.observer);
      afterCut = await f.read();
    };
    let next: Creator;
    try { next = await f.register(person, await currentRevision(f), "k3", operationAt(1200, 3)); }
    finally {
      f.placementAuthority.beforeAccept = undefined;
      sends.restore(); copies.restore();
    }
    assert.equal(cutAnswer?.status, "landed", "the cut commits through writePolicyHead while removal waits for acceptance");
    assert(afterCut);
    assert.equal(cuts.length, 2, "the removal asks for a checkpoint twice");
    assert.equal(sends.count(), 1, "the witness refuses the first removal before it is sent, and the second one lands");
    assert.equal(copies.count(), 2, "the next try takes both copies over and copies neither twice");
    const final = await f.read(), policy = await world.observer.policy.readDocuments(cutAnswer?.status === "landed" ? policyHeadDocuments(cutAnswer.head) : []);
    assert(policy.status === "read");
    assert.equal(final.position, afterCut.position + 2, "the removal checkpoint and registration follow the cut without a gap in log positions");
    assert.equal(final.head.floor, 1101);
    assert.deepEqual(final.head.audit, copied(account, initial, saves).audit);
    assert.deepEqual(attemptsIn(final.head), [next.attempt]);
    assert.deepEqual({ ...final.head, floor: afterCut.head.floor, audit: afterCut.head.audit, registrations: afterCut.head.registrations }, afterCut.head,
      "everything but floor, audit and registrations stays as the cut left it");
    assert.deepEqual(await archive(f), copied(account, initial, saves).entries);
    assert(Object.keys(policy.documents).length >= 1, "the cut's documents still read after removal");

    await moveTime(f, 200);
    const third = await saveTag(f, "k3", operationAt(1400, 4));
    await moveTime(f, 200);
    const fourth = await f.register(person, await currentRevision(f), "k1", operationAt(1600, 5));
    assert.deepEqual(attemptsIn((await f.read()).head), [fourth.attempt], "one later removal takes the later save and the older open registration");
    const first = saves[0], second = saves[1]; assert(first && second);
    const records = await archive(f), subjects = records.map(record => Number(record.subject.split(".").at(-1)));
    assert.equal(third.audit.seq, second.audit.seq + 2, "the cut takes the audit number between the second and third saves");
    assert.deepEqual(subjects, [first.audit.seq, second.audit.seq, third.audit.seq], "archive audit numbers keep the policy cut's gap");
    const state = (await f.manager.streams.info(f.auditStream)).state;
    assert.deepEqual([state.first_seq, state.last_seq, state.messages], [1, 3, 3], "archive positions have no gap");
  } finally { await f.close(); }
}

type ArchiveInfo = { created: string; config: { metadata: Record<string, string> }; state: { messages: number; last_seq: number } };

/** STAND-IN: the broker lets nobody change or remove a copy, so the writer's connection answers as if somebody had. */
function answerArchive(f: Fixture, changed: { info?: (info: ArchiveInfo) => ArchiveInfo; record?: (position: number, text: string) => string }) {
  const nc = f.writer.nc, request = nc.request;
  nc.request = async function(subject, data, options) {
    const answer = await request.call(this, subject, data, options);
    if (changed.info && subject === `$JS.API.STREAM.INFO.${f.auditStream}`) return changedReply(answer, changed.info(answer.json<ArchiveInfo>()));
    if (!changed.record || subject !== `$JS.API.STREAM.MSG.GET.${f.auditStream}`) return answer;
    const body = answer.json<{ message: { seq: number; data: string } }>(), { message } = body;
    const text = changed.record(message.seq, Buffer.from(message.data, "base64").toString());
    return changedReply(answer, { ...body, message: { ...message, data: Buffer.from(text).toString("base64") } });
  };
  return () => { nc.request = request; };
}

async function changedArchive(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { asked, gate } = closingGate();
  const tags = ["q1", "q2", "q3", "q4", "q5", "q6"], { f } = await effectFixture(broker, account,
    { ...naming(...tags), extraEvidence: { gate6: gate } }, { capacity: 3 });
  try {
    const initial = await firstAudit(f, account), saves: Saved[] = [];
    for (const [index, tag] of tags.entries()) {
      saves.push(await saveTag(f, tag, operationAt(nowOf((await f.read()).head), index)));
      if (index % 3 === 2) await moveTime(f, 200);
    }
    asked.length = 0;
    const later = (text: string) => {
      const record = JSON.parse(text) as TagAuditRecord;
      return JSON.stringify({ ...record, audit: { ...record.audit, at: record.audit.at + 1 } });
    };
    const states: Record<string, Parameters<typeof answerArchive>[1]> = {
      "an older archive": { info: info => ({ ...info, state: { ...info.state, messages: 2, last_seq: 2 } }) },
      "another last record": { record: (position, text) => position === 3 ? later(text) : text },
      "another record before the last one": { record: (position, text) => position === 2 ? later(text) : text },
      "an archive made again": { info: info => ({ ...info, created: "2000-01-01T00:00:00.123456789Z" }) },
      "an archive of another incarnation": { info: info => ({ ...info, config: { ...info.config,
        metadata: { ...info.config.metadata, cotal_tag_incarnation: randomUUID() } } }) },
    };
    const before = await f.read(), held = await archive(f), policyRevision = await currentRevision(f);
    assert.equal(before.head.audit?.last, 3);
    for (const [index, [name, changed]] of Object.entries(states).entries()) {
      const restore = answerArchive(f, changed);
      try { assert.deepEqual(await f.call(person, "submit", name, operationAt(1400, 10 + index), policyRevision), reply(name, "V")); }
      finally { restore(); }
      assert.deepEqual(asked, [], name);
      assert.deepEqual(await f.read(), before, name);
      assert.deepEqual(await archive(f), held, name);
    }
    const next = await f.register(person, policyRevision, "q1", operationAt(1400, 20));
    assert.deepEqual(asked, saves.slice(3).map(({ save }) => save.attempt), "the archive as it is lets the same three leave");
    assert.deepEqual(await archive(f), copied(account, initial, saves).entries);
    assert.deepEqual(attemptsIn((await f.read()).head), [next.attempt]);
  } finally { await f.close(); }
}

async function strangeCopy(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const strange of [true, false]) {
    const { asked, gate } = closingGate(), { f } = await effectFixture(broker, account, { ...naming("s1"), extraEvidence: { gate6: gate } }, { capacity: 1 });
    try {
      const initial = await firstAudit(f, account), saved = await saveTag(f, "s1", operationAt(1000, 1));
      await moveTime(f, 200);
      if (strange) await f.js.publish(`$KV.cotal_tag_audit_${account.space}.9`, JSON.stringify({ v: 1, previous: initial.digest,
        save: { ...saved.save, attempt: randomUUID() }, audit: { ...saved.audit, seq: 9 } }));
      const before = await f.read(), held = await archive(f), answer = await f.call(person, "submit", "next", operationAt(1200, 2), await currentRevision(f));
      if (strange) {
        assert.deepEqual(answer, reply("next", "V"));
        assert.deepEqual(asked, []);
        assert.deepEqual(await f.read(), before);
        assert.equal(held.length, 1);
        assert.deepEqual(await archive(f), held);
      } else {
        assert.equal(answer.kind, "registered");
        assert.deepEqual(asked, [saved.save.attempt]);
        assert.deepEqual(await archive(f), copied(account, initial, [saved]).entries);
      }
    } finally { await f.close(); }
  }
}

async function archiveNoLongerHeld(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, naming("h1", "h2"), { capacity: 2 });
  try {
    const initial = await firstAudit(f, account), saves = [await saveTag(f, "h1", operationAt(1000, 1)), await saveTag(f, "h2", operationAt(1000, 2))];
    await moveTime(f, 200);
    const before = await f.read(), { audit, entries } = copied(account, initial, saves), policyRevision = await currentRevision(f);
    let atAcceptance: Awaited<ReturnType<typeof archive>> | undefined;
    // STAND-IN: the authority loses its hold on the archive after both copies were read back.
    f.placementAuthority.beforeAccept = async cut => {
      if (!cut.audit) return;
      atAcceptance = await archive(f);
      f.placementAuthority.archiveHeld = false;
    };
    const sends = watchSends(f, "checkpoint"), copies = watchSends(f, "copy");
    try {
      assert.deepEqual(await f.call(person, "submit", "lost", operationAt(1200, 3), policyRevision), reply("lost", "V"));
      assert.deepEqual(atAcceptance, entries);
      assert.equal(sends.count(), 0);
      assert.deepEqual(await f.read(), before);
      f.placementAuthority.beforeAccept = undefined;
      f.placementAuthority.archiveHeld = true;
      const next = await f.register(person, policyRevision, "h1", operationAt(1200, 4));
      assert.deepEqual([sends.count(), copies.count()], [1, 2]);
      await checkpointAfter(f, before, { floor: 1101, audit, registrations: {} });
      assert.deepEqual(attemptsIn((await f.read()).head), [next.attempt]);
      assert.deepEqual(await archive(f), entries);
    } finally {
      copies.restore();
      sends.restore();
    }
  } finally { await f.close(); }
}

async function openMarker(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, naming("m1", "m2"), { capacity: 2 });
  try {
    const initial = await firstAudit(f, account), saved = await saveTag(f, "m1", operationAt(1000, 1));
    await moveTime(f, 200);
    const original = await f.register(person, await currentRevision(f), "m2", operationAt(1200, 2)), basis = await pin(f), nc = f.writer.nc, request = nc.request;
    nc.request = function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(transitionHeader)?.startsWith("save:")) throw new Error("save withheld");
      return request.call(this, subject, data, options);
    };
    try { assert.equal((await decide(f, original, basis)).kind, "unresolved"); }
    finally { nc.request = request; }
    const before = await f.read(), row = before.head.registrations[original.key], { audit, entries } = copied(account, initial, [saved]);
    assert(row);
    // STAND-IN: the witness is told that the withheld result can no longer land. Without that nobody can read this log.
    const { witness } = f.placementAuthority;
    witness.certifyDrained(before.position + 1, 1);
    const { call, submit } = await successor(f), allocation = (await historyOf(f)).rows.get(original.attempt);
    assert.equal(allocation?.marker?.position, before.position, "the marker is the newest entry");

    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "checkpoint") witness.restore({ ...witness.snapshot(), drained: [] }); };
    try { assert.deepEqual(await call(operationAt(1200, 3)), reply("successor", "V")); }
    finally { f.placementAuthority.beforeAccept = undefined; }
    assert.deepEqual(await f.read(), before);
    assert.deepEqual(await archive(f), entries, "a refused removal leaves its copy");

    witness.certifyDrained(before.position + 1, 1);
    const next = await submit(operationAt(1200, 4));
    const { body } = await checkpointAfter(f, before, { floor: 1101, audit, registrations: { [original.key]: row } });
    assert.deepEqual(body.rows, [{ attempt: original.attempt, ...allocation }]);
    assert.deepEqual(attemptsIn((await f.read()).head), [original.attempt, next.attempt]);
    assert.deepEqual(await archive(f), entries);
  } finally { await f.close(); }
}

async function fullMessage(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { asked, gate } = closingGate(), capacity = 64, maxRetainedMessages = 128;
  const f = await fixture(broker, account, { capacity, maxRetainedMessages, maxHeadBytes: 16_384, evidence: { gate6: gate } });
  try {
    const audit = await firstAudit(f, account), attempts: string[] = [];
    let answer = await f.call(person, "submit", "n0", operationAt(1000, 0));
    while (answer.kind === "registered" && attempts.length < capacity) {
      attempts.push(answer.attempt);
      answer = await f.call(person, "submit", `n${attempts.length}`, operationAt(1000, attempts.length));
    }
    assert.deepEqual(answer, reply(`n${attempts.length}`, "V"));
    assert.deepEqual(asked, [], "nothing may leave yet");
    const { messages } = (await f.manager.streams.info(f.stream)).state;
    assert(attempts.length > 1 && attempts.length < capacity, "the capacity has room");
    assert(messages + 1 + 4 * (attempts.length + 1) + 3 <= maxRetainedMessages, "the log has room");
    await moveTime(f, 100);
    const before = await f.read(), cuts = watchCuts(f);
    assert.equal(removableRows(await historyOf(f)).length, attempts.length, "all of them could leave");
    assert.deepEqual(await f.call(person, "submit", "too-large", operationAt(1100, 98), "9".repeat(16_384)), reply("too-large", "V"));
    assert.deepEqual([asked, cuts, await archive(f)], [[], [], []], "even the largest removal does not help this one");
    assert.deepEqual(await f.read(), before);
    const next = await f.register(person, revision, "team:eng", operationAt(1100, 99));
    assert.deepEqual(asked, attempts);
    await checkpointAfter(f, before, { floor: 1001, audit, registrations: {} });
    assert.deepEqual(attemptsIn((await f.read()).head), [next.attempt]);
  } finally { await f.close(); }
}

async function tenthRecord(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tags = Array.from({ length: 11 }, (_, index) => `t${index + 1}`), { f } = await effectFixture(broker, account, naming(...tags), { capacity: 3 });
  try {
    // Three digits from the start, so that only the archive's position gets longer.
    await f.editPolicy({ revision: "100" });
    const initial = await firstAudit(f, account), saves: Saved[] = [], { incarnation } = f.openOptions;
    for (const [index, tag] of tags.slice(0, 10).entries()) {
      saves.push(await saveTag(f, tag, operationAt(nowOf((await f.read()).head), index)));
      if (index % 3 === 2) await moveTime(f, 200);
    }
    await moveTime(f, 200);
    for (const index of [20, 21]) await f.register(person, await currentRevision(f), "t1", operationAt(1800, index));
    const before = await f.read(), [tenth, ...open] = Object.entries(before.head.registrations), ten = copied(account, initial, saves);
    assert.equal(before.head.audit?.last, 9);
    assert.equal(tenth?.[1].attempt, saves.at(-1)?.save.attempt);
    saves.push(await saveTag(f, "t11", operationAt(1800, 22)));
    assert.equal(ten.audit.last, 10);
    await checkpointAfter(f, before, { floor: 1701, audit: ten.audit, registrations: Object.fromEntries(open) });
    assert.equal((await currentRevision(f)).length, 3);

    const { snapshot } = await historyOf(f);
    assert.deepEqual(snapshot?.head.audit, ten.audit);
    const records = await readAuditArchive(f.manager, account.accountPublicKey, account.space, incarnation, ten.audit, limitsFor().maxMessageSize);
    assert.deepEqual(records?.map(encodeAuditRecord), ten.entries.map(({ text }) => text));
    assert.deepEqual(await archive(f), ten.entries);

    await moveTime(f, 200);
    const last = await f.register(person, await currentRevision(f), "t1", operationAt(2000, 23));
    assert.deepEqual(attemptsIn((await f.read()).head), [last.attempt]);
    assert.deepEqual((await f.read()).head.audit, copied(account, initial, saves).audit);
    assert.deepEqual(await archive(f), copied(account, initial, saves).entries);
  } finally { await f.close(); }
}

async function lostRemovalAnswers(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await lostRemovalAck(broker, account);
  await overtakenRemoval(broker, account);
}

async function refusedArchives(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await changedArchive(broker, account);
  await strangeCopy(broker, account);
}

export function auditArchiveCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["finished registrations leave over repeated removals", () => repeatedRemoval(broker, account)],
    ["removal order does not require adjacent audit numbers", () => outOfOrder(broker, account)],
    ["promised capacity is released only by an accepted removal", () => promisedPlaces(broker, account)],
    ["only eligible registrations leave", () => onlyEligible(broker, account)],
    ["closing one attempt is final and isolated", () => closedForGood(broker, account)],
    ["recovery reconciles only a proved absent registration", () => absentRecovery(broker, account)],
    ["removal checkpoints bind the old and live floors", () => floorTransitions(broker, account)],
    ["copies of a stopped writer are taken over on the fresh head", () => stoppedWriter(broker, account)],
    ["a lost answer neither loses nor repeats a removal", () => lostRemovalAnswers(broker, account)],
    ["an archive that does not continue the head refuses every removal", () => refusedArchives(broker, account)],
    ["the archive has to hold until the removal is accepted", () => archiveNoLongerHeld(broker, account)],
    ["an open marker keeps its next position from a removal", () => openMarker(broker, account)],
    ["a head that fills one message has room again after a removal", () => fullMessage(broker, account)],
    ["the archive continues from nine records to ten", () => tenthRecord(broker, account)],
    ["a policy cut between copies and removal is retained without duplicate archive records", () => policyCutBetweenCopiesAndRemoval(broker, account)],
  ] as const;
}
