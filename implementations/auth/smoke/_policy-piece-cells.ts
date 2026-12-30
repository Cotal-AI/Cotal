import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { canonicalJson } from "@cotal-ai/core";
import {
  admitMember, admitMemberDocuments, changeKey, closeKey, commitMembershipEnd, commitMembershipEndDocuments, commitStart, endKey, extendEnd,
  extendEndDocuments, installIntent, installIntentDocuments, ownerKey, policyOf, reserveChange, setStartedMark, settle, settleDocuments,
} from "../src/channel-tag-policy-head.js";
import { readRequestLog } from "../src/channel-tag-log-broker.js";
import { encodeCheckpoint, encodeLogEvent, logDigest, transitionHeader } from "../src/channel-tag-log-records.js";
import type { RegistrationHead } from "../src/channel-tag-store.js";
import {
  encodePolicyChangeDocument, encodePolicyPlanDocument, openRecord, policyDocumentLocator, policyDocumentName, readPolicyChangeDocument, readPolicyPlanDocument,
  type PolicyChangeDocument, type PolicyEntity,
} from "../src/policy-change-document.js";
import { isPolicyPiece, nextPolicyPiece, packPolicyPieces, pieceRowWidth, readPolicyPieceRows, type EncodedPieces } from "../src/policy-document-pieces.js";
import { encodePolicyInputs, policyInputPartRoom, readPolicyInputs } from "../src/policy-input-document.js";
import { parsePolicyLifecycleRun } from "../src/policy-lifecycle-run.js";
import { readPolicy, writePolicyHead, type PolicyWriteBuild } from "../src/policy-head-write.js";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { fixture, person } from "./_channel-tag-decision-fixture.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { completeRun, sweepOrdinary, type TestRequest } from "./_policy-change-fixture.js";
import { openPolicyTestWorld, type Opened } from "./_policy-store-cells.js";
import { hex, key } from "./_policy-start-fixture.js";

type Cell = (broker: HostedAuthFixture, account: HostedAuthAccount) => Promise<void>;
const token = hex(22), id = hex(21), now = 1000;
const agent = { kind: "agent", id: `ag_${"a".repeat(26)}` } as const;
const lifecycle = (n: number) => `lc${n}`.padEnd(32, "x");
const kind = "end-membership" as const;
const member = (n: number) => ({ kind: "person", id: key(n) } as const);
const empty = () => [];

async function worldCell(broker: HostedAuthFixture, account: HostedAuthAccount, run: (world: Opened) => Promise<void>) {
  const tagged = await fixture(broker, account, { maxHeadBytes: 32_768 });
  try {
    assert.equal(tagged.inspector.nc.info?.version, "2.15.1");
    const world = await openPolicyTestWorld(tagged, account);
    try { await run(world); }
    finally { for (const kind of ["runs", "documents"]) await world.store.log.manager.streams.delete(`KV_cotal_policy_${kind}_${account.space}`); }
  } finally { await tagged.close(); }
}

async function snapshot(world: Opened) {
  const read = await readPolicy(world.observer);
  assert(read.status === "read");
  return read;
}

async function state(world: Opened) {
  const { state: { last_seq, messages } } = await world.observer.log.manager.streams.info(world.observer.log.stream);
  return { last_seq, messages, snapshot: await snapshot(world) };
}

const write = (world: Opened, build: PolicyWriteBuild, reads: Parameters<typeof writePolicyHead>[1]["reads"] = empty) => writePolicyHead(world.store, { reads, build });

async function land(world: Opened, build: PolicyWriteBuild, reads?: Parameters<typeof writePolicyHead>[1]["reads"]) {
  const result = await write(world, build, reads);
  assert(result.status === "landed", result.status);
  return result.head;
}

