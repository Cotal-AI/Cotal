import assert from "node:assert/strict";
import { enterChannelTagWrite, type EntryAuthority } from "../src/channel-tag-entry.js";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { decide, person, pin, policyModule, reply, type Creator, type Fixture } from "./_channel-tag-decision-fixture.js";
import { assignment, bob, effectFixture, rule } from "./channel-tag-decision-effects.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";

const object = { kind: "channel", id: "build" } as const;
const noWork = { gains: [], losses: [], controls: [], native: [], charges: { member: null, outside: null } };
const operation = (n: number) => `00000000-03e8-7000-8000-00000000000${n}`;
type Actor = typeof person | typeof bob;
type Scenario = Parameters<typeof effectFixture>[2];
type Read = Awaited<ReturnType<Fixture["read"]>>;

const savedRow = (tag: string, who: Actor, at = 1000) => ({ object, owner: who.id, tag,
  record: JSON.stringify({ v: 1, object, tag, writerOwner: who.id, addedBy: who, addedAt: at }) });

function storedTerminal(before: Read, revision: string, tag: string, who: Actor, seq: number, work: typeof noWork = noWork) {
  const saved = savedRow(tag, who, before.head.now!);
  return { saved, terminal: { kind: "stored", phase: "projected", revision, savedRevision: String(BigInt(revision) + 1n), at: before.head.now,
    predecessor: before.position + 1, ceiling: "cap-2", assignment: saved,
    audit: { v: 1, seq, op: "write", writer: who, at: before.head.now, before: null, after: saved }, work } };
}

function afterStored(before: Read, key: string, terminal: ReturnType<typeof storedTerminal>["terminal"]) {
  const policy = before.head.policy as { assignments: unknown[] };
  return { head: { ...before.head, auditSeq: terminal.audit.seq,
    policy: { ...policy, revision: terminal.savedRevision, assignments: [...policy.assignments, terminal.assignment] },
    registrations: { ...before.head.registrations, [key]: { ...before.head.registrations[key], terminal } } } };
}

const appReply = (id: string, mutation: "stored" | "unchanged") => ({ kind: "reply", reply: { v: 1, id, ok: true,
  data: { mutation, enforcement: "not-required", replacement: "not-required" } } });

async function kinds(f: Fixture, from: number) {
  return (await retained(f, from)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
}

async function saveCounter(f: Fixture) {
  const connections = [f.writer.nc, f.inspector.nc], originals = connections.map(nc => nc.request);
  const counter = { sends: 0, restore: () => connections.forEach((nc, index) => { nc.request = originals[index]!; }) };
  connections.forEach((nc, index) => {
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) counter.sends++;
      return originals[index]!.call(this, subject, data, options);
    };
  });
  return counter;
}

async function crossOwnerSave(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const foreign = assignment(object, "team:eng", bob, bob.id);
  const { f } = await effectFixture(broker, account, { ...neutralSave, assignments: [foreign] });
  try {
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const { saved, terminal } = storedTerminal(before, "7", "team:eng", person, 1);
    assert.deepEqual(await decide(f, original, basis), { kind: "stored", terminal, application: appReply(original.transportId, "stored") });
    assert.deepEqual(await f.read(), { position: before.position + 2, ...afterStored(before, original.key, terminal) });
    const rows = ((await f.read()).head.policy as { assignments: unknown[] }).assignments;
    assert.deepEqual(rows, [foreign, saved], "the same spelling under another owner is a second assignment and the first row keeps its bytes");
    assert.equal((await retained(f, 1)).length, before.position + 2);
  } finally { await f.close(); }
}

