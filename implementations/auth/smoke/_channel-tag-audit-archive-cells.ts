import assert from "node:assert/strict";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { enterChannelTagWrite } from "../src/channel-tag-entry.js";
import { recoverStagedChannelTagWrite } from "../src/channel-tag-decision.js";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import type { TagGate6Authority } from "../src/channel-tag-staging.js";
import { assignment, bob, effectFixture, fact, grant, worker } from "./channel-tag-decision-effects.js";
import { decide, person, pin, policyModule, revision, type Fixture } from "./_channel-tag-decision-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { emptyGuarantee, mixedInventory, pathAuthority } from "./channel-tag-decision-staging.js";
import { rule } from "./channel-tag-decision-effects.js";
import { decodeCheckpoint, encodeCheckpoint, logDigest, type RequestCheckpoint } from "../src/channel-tag-log-records.js";
import type { RequestLogCut } from "../src/channel-tag-log-proof.js";
import type { TagAuditRecord } from "../src/channel-tag-audit-archive.js";
import { checkpointRequestLog, openRequestLog, readRequestLog } from "../src/channel-tag-log-broker.js";
import { removableRows } from "../src/channel-tag-log-write.js";

const operationAt = (at: number, index: number) => {
  const stamp = at.toString(16).padStart(12, "0");
  return `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8000-${index.toString(16).padStart(12, "0")}`;
};

const auditMessages = async (f: Fixture) => (await f.manager.streams.info(f.auditStream)).state.messages;

async function archiveRecords(f: Fixture) {
  const info = await f.manager.streams.info(f.auditStream), records: TagAuditRecord[] = [];
  for (let position = 1; position <= info.state.last_seq; position++) {
    const message = await f.manager.streams.getMessage(f.auditStream, { seq: position });
    assert(message);
    records.push(message.json<TagAuditRecord>());
  }
  return records;
}

function captureCuts(f: Fixture) {
  const cuts: Array<{ cut: RequestLogCut; answer: unknown }> = [], accept = f.placementAuthority.accept.bind(f.placementAuthority);
  f.placementAuthority.accept = async (cut, append) => {
    const answer = await accept(cut, append);
    cuts.push({ cut, answer });
    return answer;
  };
  return cuts;
}

async function submit(f: Fixture, id: string, expectedRevision = revision, tag = "team:eng") {
  return enterChannelTagWrite(f.authority, { requester: person, transportId: id,
    raw: Buffer.from(JSON.stringify({ form: "submit", operationId: id, channel: "build", tag, expectedRevision })) });
}

async function expire(f: Fixture, now: number) {
  await f.editFixtureHead(head => ({ ...head, now }));
}

async function archiveAndHeadAttempts(f: Fixture) {
  const info = await f.manager.streams.info(f.auditStream), attempts: string[] = [];
  for (let seq = 1; seq <= info.state.last_seq; seq++) {
    const message = await f.manager.streams.getMessage(f.auditStream, { seq });
    assert(message);
    attempts.push(message.json<{ save: { attempt: string } }>().save.attempt);
  }
  attempts.push(...Object.values((await f.read()).head.registrations).map(row => row.attempt));
  return attempts;
}