const placement = (world: Opened) => ({ space: world.store.log.placement.space, incarnation: world.store.log.placement.incarnation });
const room = (world: Opened) => world.store.policy.pieceRoom;
const obligation = (n: number, principal: PolicyEntity = agent) => ({ principal, lifecycle: lifecycle(n), superseded: [], replace: false, readSteps: true });

function change(world: Opened, count: number) {
  return { ...placement(world), v: 1, changeId: id, kind, base: "1", revision: "2", at: now, affected: count,
    keys: [{ person: person.id, open: false, swept: false }], decisionsServed: true, decisions: [], unresolved: [],
    obligations: Array.from({ length: count }, (_, n) => ({ ...obligation(n), id: `${id}.${token}.${n + 1}`, from: "commit", mark: { state: "open" } })) };
}

async function put(world: Opened, encoded: EncodedPieces) {
  for (const [name, bytes] of Object.entries(encoded.pieces)) assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
}

async function readPieces(world: Opened, encoded: EncodedPieces) {
  const result = await world.observer.policy.readDocuments([encoded.name]);
  assert(result.status === "read");
  for (const [name, bytes] of Object.entries(encoded.pieces)) assert.deepEqual(Buffer.from(result.documents[name] ?? []), Buffer.from(bytes));
  return result.documents;
}

async function seedReadHead(world: Opened, edit: (head: RegistrationHead) => RegistrationHead) {
  const { log } = world.store, basis = await readRequestLog(world.observer.log), prior = basis.points.at(-1), current = basis.snapshot;
  assert(prior && current && basis.rows.size === 0);
  const head = edit(current.head), id = `${log.placement.incarnation}:${randomUUID()}`, seq = prior.seq + 1;
  const body = Buffer.from(encodeCheckpoint({ v: 1, before: { position: prior.seq, id: prior.id, digest: prior.digest,
    revision: prior.revision, floor: prior.floor }, rows: [], head }));
  const headers = tagAppendHeaders(log.stream, id, prior.seq, prior.id);
  headers.set(transitionHeader, encodeLogEvent({ kind: "checkpoint", epoch: log.epoch }));
  headers.set("Nats-Rollup", "sub");
  const point = { ...prior, id, seq, digest: logDigest(JSON.stringify([prior.digest, headers.toString(), logDigest(body)])) };
  assert(log.proofs.witness.begin(prior, point));
  assert.equal((await log.manager.jetstream().publish(log.subject, body, { headers, retries: 1 })).seq, seq);
  log.proofs.witness.settle(point, "landed");
}

const rowCount = (encoded: EncodedPieces) => [...readPolicyPieceRows(encoded.name, encoded.pieces)].length;