async function ownerQuota(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const rows = Array.from({ length: 64 }, (_, index) => assignment(object, `quota-${index}`, index % 2 ? child : bob, bob.id));
  const { f } = await effectFixture(broker, account, { ...neutralSave, assignments: rows });
  try {
    await f.editFixtureHead(head => ({ ...head, members: { ...head.members, [JSON.stringify(bob.id)]: "interval-1" } }));
    const full = await f.register(bob, "7", "team:eng", operation(2));
    const first = await f.read();
    const stop = { kind: "stop", reason: "Q", phase: "projected", revision: "7", ceiling: "cap-2", at: first.head.now, predecessor: first.position + 1 };
    assert.deepEqual(await decide(f, full, await pin(f)), { kind: "stopped", reason: "Q", terminal: stop, application: reply(full.transportId, "Q") });
    const refused = await f.read();
    assert.deepEqual(refused, { position: first.position + 2, head: { ...first.head, registrations: {
      ...first.head.registrations, [full.key]: { ...first.head.registrations[full.key], terminal: stop } } } });
    const other = await f.register(person, "7", "team:eng", operation(3));
    const before = await f.read();
    const { terminal } = storedTerminal(before, "7", "team:eng", person, 1);
    assert.deepEqual(await decide(f, other, await pin(f)), { kind: "stored", terminal, application: appReply(other.transportId, "stored") });
    const after = await f.read();
    assert.deepEqual(after, { position: before.position + 2, ...afterStored(before, other.key, terminal) });
    assert.equal((after.head.policy as { assignments: unknown[] }).assignments.length, 65, "another owner is still admitted while one owner is at the quota");
    assert.equal((await retained(f, 1)).length, after.position);
  } finally { await f.close(); }
}

const child = { kind: "agent", id: `ag_${"b".repeat(26)}` } as const;

type SaveWire = { id: string | undefined; expectedSeq: string | undefined; expectedLastId: string | undefined; seq: number | undefined; code: number | undefined };

async function saveWire(f: Fixture, whileFirstIsPending: () => Promise<void>) {
  const connections = [f.writer.nc, f.inspector.nc], originals = connections.map(nc => nc.request);
  const seen: SaveWire[] = [];
  let started = false;
  connections.forEach((nc, index) => {
    nc.request = async function(subject, data, options) {
      const headers = options?.headers;
      if (subject !== f.subject || !headers?.get(eventHeader)?.startsWith("save:")) return originals[index]!.call(this, subject, data, options);
      if (!started) { started = true; await whileFirstIsPending(); }
      const reply = await originals[index]!.call(this, subject, data, options);
      const body = reply.json<{ seq?: number; error?: { err_code?: number } }>();
      seen.push({ id: headers.get("Nats-Msg-Id"), expectedSeq: headers.get("Nats-Expected-Last-Subject-Sequence"),
        expectedLastId: headers.get("Nats-Expected-Last-Msg-Id"), seq: body.seq, code: body.error?.err_code });
      return reply;
    };
  });
  return { seen, restore: () => connections.forEach((nc, index) => { nc.request = originals[index]!; }) };
}