async function repeatedRemoval(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tags = Array.from({ length: 10 }, (_, index) => `e${index + 1}`), scenario = { ...neutralSave,
    rules: [rule("01", { tags: [...tags, "missing"] })] };
  const { f } = await effectFixture(broker, account, scenario, { capacity: 3, maxRetainedMessages: 18 });
  try {
    const attempts: string[] = [], saved = new Map<string, { audit: unknown; position: number; id: string; digest: string }>();
    const cuts = captureCuts(f), checkpoints: Array<{ before: Awaited<ReturnType<Fixture["read"]>>; body: RequestCheckpoint }> = [];
    let removals = 0, priorLast = 0;
    for (let index = 1; index <= 10; index++) {
      const before = await f.read(), now = before.head.now;
      assert(now !== null);
      const id = operationAt(now, index);
      const policyRevision = (before.head.policy as { revision: string }).revision;
      const original = await submit(f, id, policyRevision, `e${index}`);
      assert.equal(original.kind, "registered");
      attempts.push(original.attempt);
      assert.equal((await decide(f, original, await pin(f))).kind, "stored");
      const afterSave = await f.read(), terminal = afterSave.head.registrations[original.key]?.terminal;
      assert(terminal?.kind === "stored");
      const savePosition = terminal.predecessor + 1, saveMessage = await f.manager.streams.getMessage(f.stream, { seq: savePosition });
      assert(saveMessage?.header);
      const saveId = saveMessage.header.get("Nats-Msg-Id")?.split(":").at(-1);
      assert(saveId);
      saved.set(original.attempt, { audit: terminal.audit, position: savePosition,
        id: saveId, digest: logDigest(saveMessage.data) });
      if (index % 3 === 0 && index < 10) await expire(f, now + 200);
      if ([4, 7, 10].includes(index)) {
        const checkpoint = await f.manager.streams.getMessage(f.stream, { seq: before.position + 1 });
        assert(checkpoint);
        checkpoints.push({ before, body: checkpoint.json<RequestCheckpoint>() });
      }
      const audit = (await f.read()).head.audit;
      assert(audit);
      const last = audit.last;
      if (last > priorLast) removals++;
      priorLast = last;
    }
    const found = await archiveAndHeadAttempts(f);
    assert.deepEqual([...found].sort(), [...attempts].sort(), "every finished registration is archived or remains in the head exactly once");
    assert.equal(new Set(found).size, found.length);
    assert(removals >= 3, "at least three accepted removals advanced the archive");
    const records = await archiveRecords(f);
    assert.deepEqual(records.map(record => record.audit.seq), Array.from({ length: 9 }, (_, index) => index + 1));
    for (const record of records) {
      const expected = saved.get(record.save.attempt);
      assert(expected);
      assert.deepEqual(record.audit, expected.audit);
      assert.deepEqual(record.save, { attempt: record.save.attempt, position: expected.position, id: expected.id, digest: expected.digest });
      assert.equal(await f.manager.streams.getMessage(f.stream, { seq: expected.position }), null);
    }
    for (const { before, body } of checkpoints) {
      assert(body.head.audit && before.head.audit && body.head.now !== null);
      const last = body.head.audit.last, archived = records[last - 1];
      assert(archived);
      const digest = logDigest(JSON.stringify(archived));
      assert.deepEqual(body.before, { position: before.position, id: body.before.id, digest: body.before.digest,
        revision: body.before.revision, floor: before.head.floor });
      assert.deepEqual(body.rows, []);
      assert.deepEqual(body.head, { ...before.head, floor: body.head.now - 99, registrations: {},
        audit: { created: before.head.audit.created, last, digest } });
    }
    assert.deepEqual(cuts.filter(({ cut }) => cut.kind === "checkpoint").map(({ cut }) => cut), checkpoints.map(({ body }) => ({
      kind: "checkpoint", epoch: 1, at: body.head.now, floor: body.head.floor, audit: body.head.audit,
    })));
  } finally { await f.close(); }

  const { f: control } = await effectFixture(broker, account, scenario, { capacity: 32, maxRetainedMessages: 64 });
  try {
    for (let index = 1; index <= 10; index++) {
      const before = await control.read(), policyRevision = (before.head.policy as { revision: string }).revision;
      assert(before.head.now !== null);
      const original = await submit(control, operationAt(before.head.now, index), policyRevision, `e${index}`);
      assert.equal(original.kind, "registered");
      assert.equal((await decide(control, original, await pin(control))).kind, "stored");
      if (index % 3 === 0 && index < 10) await expire(control, before.head.now + 200);
    }
    assert.equal(await auditMessages(control), 0, "roomy capacity performs no removal");
    assert.equal((await control.read()).head.auditSeq, 10);
  } finally { await control.close(); }
}