const multiDocuments: Cell = (broker, account) => worldCell(broker, account, async world => {
  const bounds = room(world), people = Array.from({ length: 5_000 }, (_, n) => member(n + 10));
  const plan = encodePolicyPlanDocument({ ...placement(world), v: 1, changeId: id, kind, base: "1", altered: people, reach: [], unresolved: [] }, token, bounds);
  const end = encodePolicyChangeDocument(change(world, 5_000), token, bounds);
  const { keys: _keys, ...common } = change(world, 0);
  const waits = encodePolicyChangeDocument({ ...common, kind: "cut", waits: { records: [{ lifecycle: lifecycle(1),
    ids: Array.from({ length: 5_000 }, (_, n) => `${id}.${token}.${n + 1}`) }], unresolved: [] } }, hex(23), bounds);
  const whole = Buffer.alloc(bounds.maximum, 0x5a), width = policyInputPartRoom(bounds);
  const inputRecords = [width, width + 1, whole.length].map((length, n) => ({ name: `stored-record-${n}`, revision: "2", bytes: whole.subarray(0, length) }));
  const inputs = encodePolicyInputs(id, hex(24), inputRecords, bounds);
  for (const document of [plan, end, waits, inputs]) {
    assert(Object.keys(document.pieces).length > 1);
    await put(world, document);
    await readPieces(world, document);
  }
  assert.deepEqual([rowCount(plan), rowCount(end), rowCount(waits)], [5_001, 5_002, 5_001]);
  const expected = { ...placement(world), changeId: id, kind, revision: "2" };
  assert.deepEqual(readPolicyPlanDocument(await readPieces(world, plan), plan.locator, { ...expected, revision: "1" }), { status: "read", document: plan.document });
  assert.deepEqual(readPolicyChangeDocument(await readPieces(world, end), end.locator, expected), { status: "read", document: end.document });
  assert.deepEqual(readPolicyChangeDocument(await readPieces(world, waits), waits.locator, { ...expected, kind: "cut" }), { status: "read", document: waits.document });
  assert.deepEqual(readPolicyInputs(inputs.name, await readPieces(world, inputs), bounds).map(row => ({ ...row, bytes: Buffer.from(row.bytes) })), inputRecords);
  assert.deepEqual([...readPolicyPieceRows(inputs.name, inputs.pieces)].map(row => {
    const value = row.value as { name: string; part: number };
    return [value.name, value.part];
  }).filter(([name]) => name !== "stored-record-2"), [["stored-record-0", 1], ["stored-record-1", 1], ["stored-record-1", 2]]);
  assert.deepEqual(encodePolicyInputs(id, hex(24), inputRecords, bounds), inputs);
  assert.throws(() => encodePolicyInputs(id, hex(25), [{ ...inputRecords[0]!, bytes: Buffer.alloc(bounds.maximum + 1) }], bounds), /unreadable/);
});

function storedChain(encoded: EncodedPieces) {
  const names: string[] = [];
  for (let name: string | undefined = encoded.name; name;) {
    names.push(name);
    name = nextPolicyPiece(name, encoded.pieces[name]!);
  }
  return names;
}

const damagedPieces: Cell = (broker, account) => worldCell(broker, account, async world => {
  const bounds = room(world), source = change(world, 5_000), encoded = encodePolicyChangeDocument(source, token, bounds);
  await put(world, encoded);
  const stored = await readPieces(world, encoded), chain = storedChain(encoded);
  assert(chain.length > 2);
  const expected = { ...placement(world), changeId: id, kind, revision: "2" };
  const answer = (docs: typeof stored, target = encoded.locator) => readPolicyChangeDocument(docs, target, expected);
  assert.deepEqual(answer(stored), { status: "read", document: encoded.document });
  const [first, second, third] = chain as [string, string, string, ...string[]];
  const { [second]: _missing, ...missing } = stored;
  const altered = Uint8Array.from(stored[second]!); altered[altered.length - 2] = altered[altered.length - 2]! ^ 1;
  for (const documents of [missing, { ...stored, [second]: altered }, { ...stored, [second]: stored[third]!, [third]: stored[second]! }]) {
    assert.deepEqual(answer(documents), { status: "unreadable", changeId: id });
  }
  const stream = `KV_cotal_policy_documents_${world.store.log.placement.space}`;
  // The bucket is immutable. Drop the named piece from the leader's reply on the observing connection.
  const policyStreams = world.tagged.inspector.nc, request = policyStreams.request;
  policyStreams.request = function(subject, payload, options) {
    if (subject === `$JS.API.STREAM.MSG.GET.${stream}` && payload instanceof Uint8Array && Buffer.from(payload).toString().includes(second)) {
      return request.call(this, subject, new TextEncoder().encode(JSON.stringify({ last_by_subj: `$KV.cotal_policy_documents_${world.store.log.placement.space}.absent` })), options);
    }
    return request.call(this, subject, payload, options);
  };
  try {
    const linked = await world.observer.policy.readDocuments([encoded.name]);
    assert(linked.status === "read");
    assert.deepEqual(answer(linked.documents), { status: "unreadable", changeId: id });
  } finally { policyStreams.request = request; }
  const emptyBytes = Buffer.from('{"next":null}\n'), emptyLocator = policyDocumentLocator(token, emptyBytes);
  const emptyName = policyDocumentName(id, emptyLocator);
  assert.equal(await world.store.policy.putDocument(emptyName, emptyBytes), "stored");
  assert.deepEqual(answer({ [emptyName]: emptyBytes }, emptyLocator), { status: "unreadable", changeId: id });
  const rows = [...readPolicyPieceRows(first, stored)];
  for (const bad of [{ kind: "unknown", value: null }, rows[0]!]) {
    const damaged = packPolicyPieces(`${id}.${token}.`, [rows[0]!, bad, ...rows.slice(1)], bounds);
    await put(world, damaged);
    assert.deepEqual(answer(await readPieces(world, damaged), policyDocumentLocator(token, damaged.bytes)), { status: "unreadable", changeId: id });
  }
});