async function saveVsSave(broker: HostedAuthFixture, account: HostedAuthAccount, loserIsSecond: boolean) {
  const rules = [rule("01", { tags: ["team:eng", "team:ops", "missing"] })];
  const { f } = await effectFixture(broker, account, { ...neutralSave, rules });
  try {
    assert(policyModule);
    const open = (owner: string) => policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector, withExclusiveSelection: run => run(() => owner) });
    const authorityOf = (owner: string, store: Awaited<ReturnType<typeof open>>): EntryAuthority => ({ ...f.authority, owner, store });
    const submit = (authority: EntryAuthority, transportId: string, id: string, tag: string, expected: string) => enterChannelTagWrite(authority, {
      requester: person, transportId, raw: Buffer.from(JSON.stringify({ form: "submit", operationId: id, channel: "build", tag, expectedRevision: expected })) });
    const secondStore = await open("fixture-second");
    const first = await f.register(person, "7", "team:eng");
    const second = await submit(authorityOf("fixture-second", secondStore), "second", operation(2), "team:ops", "7");
    assert(second.kind === "registered");
    const contenders = [{ creator: first, tag: "team:eng", basis: await pin(f) },
      { creator: second as Creator, tag: "team:ops", basis: await policyModule.pinChannelTagSpace(secondStore) }];
    const [winner, loser] = loserIsSecond ? contenders as [typeof contenders[0], typeof contenders[0]] : [contenders[1]!, contenders[0]!];
    const before = await f.read();
    let won: unknown, lost;
    // STAND-IN: the drain certificate lets the winner read past the loser's pending slot. The loser's publish is still to come,
    // so only the broker's expected last message id and sequence can exclude it.
    const wire = await saveWire(f, async () => {
      f.placementAuthority.witness.certifyDrained(before.position + 2, f.placementAuthority.read()!.epoch);
      won = await decide(f, winner.creator, winner.basis);
    });
    try { lost = await decide(f, loser.creator, loser.basis); }
    finally { wire.restore(); }
    const { saved, terminal } = storedTerminal({ ...before, position: before.position + 1 }, "7", winner.tag, person, 1);
    assert.deepEqual(won, { kind: "stored", terminal, application: appReply(winner.creator.transportId, "stored") });
    assert.deepEqual(lost, { kind: "unresolved", application: { kind: "silent" } });
    const messages = await retained(f, 1), id = (seq: number) => messages[seq - 1]!.header!.get("Nats-Msg-Id");
    const [winnerSave, loserSave] = wire.seen;
    assert.deepEqual(wire.seen.length, 2, "both Saves are published");
    assert.deepEqual(winnerSave, { id: id(before.position + 3), expectedSeq: String(before.position + 2), expectedLastId: id(before.position + 2),
      seq: before.position + 3, code: undefined }, "the winner's Save follows its own marker");
    assert.deepEqual({ ...loserSave, id: undefined }, { id: undefined, expectedSeq: String(before.position + 1), expectedLastId: id(before.position + 1),
      seq: 0, code: 10071 }, "the loser's Save still expects its own marker as predecessor and the broker refuses it as a wrong last sequence");
    assert.notEqual(loserSave!.id, winnerSave!.id);
    assert(!messages.some(message => message.header!.get("Nats-Msg-Id") === loserSave!.id), "the refused Save is not in the stream");
    const after = await f.read();
    assert.deepEqual(after, { position: before.position + 3, ...afterStored(before, winner.creator.key, terminal) });
    assert.deepEqual(((after.head.policy as { assignments: unknown[] }).assignments), [saved], "the loser left no assignment");
    assert.equal(after.head.registrations[loser.creator.key]?.terminal, undefined);
    assert.deepEqual(await kinds(f, before.position + 1), ["prepare-save", "prepare-save", "save"]);
    const ticket = f.abandoned[0]!;
    assert.equal(await pinnedChannelTagAuthority(loser.basis!)?.inspectSaveAttempt?.(ticket), "excluded");
    const third = authorityOf("fixture-third", await open("fixture-third"));
    for (const expected of ["7", "8"]) {
      const retry = await submit(third, `retry-${expected}`, operation(expected === "7" ? 3 : 4), loser.tag, expected);
      assert(retry.kind === "registered");
      const start = await f.read();
      const result = await decide(f, retry as Creator, await policyModule.pinChannelTagSpace(third.store));
      if (expected === "7") {
        const stop = { kind: "stop", reason: "S", phase: "projected", revision: "8", ceiling: "cap-2", at: start.head.now, predecessor: start.position + 1 };
        assert.deepEqual(result, { kind: "stopped", reason: "S", terminal: stop, application: reply(retry.transportId, "S") });
        assert.equal((await f.read()).position, start.position + 2);
      } else {
        const next = storedTerminal(start, "8", loser.tag, person, 2);
        assert.deepEqual(result, { kind: "stored", terminal: next.terminal, application: appReply(retry.transportId, "stored") });
        assert.deepEqual(await f.read(), { position: start.position + 2, ...afterStored(start, retry.key, next.terminal) });
        assert.deepEqual(((await f.read()).head.policy as { assignments: unknown[] }).assignments, [saved, next.saved]);
      }
    }
  } finally { await f.close(); }
}