async function outOfOrder(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const firstTag = "project:eng", neutralTags = ["o21", "o22", "o23", "missing"];
  const scenario = { ...neutralSave, workerOwner: bob.id,
    assignments: [assignment(worker, firstTag, bob, bob.id)], grants: [grant("owner", fact(person)), grant("peer-cap", fact(bob))],
    rules: [rule("01", { tags: [{ kind: "value-join", category: "project" }], author: bob, trustedOwners: [person.id, bob.id] }),
      rule("02", { tags: neutralTags })] };
  const { f } = await effectFixture(broker, account, scenario, { capacity: 3, maxRetainedMessages: 18 });
  try {
    const first = await submit(f, operationAt(1000, 20), "7", firstTag);
    assert.equal(first.kind, "registered");
    assert.equal((await decide(f, first, await pin(f))).kind, "stored");
    const firstRow = (await f.read()).head.registrations[first.key], firstTerminal = firstRow?.terminal;
    assert(firstTerminal?.kind === "stored");
    assert.deepEqual(firstTerminal.work, { gains: [fact(worker)], losses: [], controls: [], native: [], charges: { member: null, outside: null } });
    for (let index = 21; index <= 22; index++) {
      const current = await f.read(), policyRevision = (current.head.policy as { revision: string }).revision;
      const original = await submit(f, operationAt(1000, index), policyRevision, `o${index}`);
      assert.equal(original.kind, "registered");
      assert.equal((await decide(f, original, await pin(f))).kind, "stored");
    }
    await expire(f, 1200);
    const next = await submit(f, operationAt(1200, 23));
    assert.equal(next.kind, "registered");
    const head = (await f.read()).head;
    assert.deepEqual(head.registrations[first.key], firstRow, "the real-work registration stays unchanged");
    assert.equal(head.audit?.last, 2, "later audit numbers are copied into adjacent archive positions");
  } finally { await f.close(); }
}

function finalGate(closedTrace?: string[]) {
  const closed = new Set<string>();
  return { ...pathAuthority([]), close: async (_space: string, _key: string, attempt: string) => {
    closedTrace?.push(attempt);
    closed.add(attempt);
    return true;
  }, register: async (operation: Parameters<TagGate6Authority["register"]>[0]) => !closed.has(operation.attempt) } satisfies TagGate6Authority;
}

async function promisedCapacity(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const limits of [{ maxRetainedMessages: 14 }, { maxRetainedMessages: 64, maxHeadBytes: 16_384,
    maxRetainedBytes: 14 * (16_384 + Buffer.byteLength(`$KV.cotal_tag_operations_${account.space}.entry.v1`) + 34) }]) {
    const closed: string[] = [], gate = finalGate(closed);
    const { f } = await effectFixture(broker, account, { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 8, ...limits });
    try {
      const first = await submit(f, operationAt(1000, 30)), second = await submit(f, operationAt(1000, 31));
      assert.equal(first.kind, "registered");
      assert.equal(second.kind, "registered");
      await expire(f, 1100);
      const landed = await submit(f, operationAt(1100, 32));
      assert.equal(landed.kind, "registered", "open registrations below the floor leave and the request lands on its next try");
      assert.deepEqual(new Set(closed), new Set([first.attempt, second.attempt]));
    } finally { await f.close(); }
  }
  const closed: string[] = [], gate = finalGate(closed), { f } = await effectFixture(broker, account,
    { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 1, maxRetainedMessages: 14 });
  try {
    const atFloor = await submit(f, operationAt(1000, 34));
    assert.equal(atFloor.kind, "registered");
    await expire(f, 1099);
    const before = await f.read(), refused = await submit(f, operationAt(1099, 35));
    assert.notEqual(refused.kind, "registered");
    assert.equal((await f.read()).position, before.position);
    assert.deepEqual(closed, [], "a registration exactly at the floor is not closed or copied");
  } finally { await f.close(); }

  const tooLargeClosed: string[] = [], tooLargeGate = finalGate(tooLargeClosed), { f: tooLarge } = await effectFixture(broker, account,
    { ...neutralSave, extraEvidence: { gate6: tooLargeGate } }, { capacity: 8, maxHeadBytes: 5313, maxRetainedMessages: 64 });
  try {
    const first = await submit(tooLarge, operationAt(1000, 36)), second = await submit(tooLarge, operationAt(1000, 37));
    assert.equal(first.kind, "registered"); assert.equal(second.kind, "registered");
    await expire(tooLarge, 1100);
    const before = await tooLarge.read(), answer = await tooLarge.call(person, "submit", "too-large", operationAt(1100, 38), "9".repeat(5000));
    assert.notEqual(answer.kind, "registered");
    assert.deepEqual(await tooLarge.read(), before);
    assert.deepEqual(tooLargeClosed, []);
    assert.equal(await auditMessages(tooLarge), 0);
  } finally { await tooLarge.close(); }
}