const byteEdge: Cell = (broker, account) => worldCell(broker, account, async world => {
  const bounds = room(world), row = { kind: "row", value: "" };
  const textWidth = bounds.line - pieceRowWidth(row);
  const exact = { ...row, value: `${"a".repeat(textWidth - 2)}é` };
  const packed = packPolicyPieces(`${id}.${token}.`, [exact], bounds);
  assert.equal(pieceRowWidth(exact), bounds.line);
  assert.equal(pieceRowWidth({ ...exact, value: `${exact.value}a` }), bounds.line + 1);
  assert.throws(() => packPolicyPieces(`${id}.${token}.`, [{ ...exact, value: `${exact.value}a` }], bounds), RangeError);
  await put(world, packed);
  assert.deepEqual([...readPolicyPieceRows(packed.name, await readPieces(world, packed))], [exact]);
  const [fits, above] = [bounds.body, bounds.body + 1].map(size => encodingAt(world, size));
  assert(fits && above);
  assert.equal(fits.bytes.byteLength, bounds.body);
  assert.equal(isPolicyPiece(fits.bytes), false);
  assert.equal(isPolicyPiece(above.bytes), true);
  for (const encoded of [fits, above]) { await put(world, encoded); await readPieces(world, encoded); }
});

/** Each credential adds the same byte count; bounded lifecycle spelling accounts for the remainder. */
function encodingAt(world: Opened, size: number) {
  const seed = change(world, 13), credential = (n: number) => hex(n);
  const source = (count: number, extra: number) => ({ ...seed, obligations: seed.obligations.map((work, index) => ({ ...work,
    lifecycle: lifecycle(index).slice(0, 26 + Math.max(0, Math.min(6, extra - index * 6))),
    superseded: index === 0 ? Array.from({ length: count }, (_, n) => credential(n)) : [],
  })) });
  const base = encodePolicyChangeDocument(source(1, 0), token).bytes.byteLength;
  const increment = Buffer.byteLength(JSON.stringify(credential(1))) + 1;
  const count = 1 + Math.floor((size - base) / increment), extra = (size - base) % increment;
  const input = source(count, extra);
  assert.equal(encodePolicyChangeDocument(input, token).bytes.byteLength, size);
  return encodePolicyChangeDocument(input, token, room(world));
}

async function reservePlan(world: Opened, request: TestRequest) {
  await land(world, head => reserveChange(head, world.change.reservationOf(request, head, now), now));
  const plan = encodePolicyPlanDocument({ ...placement(world), v: 1, changeId: request.changeId, kind: request.change.kind,
    base: request.base, altered: request.altered, reach: request.reach, unresolved: request.unresolved }, world.change.nextToken(), room(world));
  await put(world, plan);
  await land(world, (head, docs) => installIntent(head, docs, { ...request, plan: plan.locator }),
    () => installIntentDocuments({ changeId: request.changeId, plan: plan.locator }));
  return plan;
}

const endRequest = (n: number, base: string, unresolved: readonly PolicyEntity[] = []): TestRequest => {
  const changeId = hex(n);
  return { changeId, attempt: `end-${n}`, receiptKey: endKey(changeId), base, change: { kind, person: person.id },
    altered: [agent], reach: [person], unresolved };
};