async function neighbours(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const bare = assignment(object, "team", person, person.id), sibling = assignment(object, "team-alt:red", person, person.id);
  const { f } = await effectFixture(broker, account, { ...neutralSave, assignments: [bare, sibling] });
  try {
    const original = await f.register(person, "7");
    const before = await f.read();
    const { saved, terminal } = storedTerminal(before, "7", "team:eng", person, 1);
    assert.deepEqual(await decide(f, original, await pin(f)), { kind: "stored", terminal, application: appReply(original.transportId, "stored") });
    assert.deepEqual(await f.read(), { position: before.position + 2, ...afterStored(before, original.key, terminal) });
    assert.deepEqual(((await f.read()).head.policy as { assignments: unknown[] }).assignments, [bare, sibling, saved],
      "a bare tag and a neighbouring category keep their bytes and order");
  } finally { await f.close(); }
  const present = assignment(object, "team:eng", person, person.id);
  const { f: again } = await effectFixture(broker, account, { ...neutralSave, assignments: [bare, present, sibling] });
  try {
    const original = await again.register(person, "7");
    const before = await again.read();
    const terminal = { kind: "unchanged", phase: "projected", revision: "7", ceiling: "cap-2", at: before.head.now, predecessor: before.position + 1 };
    assert.deepEqual(await decide(again, original, await pin(again)), { kind: "unchanged", terminal, application: appReply(original.transportId, "unchanged") });
    assert.deepEqual(await again.read(), { position: before.position + 2, head: { ...before.head, registrations: {
      [original.key]: { ...before.head.registrations[original.key], terminal } } } }, "an idempotent Add stores no assignment and no audit");
    assert.deepEqual(await kinds(again, before.position + 1), ["prepare", "terminal"]);
  } finally { await again.close(); }
}

async function ownerlessRows(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { owner: _owner, ...ownerless } = assignment(object, "team:ops", person, person.id);
  const legacy = assignment(object, "team:eng", bob, bob.id, 850, true);
  const variants: [string, Scenario][] = [
    ["a row without an owner", { ...neutralSave, assignments: [ownerless as unknown as typeof legacy] }],
    ["a legacy row whose historical owner is unproved", { ...neutralSave, assignments: [legacy],
      extraEvidence: { ...neutralSave.extraEvidence, historicalOwner: () => false } }],
  ];
  for (const [name, scenario] of variants) {
    const { f } = await effectFixture(broker, account, scenario);
    try {
      const original = await f.register(person, "7");
      const before = await f.read(), basis = await pin(f);
      const counter = await saveCounter(f);
      let result;
      try { result = await decide(f, original, basis); } finally { counter.restore(); }
      const stop = { kind: "stop", reason: "K", phase: "projected", revision: "7", ceiling: "cap-2", at: before.head.now, predecessor: before.position + 1 };
      assert.deepEqual(result, { kind: "stopped", reason: "K", terminal: stop, application: reply(original.transportId, "K") }, name);
      assert.equal(counter.sends, 0, `${name}: no Save is sent`);
      assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, registrations: {
        [original.key]: { ...before.head.registrations[original.key], terminal: stop } } } }, `${name}: assignments and audit are untouched`);
      assert.deepEqual(await kinds(f, before.position + 1), ["prepare", "terminal"]);
      assert.equal((await f.pinnedStore!.read())?.revision, before.position + 2, `${name}: the head still reads`);
    } finally { await f.close(); }
  }
}