async function provisionalCopies(broker: HostedAuthFixture, account: HostedAuthAccount) {
  let first = true, refused: string | undefined;
  const closed: string[] = [], gate = { ...finalGate(closed), close: async (_space: string, _key: string, attempt: string) => {
    closed.push(attempt);
    if (first && attempt === refused) { first = false; return false; }
    return true;
  } } satisfies TagGate6Authority;
  const scenario = { ...neutralSave, rules: [rule("01", { tags: ["p1", "p2", "p3", "missing"] })], extraEvidence: { gate6: gate } };
  const { f } = await effectFixture(broker, account, scenario, { capacity: 3, maxRetainedMessages: 32 });
  try {
    const saved = [];
    for (let index = 1; index <= 3; index++) {
      const current = await f.read(), revision = (current.head.policy as { revision: string }).revision;
      const original = await submit(f, operationAt(1000, 80 + index), revision, `p${index}`);
      assert.equal(original.kind, "registered"); assert.equal((await decide(f, original, await pin(f))).kind, "stored"); saved.push(original);
    }
    const firstSaved = saved[0];
    assert(firstSaved);
    refused = firstSaved.attempt;
    await expire(f, 1200);
    const before = await f.read(), cuts = captureCuts(f);
    f.placementAuthority.archiveHeld = false;
    assert.notEqual((await submit(f, operationAt(1200, 84), "10", "team:first")).kind, "registered");
    assert.deepEqual(await f.read(), before);
    assert.equal((await f.manager.streams.info(f.stream)).state.last_seq, before.position);
    assert.deepEqual((await archiveRecords(f)).map(record => record.audit.seq), [2, 3]);
    f.placementAuthority.archiveHeld = true;
    assert.equal((await submit(f, operationAt(1200, 85), "10", "team:second")).kind, "registered");
    assert.deepEqual((await archiveRecords(f)).map(record => record.audit.seq), [2, 3, 1]);
    assert.deepEqual(cuts.filter(({ cut }) => cut.kind === "checkpoint" && cut.audit).map(({ cut }) => cut.audit?.last), [3, 3]);
  } finally { await f.close(); }
}

async function closeOutcomes(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const attempts = new Map<string, number>(), calls: string[] = [];
  const gate = { ...finalGate(), close: async (_space: string, _key: string, attempt: string) => {
    calls.push(attempt);
    const order = attempts.get(attempt);
    if (order === 1) return false;
    if (order === 2) return undefined as unknown as boolean;
    if (order === 3) throw new Error("close failed");
    return true;
  } } satisfies TagGate6Authority;
  const { f } = await effectFixture(broker, account, { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 4 });
  try {
    const opened = [];
    for (let index = 1; index <= 4; index++) {
      const row = await submit(f, operationAt(1000, 100 + index));
      assert.equal(row.kind, "registered"); attempts.set(row.attempt, index); opened.push(row);
    }
    await expire(f, 1200);
    assert.equal((await submit(f, operationAt(1200, 105))).kind, "registered");
    const head = (await f.read()).head;
    assert.deepEqual(opened.slice(0, 3).map(row => head.registrations[row.key]?.attempt), opened.slice(0, 3).map(row => row.attempt));
    const fourth = opened[3];
    assert(fourth);
    assert.equal(head.registrations[fourth.key], undefined);
    assert.deepEqual(new Set(calls), new Set(opened.map(row => row.attempt)));
  } finally { await f.close(); }
}