function membershipCommit(request: TestRequest, count: number, input?: { token: string; sha256: string }): PolicyWriteBuild {
  return (head, docs) => commitMembershipEnd(head, docs, { changeId: request.changeId, attempt: request.attempt, altered: request.altered,
    obligations: Array.from({ length: count }, (_, n) => obligation(n)), decisions: [], unresolved: request.unresolved,
    ...(input ? { inputs: input } : {}), token, at: now });
}

const interrupted: Cell = async (broker, account) => {
  for (const stop of ["after-tail", "before-first"] as const) await worldCell(broker, account, async world => {
    const request = endRequest(71, policyOf((await snapshot(world)).head).revision);
    await reservePlan(world, request);
    const before = await state(world), reads = (head: Parameters<PolicyWriteBuild>[0]) => commitMembershipEndDocuments(head, request.changeId);
    const build = membershipCommit(request, 5_000), putDocument = world.store.policy.putDocument, attempted: string[] = [], retry: string[] = [];
    const series: string[][] = [];
    const tracked: PolicyWriteBuild = (head, docs, observed) => {
      const built = build(head, docs, observed);
      if (built.status === "next") series.push(Object.keys(built.documents));
      return built;
    };
    world.store.policy.putDocument = async (name, bytes) => {
      attempted.push(name);
      if (stop === "after-tail" ? attempted.length === 2 : name === series[0]?.at(-1)) return "unproved";
      return putDocument(name, bytes);
    };
    try { assert.deepEqual(await write(world, tracked, reads), { status: "unproved" }); }
    finally { world.store.policy.putDocument = putDocument; }
    assert.deepEqual(await state(world), before);
    const expected = series[0];
    assert(expected && expected.length > 2);
    const known = await world.observer.policy.readDocuments([expected.at(-1)!]);
    assert(known.status === "read" && !known.documents[expected.at(-1)!]);
    world.store.policy.putDocument = async (name, bytes) => { retry.push(name); return putDocument(name, bytes); };
    try { await land(world, tracked, reads); }
    finally { world.store.policy.putDocument = putDocument; }
    assert.deepEqual(retry, expected);
    assert.deepEqual(attempted, expected.slice(0, stop === "after-tail" ? 2 : expected.length));
    assert.equal((await snapshot(world)).head.members[ownerKey(person.id)], null);
  });
};

const boundedStrings: Cell = (broker, account) => worldCell(broker, account, async world => {
  const bounds = room(world), source = change(world, 0), credential = (n: number) => hex(n);
  const atLeastTwenty = Math.ceil(20 * bounds.line / pieceRowWidth({ kind: "credential", value: credential(0) }));
  const large = { ...source, obligations: [{ ...obligation(1), id: `${id}.${token}.1`, from: "commit", mark: { state: "open" },
    superseded: Array.from({ length: atLeastTwenty }, (_, n) => credential(n)) }] };
  const original = JSON.parse, encode = TextEncoder.prototype.encode, decode = TextDecoder.prototype.decode;
  let longest = 0;
  const observe = (text: string) => { longest = Math.max(longest, Buffer.byteLength(text)); return text; };
  const check = (sample: unknown, split: boolean) => {
    longest = 0;
    JSON.parse = (text, reviver) => original(observe(text), reviver);
    TextEncoder.prototype.encode = function(text = "") { return encode.call(this, observe(text)); };
    TextDecoder.prototype.decode = function(...args) { return observe(decode.apply(this, args)); };
    try {
      const encoded = encodePolicyChangeDocument(sample, token, bounds);
      const read = readPolicyChangeDocument(encoded.pieces, encoded.locator, { ...placement(world), changeId: id, kind, revision: "2" });
      assert.equal(read.status, "read");
      assert.equal(isPolicyPiece(encoded.bytes), split);
      if (split) {
        assert(Object.keys(encoded.pieces).length >= 20);
        assert(longest <= bounds.line);
      } else assert(longest >= encoded.bytes.byteLength);
      return encoded;
    } finally { JSON.parse = original; TextEncoder.prototype.encode = encode; TextDecoder.prototype.decode = decode; }
  };
  const narrow = check(source, false), wide = check(large, true);
  for (const encoded of [narrow, wide]) { await put(world, encoded); await readPieces(world, encoded); }
});