async function saveAtBound(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tag = `${"a".repeat(64)}:${"b".repeat(64)}`;
  const scenario = { ...neutralSave, rules: [{ id: "01", record: neutralSave.rules[0].record.replace("team:eng", tag) }] };
  const probes = new Map<number, Awaited<ReturnType<typeof attempt>>>();
  async function attempt(maxHeadBytes?: number) {
    const { f } = await effectFixture(broker, account, scenario, maxHeadBytes === undefined ? undefined : { maxHeadBytes });
    try {
      const original = await f.register(person, "7", tag);
      const before = await f.read(), basis = await pin(f);
      const counter = await saveCounter(f);
      let result;
      try { result = await decide(f, original, basis); } finally { counter.restore(); }
      const after = await f.read();
      const [marker, last] = await retained(f, before.position + 1);
      const sizes = [marker, last].map(message => message!.data.byteLength + Buffer.byteLength(message!.header!.toString()));
      return { kind: result.kind, reason: "reason" in result ? result.reason : undefined, sends: counter.sends, added: after.position - before.position,
        saveBytes: sizes[1]!, stored: after.head.registrations[original.key]?.terminal?.kind };
    } finally { await f.close(); }
  }
  const roomy = await attempt();
  assert.deepEqual({ kind: roomy.kind, sends: roomy.sends, added: roomy.added, stored: roomy.stored }, { kind: "stored", sends: 1, added: 2, stored: "stored" },
    "the escaped 64:64 tag is saved when the head fits");
  let low = 6002, high = roomy.saveBytes + 2048;
  const probe = async (size: number) => { const seen = probes.get(size) ?? await attempt(size); probes.set(size, seen); return seen.kind === "stored"; };
  assert.equal(await probe(low), false, "the capacity refusal of the existing cell");
  const lowest = probes.get(low);
  assert.deepEqual(lowest && { kind: lowest.kind, reason: lowest.reason, sends: lowest.sends, added: lowest.added, stored: lowest.stored },
    { kind: "stopped", reason: "K", sends: 0, added: 2, stored: "stop" }, "the lowest size still registers, selects K and sends no Save");
  assert.equal(await probe(high), true);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (await probe(middle)) high = middle; else low = middle;
  }
  const fits = probes.get(high)!, over = probes.get(high - 1)!;
  assert.deepEqual({ kind: fits.kind, sends: fits.sends, added: fits.added, saveBytes: fits.saveBytes }, { kind: "stored", sends: 1, added: 2, saveBytes: roomy.saveBytes });
  assert.deepEqual({ kind: over.kind, reason: over.reason, sends: over.sends, added: over.added, stored: over.stored }, { kind: "stopped", reason: "K", sends: 0, added: 2, stored: "stop" },
    "one byte under the bound selects K and sends no Save");
  assert(high >= roomy.saveBytes, "a Save record larger than the cap is never stored");
}

async function saveAckAtCapacity(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 10 });
  try {
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const nc = f.writer.nc, request = nc.request;
    let lost = 0;
    nc.request = async function(subject, data, options) {
      const ack = await request.call(this, subject, data, options);
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) {
        assert.equal(ack.json<{ seq: number }>().seq, before.position + 2);
        lost++;
        throw new Error("fixture withheld the actual Save acknowledgement");
      }
      return ack;
    };
    const { terminal } = storedTerminal(before, "7", "team:eng", person, 1);
    try { assert.deepEqual(await decide(f, original, basis), { kind: "stored", terminal, application: appReply(original.transportId, "stored") }); }
    finally { nc.request = request; }
    assert.equal(lost, 1);
    const after = { position: before.position + 2, ...afterStored(before, original.key, terminal) };
    assert.deepEqual(await f.read(), after, "the Save landed once although its acknowledgement was lost");
    assert.deepEqual(await kinds(f, before.position + 1), ["prepare-save", "save"]);
    const ticket = { key: original.key, attempt: original.attempt, basis: before.position };
    assert.equal(await recoverChannelTagEntries(f.authority.store, ticket), "reconciled");
    assert.deepEqual(await f.read(), after, "recovery at the retention bound appends nothing and sends no second Save");
    assert.equal(await pinnedChannelTagAuthority(basis!)?.inspectSaveAttempt?.(ticket), "stored");
    assert.equal((await f.manager.streams.info(f.stream)).state.last_seq, 4);
  } finally { await f.close(); }
}

export function joinedCoverageCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["P3 the same tag under two owners is two assignments and the first row keeps its bytes", () => crossOwnerSave(broker, account)],
    ["P3 a full owner quota refuses that owner and still admits another owner", () => ownerQuota(broker, account)],
    ["P3 a Save that lost the ordered log to another Save leaves no mutation and is stale (first held)", () => saveVsSave(broker, account, false)],
    ["P3 a Save that lost the ordered log to another Save leaves no mutation and is stale (second held)", () => saveVsSave(broker, account, true)],
    ["P3 a Save keeps a bare tag and a neighbouring category, and an idempotent Add stores nothing", () => neighbours(broker, account)],
    ["P3 an ownerless or historically unproved row sends no Save", () => ownerlessRows(broker, account)],
    ["P3 a Save at the head bound is stored and one byte under it selects K", () => saveAtBound(broker, account)],
    ["P3 a Save whose acknowledgement is lost at full retention is stored and recovery appends nothing", () => saveAckAtCapacity(broker, account)],
  ] as const;
}