async function lostCopy(broker: HostedAuthFixture, account: HostedAuthAccount, lands: boolean) {
  const tag = lands ? "lost-landed" : "lost-absent", scenario = { ...neutralSave, rules: [rule("01", { tags: [tag, "missing"] })] };
  const { f } = await effectFixture(broker, account, scenario, { capacity: 1 });
  try {
    const original = await submit(f, operationAt(1000, lands ? 90 : 91), "7", tag);
    assert.equal(original.kind, "registered"); assert.equal((await decide(f, original, await pin(f))).kind, "stored");
    await expire(f, 1200);
    const request = f.writer.nc.request, prefix = `$KV.cotal_tag_audit_${account.space}.`;
    let intercepted = false;
    f.writer.nc.request = async function(subject, data, options) {
      if (!intercepted && subject.startsWith(prefix)) {
        intercepted = true;
        if (lands) await request.call(this, subject, data, options);
        throw new Error("copy acknowledgement lost");
      }
      return request.call(this, subject, data, options);
    };
    try {
      const answer = await submit(f, operationAt(1200, lands ? 92 : 93), "8", "team:next");
      assert.equal(answer.kind, "registered");
    } finally { f.writer.nc.request = request; }
    const records = await archiveRecords(f);
    assert.equal(intercepted, true);
    assert.deepEqual(records.map(record => record.save.attempt), [original.attempt]);
    assert.equal((await f.read()).head.registrations[original.key], undefined);
  } finally { await f.close(); }
}

async function eligibilityTable(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tag = "eligibility", scenario = { ...neutralSave, rules: [rule("01", { tags: [tag, "missing"] })] };
  const { f } = await effectFixture(broker, account, scenario, { capacity: 2 });
  try {
    const original = await submit(f, operationAt(1000, 94), "7", tag);
    assert.equal(original.kind, "registered"); assert.equal((await decide(f, original, await pin(f))).kind, "stored");
    await expire(f, 1200);
    const bound = await openRequestLog({ ...f.openOptions, ...f.inspector }), history = await readRequestLog(bound);
    assert(removableRows(history).some(row => row.row.attempt === original.attempt));
    const allocation = history.rows.get(original.attempt), snapshot = history.snapshot;
    assert(allocation && snapshot);
    const row = snapshot.head.registrations[allocation.key];
    assert(row?.terminal?.kind === "stored");
    const work = row.terminal.work, mutations = [
      { ...work, gains: [fact(person)] },
      { ...work, losses: [fact(person)] },
      { ...work, controls: [{ kind: "hold", profile: null, lineage: null, placement: "policy-reader", generation: "g1", rights: [] }] },
      { ...work, native: [{ bad: true }] }, { ...work, charges: { ...work.charges, member: { bad: true } } },
      { ...work, charges: { ...work.charges, outside: { bad: true } } },
    ];
    for (const changed of mutations) {
      const changedRow = { ...row, terminal: { ...row.terminal, work: changed } } as typeof row;
      const changedHistory = { ...history, snapshot: { ...snapshot, head: { ...snapshot.head,
        registrations: { ...snapshot.head.registrations, [allocation.key]: changedRow } } } };
      assert.equal(removableRows(changedHistory).some(candidate => candidate.row.attempt === original.attempt), false);
    }
  } finally { await f.close(); }
}

async function whoStays(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const gate = finalGate();
  const { f } = await effectFixture(broker, account, { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 2 });
  try {
    const equal = await submit(f, operationAt(1000, 40)), leaves = await submit(f, operationAt(1000, 41));
    assert.equal(equal.kind, "registered");
    assert.equal(leaves.kind, "registered");
    await expire(f, 1100);
    const next = await submit(f, operationAt(1100, 42));
    assert.equal(next.kind, "registered");
    const head = (await f.read()).head;
    assert(!Object.values(head.registrations).some(row => row.attempt === equal.attempt || row.attempt === leaves.attempt));
    assert.equal(await auditMessages(f), 0, "registrations without a result are removed without invented audit records");
  } finally { await f.close(); }
  await provisionalCopies(broker, account);
  await closeOutcomes(broker, account);
  await lostCopy(broker, account, true);
  await lostCopy(broker, account, false);
  await eligibilityTable(broker, account);
}