function retainedChange(world: Opened, snapshot: Awaited<ReturnType<typeof readPolicy>>, changeId: string): PolicyChangeDocument {
  assert(snapshot.status === "read");
  const row = snapshot.head.cut?.changes[changeKey(changeId)];
  assert(row);
  const read = readPolicyChangeDocument(snapshot.documents, row.document, { ...placement(world), changeId, kind: row.kind, revision: row.revision });
  assert(read.status === "read");
  return read.document;
}

const growsOnSweep: Cell = (broker, account) => worldCell(broker, account, async world => {
  const base = policyOf((await snapshot(world)).head).revision, request = endRequest(72, base, [member(2)]);
  await reservePlan(world, request);
  const inputs = encodePolicyInputs(request.changeId, hex(73), [{ name: "prior-head", revision: base, bytes: Buffer.from("comparison") }], room(world));
  await put(world, inputs);
  const readCommit = (head: Parameters<PolicyWriteBuild>[0]) => commitMembershipEndDocuments(head, request.changeId);
  const before = await state(world), commit = membershipCommit(request, 1, inputs.locator);
  await assert.rejects(() => write(world, (head, docs) => commitMembershipEnd(head, docs, {
    changeId: request.changeId, attempt: request.attempt, altered: request.altered, obligations: [obligation(1), obligation(1)], decisions: [],
    unresolved: request.unresolved, inputs: inputs.locator, token, at: now,
  }), readCommit), /one nonclosed obligation per lifecycle/);
  assert.deepEqual(await state(world), before);
  await land(world, commit, readCommit);
  const committed = await snapshot(world), entry = committed.head.cut!.changes[changeKey(request.changeId)]!;
  assert(!isPolicyPiece(committed.documents[policyDocumentName(request.changeId, entry.document)]!));
  const principal = request.unresolved[0]!;
  const credentialWidth = Buffer.byteLength(JSON.stringify(hex(0))) + 1;
  const payload = Array.from({ length: Math.floor(room(world).body / credentialWidth) + 1 }, (_, n) => hex(n));
  const resolve = (duplicate: boolean): PolicyWriteBuild => (head, docs) => {
    const item = { ...obligation(10, principal), superseded: payload };
    return sweepOrdinary(head, docs, { changeId: request.changeId, token: hex(74),
      results: [{ principal, kind: "obligations", obligations: duplicate ? [item, item] : [item] }] });
  };
  const held = await state(world);
  await assert.rejects(() => write(world, resolve(true), extendEndDocuments), /one nonclosed obligation per lifecycle/);
  assert.deepEqual(await state(world), held);
  await land(world, resolve(false), extendEndDocuments);
  const swept = await snapshot(world), pointer = swept.head.cut!.changes[changeKey(request.changeId)]!.document;
  assert(isPolicyPiece(swept.documents[policyDocumentName(request.changeId, pointer)]!));
  const document = retainedChange(world, swept, request.changeId);
  const runs = [0, 10].map(n => { const opened = openRecord([document], lifecycle(n)); assert(opened && !("status" in opened)); return completeRun(opened); });
  const closed = await land(world, (head, docs) => settle(head, docs, { token: hex(75), runs }), settleDocuments);
  assert.equal(closed.cut?.changes[changeKey(request.changeId)]?.open, false);
  assert.equal((await snapshot(world)).head.cut?.changes[changeKey(request.changeId)]?.open, false);
});