async function gateFinality(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const gate = finalGate(), { f } = await effectFixture(broker, account,
    { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 1 });
  try {
    const original = await submit(f, operationAt(1000, 50));
    assert.equal(original.kind, "registered");
    await expire(f, 1200);
    assert.equal((await submit(f, operationAt(1200, 51))).kind, "registered");
    const operation = { space: account.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: 0 };
    assert.equal(await gate.register(operation), false, "register cannot return after close");
    const other = { ...operation, attempt: operationAt(1200, 52) };
    assert.equal(await gate.register(other), true, "another attempt under the key stays independent");
  } finally { await f.close(); }
  await restartFinality(broker, account);
  await inFlightGate(broker, account, "register");
  await inFlightGate(broker, account, "acquire");
}

async function restartFinality(broker: HostedAuthFixture, account: HostedAuthAccount) {
  type State = NonNullable<Parameters<typeof pathAuthority>[1]["state"]>;
  const state: State = { installed: new Map(), closed: new Set() }, firstTrace: Parameters<typeof pathAuthority>[0] = [];
  const firstGate = pathAuthority(firstTrace, { state }), { f } = await effectFixture(broker, account,
    { ...neutralSave, extraEvidence: { gate6: firstGate } }, { capacity: 1 });
  try {
    const original = await submit(f, operationAt(1000, 55));
    assert.equal(original.kind, "registered");
    await expire(f, 1200);
    assert.equal((await submit(f, operationAt(1200, 56))).kind, "registered");
    const operation = { space: account.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: 0 };
    const secondTrace: Parameters<typeof pathAuthority>[0] = [], restarted = pathAuthority(secondTrace, { state });
    assert.equal(await restarted.register(operation, []), false);
    assert.equal(await restarted.acquire(operation, { kind: "hold", profile: null, lineage: null,
      placement: "policy-reader", generation: "g1", rights: [] }), false);
    assert.deepEqual(secondTrace, []);
  } finally { await f.close(); }
}

function deferred() {
  let release: (() => void) | undefined;
  const entered = new Promise<void>(resolve => { release = resolve; });
  let resume: (() => void) | undefined;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  return { entered, waiting, enter: () => release?.(), resume: () => resume?.() };
}

async function inFlightGate(broker: HostedAuthFixture, account: HostedAuthAccount, phase: "register" | "acquire") {
  assert(policyModule);
  const inventory = mixedInventory(), trace: Parameters<typeof pathAuthority>[0] = [], base = pathAuthority(trace, { profiles: [inventory.profile] });
  const pause = deferred(), gate = { ...base,
    register: async (...args: Parameters<typeof base.register>) => {
      if (phase === "register") { pause.enter(); await pause.waiting; }
      return base.register(...args);
    },
    acquire: async (...args: Parameters<typeof base.acquire>) => {
      if (phase === "acquire") { pause.enter(); await pause.waiting; }
      return base.acquire(...args);
    },
  } satisfies TagGate6Authority;
  const scenario = { privateSave: true as const, rules: inventory.rules, grants: inventory.grants, profiles: [inventory.profile],
    childOwner: person.id, guarantee: emptyGuarantee, extraEvidence: { gate6: gate } };
  const { f } = await effectFixture(broker, account, scenario, { capacity: 1 });
  try {
    const original = await f.register(person, "7"), basis = await pin(f), decision = decide(f, original, basis);
    await pause.entered;
    const before = await f.read();
    await f.editHere(head => {
      assert(head.now !== null);
      return { ...head, now: head.now + 100 };
    });
    const owner = "fixture-successor", store = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector,
      withExclusiveSelection: run => run(() => owner) });
    const authority = { ...f.authority, owner, store };
    const moved = await enterChannelTagWrite(authority, { requester: person, transportId: `${phase}-successor`,
      raw: Buffer.from(JSON.stringify({ form: "submit", operationId: operationAt(1100, phase === "register" ? 110 : 111),
        channel: "build", tag: "team:eng", expectedRevision: "7" })) });
    assert.equal(moved.kind, "registered");
    pause.resume();
    const result = await decision;
    assert.notEqual(result.kind, "stored");
    const after = await f.read();
    assert.equal(after.head.registrations[original.key], undefined);
    assert.equal(trace.some(([step, _control, operation]) => step === "acquire" && operation?.attempt === original.attempt), false);
    assert((await archiveRecords(f)).some(record => record.save.attempt === original.attempt) || before.head.registrations[original.key]?.terminal === undefined);

    const controlTrace: Parameters<typeof pathAuthority>[0] = [], controlBase = pathAuthority(controlTrace, { profiles: [inventory.profile] });
    const controlPause = deferred(), controlGate = { ...controlBase,
      register: async (...args: Parameters<typeof controlBase.register>) => {
        if (phase === "register") { controlPause.enter(); await controlPause.waiting; }
        return controlBase.register(...args);
      },
      acquire: async (...args: Parameters<typeof controlBase.acquire>) => {
        if (phase === "acquire") { controlPause.enter(); await controlPause.waiting; }
        return controlBase.acquire(...args);
      },
    } satisfies TagGate6Authority;
    const { f: control } = await effectFixture(broker, account, { ...scenario, extraEvidence: { gate6: controlGate } }, { capacity: 1 });
    try {
      const row = await control.register(person, "7"), controlDecision = decide(control, row, await pin(control));
      await controlPause.entered; controlPause.resume();
      assert.equal((await controlDecision).kind, "stored");
    } finally { controlPause.resume(); await control.close(); }
  } finally { pause.resume(); await f.close(); }
}

async function absentRecovery(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const closed: string[] = [], gate = finalGate(closed), { f } = await effectFixture(broker, account,
    { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 1 });
  try {
    const original = await submit(f, operationAt(1000, 60));
    assert.equal(original.kind, "registered");
    const ticket = { key: original.key, attempt: original.attempt, basis: (await f.read()).position };
    await expire(f, 1200);
    assert.equal((await submit(f, operationAt(1200, 61))).kind, "registered");
    const current = await pin(f);
    assert(current);
    assert.equal(await recoverStagedChannelTagWrite(current, ticket), "reconciled");
    const binding = pinnedChannelTagAuthority(current);
    assert(binding);
    assert.equal(await recoverStagedChannelTagWrite(current, { key: original.key, attempt: operationAt(1200, 62), basis: (await f.read()).position }), "owed");
    assert.deepEqual(closed, [original.attempt]);
  } finally { await f.close(); }

  const { f: withheld } = await effectFixture(broker, account, neutralSave, { capacity: 8 });
  try {
    assert(policyModule);
    const request = withheld.writer.nc.request;
    let dropped = false;
    withheld.writer.nc.request = function(subject, data, options) {
      if (!dropped && subject === withheld.subject && options?.headers?.get("Cotal-Tag-Transition")?.startsWith("registration:")) {
        dropped = true;
        throw new Error("registration withheld");
      }
      return request.call(this, subject, data, options);
    };
    const before = await withheld.read(), first = await withheld.call(person, "submit", "withheld", operationAt(1000, 67));
    withheld.writer.nc.request = request;
    assert.equal(dropped, true); assert.deepEqual(first, { kind: "silent" });
    assert.equal((await withheld.read()).position, before.position);
    assert.equal(withheld.abandoned.length, 1);
    const ticket = withheld.abandoned[0]; assert(ticket);
    const time = withheld.placementAuthority.read(); assert(time);
    withheld.placementAuthority.witness.certifyDrained(before.position + 1, time.epoch);
    const owner = "fixture-successor", secondStore = await policyModule.openChannelTagPolicyStore({ ...withheld.openOptions, ...withheld.inspector,
      withExclusiveSelection: run => run(() => owner) });
    const other = { ...withheld, authority: { ...withheld.authority, owner, store: secondStore } };
    const second = await submit(other, operationAt(1000, 67));
    assert.equal(second.kind, "registered");
    const secondBasis = await policyModule.pinChannelTagSpace(secondStore), decided = await decide(other, second, secondBasis);
    assert.equal(decided.kind, "stored");
    const secondBefore = await withheld.read(), basis = await pin(withheld); assert(basis);
    assert.equal(await recoverStagedChannelTagWrite(basis, ticket), "reconciled");
    assert.deepEqual((await withheld.read()).head.registrations[second.key], secondBefore.head.registrations[second.key]);
  } finally { await withheld.close(); }

  for (const mode of ["false", "throw"] as const) {
    let allow = false;
    const attempts: string[] = [], retryGate = { ...finalGate(), close: async (_space: string, _key: string, attempt: string) => {
      attempts.push(attempt);
      if (!allow && mode === "throw") throw new Error("close failed");
      return allow;
    } } satisfies TagGate6Authority;
    const { f: retry } = await effectFixture(broker, account, { ...neutralSave, extraEvidence: { gate6: retryGate } }, { capacity: 1 });
    try {
      const original = await submit(retry, operationAt(1000, mode === "false" ? 63 : 64));
      assert.equal(original.kind, "registered");
      const ticket = { key: original.key, attempt: original.attempt, basis: (await retry.read()).position };
      await expire(retry, 1200);
      assert.equal((await submit(retry, operationAt(1200, mode === "false" ? 65 : 66))).kind, "registered");
      const basis = await pin(retry); assert(basis);
      assert.equal(await recoverStagedChannelTagWrite(basis, ticket), "owed");
      allow = true;
      assert.equal(await recoverStagedChannelTagWrite(basis, ticket), "reconciled");
      assert.deepEqual(attempts, [original.attempt, original.attempt]);
    } finally { await retry.close(); }
  }
}