const obligationWidth: Cell = (broker, account) => worldCell(broker, account, async world => {
  const withDigits = (digits: number) => `${id}.${token}.${"9".repeat(digits)}`;
  const source = change(world, 1), single = (digits: number) => ({ ...source, obligations: [{ ...source.obligations[0]!, id: withDigits(digits) }] });
  const expected = { ...placement(world), changeId: id, kind, revision: "2" };
  for (const digits of [1, 16, 17]) {
    // Encode the input literally so acceptance in the reader is independent of the builder.
    const bytes = Buffer.from(canonicalJson(single(digits))), locator = policyDocumentLocator(token, bytes), name = policyDocumentName(id, locator);
    assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
    const stored = await world.observer.policy.readDocuments([name]);
    assert(stored.status === "read");
    const decoded = readPolicyChangeDocument(stored.documents, locator, expected);
    assert.equal(decoded.status, digits === 17 ? "unreadable" : "read");
    const input = { v: 1, lifecycle: lifecycle(1), ids: [withDigits(digits)], missed: [], ackAt: now, readSteps: true, step: "complete" };
    if (digits === 17) assert.throws(() => parsePolicyLifecycleRun(input), /ids are malformed/);
    else {
      assert.deepEqual(parsePolicyLifecycleRun(input), input);
      const current = await world.observer.policy.readRun(input.lifecycle);
      assert.equal(await world.store.policy.putRun(parsePolicyLifecycleRun(input), current.status === "read" ? current.position : 0), "stored");
      const read = await world.observer.policy.readRun(input.lifecycle);
      assert(read.status === "read");
      assert.deepEqual(read.run, input);
    }
  }
  const maxChanges = 64, changeNames = Array.from({ length: maxChanges }, (_, n) => hex(100 + n));
  const ids = changeNames.map(changeId => `${changeId}.${token}.${"9".repeat(16)}`);
  const documents = Object.fromEntries(changeNames.map((changeId, n) => {
    const change = encodePolicyChangeDocument({ ...changeWithoutKeys(world), changeId, kind: "cut", waits: { records: [], unresolved: [] },
      obligations: [{ ...obligation(2), id: ids[n], from: "commit", mark: { state: "open" } }] }, token, room(world));
    return [changeKey(changeId), change] as const;
  }));
  for (const encoded of Object.values(documents)) await put(world, encoded);
  const revision = policyOf((await snapshot(world)).head).revision;
  // This is a format fixture: the ordinary builders produce at most ten trailing digits.
  await seedReadHead(world, head => ({ ...head, cut: { reservations: {}, intents: {}, changes: Object.fromEntries(Object.entries(documents).map(([name, encoded]) =>
    [name, { kind: "cut", revision: "2", document: encoded.locator, open: true }])) } }));
  const observed = await snapshot(world);
  assert.equal(policyOf(observed.head).revision, revision);
  assert.equal(Object.keys(observed.head.cut?.changes ?? {}).length, maxChanges);
  const posted = changeNames.map(changeId => retainedChange(world, observed, changeId));
  const record = openRecord(posted, lifecycle(2));
  assert(record && !("status" in record));
  assert.deepEqual(record.ids, ids);
  const full = parsePolicyLifecycleRun({ v: 1, lifecycle: lifecycle(2), ids, missed: ids, ackAt: now, readSteps: true, step: "complete" });
  assert.equal(await world.store.policy.putRun(full, 0), "stored");
  const read = await world.observer.policy.readRun(full.lifecycle);
  assert(read.status === "read");
  assert.deepEqual(read.run, full);
});

function changeWithoutKeys(world: Opened) {
  const { keys: _keys, ...common } = change(world, 0);
  return common;
}