async function floorTransitions(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { capacity: 1 });
  try {
    const original = await submit(f, operationAt(1000, 70));
    assert.equal(original.kind, "registered");
    const before = await f.read();
    await expire(f, 1200);
    assert.equal((await submit(f, operationAt(1200, 71))).kind, "registered");
    const after = await f.read();
    assert(after.head.floor > before.head.floor, "a removal stores the live floor while its before point keeps the old floor");
    const checkpointMessage = await f.manager.streams.getMessage(f.stream, { seq: before.position + 1 });
    assert(checkpointMessage);
    const checkpoint = checkpointMessage.json<RequestCheckpoint>(), incarnation = f.openOptions.incarnation;
    assert(decodeCheckpoint(encodeCheckpoint(checkpoint), incarnation));
    for (const changed of [
      { ...checkpoint, head: { ...checkpoint.head, floor: checkpoint.before.floor - 1 } },
      { ...checkpoint, head: { ...checkpoint.head, floor: checkpoint.head.floor + 1 } },
      { ...checkpoint, head: { ...checkpoint.head, capacity: Object.keys(checkpoint.head.registrations).length - 1 } },
    ]) assert.equal(decodeCheckpoint(encodeCheckpoint(changed as RequestCheckpoint), incarnation), undefined);
    assert(f.pinnedStore);
    const reread = await f.pinnedStore.read();
    assert(reread);
    assert(reread.revision === after.position, "a second read accepts the two allowed floor values and continues");
    const second = await openRequestLog({ ...f.openOptions, ...f.inspector }), secondHistory = await readRequestLog(second);
    assert.equal(await checkpointRequestLog(second, secondHistory, { ...after.head, fence: after.head.fence + 1 },
      { kind: "control", epoch: second.epoch }), "landed");
    const plainBefore = await f.read();
    await expire(f, 1250);
    const plainHistory = await readRequestLog(second), plainSnapshot = plainHistory.snapshot;
    assert(plainSnapshot);
    assert.equal(await checkpointRequestLog(second, plainHistory, { ...plainSnapshot.head, fence: plainSnapshot.head.fence + 1 },
      { kind: "control", epoch: second.epoch }), "moved");
    const plain = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
    assert(plain);
    assert.deepEqual(plain.json<RequestCheckpoint>().head, plainBefore.head);
  } finally { await f.close(); }
}

export function auditArchiveCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["finished registrations leave over repeated removals", () => repeatedRemoval(broker, account)],
    ["removal order does not require adjacent audit numbers", () => outOfOrder(broker, account)],
    ["promised capacity is released only by an accepted removal", () => promisedCapacity(broker, account)],
    ["only eligible registrations leave", () => whoStays(broker, account)],
    ["closing one attempt is final and isolated", () => gateFinality(broker, account)],
    ["recovery reconciles only a proved absent registration", () => absentRecovery(broker, account)],
    ["removal checkpoints bind the old and live floors", () => floorTransitions(broker, account)],
  ] as const;
}