const largeStart: Cell = (broker, account) => worldCell(broker, account, async world => {
  await land(world, head => setStartedMark(head, id));
  const before = await snapshot(world), base = policyOf(before.head).revision;
  const people = Array.from({ length: 5_000 }, (_, n) => member(n + 10));
  const keys = people.map((who, n) => ({ person: who.id, open: n === 0,
    obligations: [{ ...obligation(n, who), superseded: [hex(n)] }] }));
  const roots = new Map(keys.map(row => [row.person, [{ lifecycle: row.obligations[0]!.lifecycle, credentialId: row.obligations[0]!.superseded[0]! }]]));
  const owners = { lifecycles: new Map(keys.map(row => [row.obligations[0]!.lifecycle, row.person])), agents: new Map<string, string>() };
  const request: TestRequest = { changeId: id, attempt: "large-start", receiptKey: endKey(id), base, change: { kind: "start" }, altered: people, reach: people, unresolved: [] };
  assert(isPolicyPiece((await reservePlan(world, request)).bytes));
  await land(world, (head, docs) => commitStart(head, docs, { changeId: id, attempt: request.attempt, token, at: now, keys }, roots, owners),
    head => commitMembershipEndDocuments(head, id));
  const held = await snapshot(world), row = held.head.cut!.changes[changeKey(id)]!;
  assert.deepEqual([Object.keys(held.head.cut!.changes).length, row.open], [1, true]);
  assert(isPolicyPiece(held.documents[policyDocumentName(id, row.document)]!));
  const stored = retainedChange(world, held, id);
  assert(stored.kind === "start" && stored.keys.length === 5_000 && stored.obligations.length === 5_000);

  const person = keys[0]!.person;
  const refused = await write(world, (head, docs) => admitMember(head, docs, { person, fresh: hex(76) }, new Map()), admitMemberDocuments);
  assert.deepEqual(refused, { status: "open-key", changeId: id });
  await land(world, (head, docs) => closeKey(head, docs, { changeId: id, person, obligations: [], token: hex(77) }, new Map(), owners), extendEndDocuments);
  await land(world, (head, docs) => admitMember(head, docs, { person, fresh: hex(76) }, new Map()), admitMemberDocuments);
  assert.equal((await snapshot(world)).head.members[ownerKey(person)], `${id}.${hex(76)}`);
  const runs = stored.obligations.map(item => completeRun({ principal: item.principal, lifecycle: item.lifecycle, ids: [item.id],
    target: stored.revision, enforced: (BigInt(stored.revision) - 1n).toString(), superseded: item.superseded, replace: false, readSteps: true }));
  await land(world, (head, docs) => settle(head, docs, { token: hex(78), runs }), settleDocuments);
  const observed = await snapshot(world), current = retainedChange(world, observed, id);
  assert(current.kind === "start" && current.obligations.every(item => item.mark.state === "closed"));
  const toSweep = current.keys.filter(row => !row.swept).map(row => ({ person: row.person, swept: true as const }));
  const swept = await land(world, (head, docs) => extendEnd(head, docs, { changeId: id, token: hex(79), keys: toSweep }, new Map(), owners), extendEndDocuments);
  assert.deepEqual([swept.cut?.start?.done, swept.cut?.changes[changeKey(id)]?.open, Object.keys(swept.cut?.changes ?? {}).length], [true, false, 1]);
});

export const policyPieceCells: readonly [string, Cell][] = [
  ["15 plans, changes, waits and input records retain every row across pieces", multiDocuments],
  ["16 missing, moved and malformed pieces are unreadable", damagedPieces],
  ["17 retries after interruption store the same pieces in the same order", interrupted],
  ["18 the byte boundaries for legacy documents, lines and UTF-8", byteEdge],
  ["19 large encodes and reads handle one line of text at a time", boundedStrings],
  ["20 a sweep grows past one message and settles; duplicate lifecycle work is refused", growsOnSweep],
  ["21 sixteen-digit obligation IDs read in documents and runs", obligationWidth],
  ["22 the start with five thousand keys occupies one head row", largeStart],
];
