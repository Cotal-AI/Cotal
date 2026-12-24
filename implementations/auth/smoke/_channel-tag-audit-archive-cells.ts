import assert from "node:assert/strict";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { enterChannelTagWrite } from "../src/channel-tag-entry.js";
import { recoverStagedChannelTagWrite } from "../src/channel-tag-decision.js";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import type { TagGate6Authority } from "../src/channel-tag-staging.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import { decide, person, pin, revision, type Fixture } from "./_channel-tag-decision-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { pathAuthority } from "./channel-tag-decision-staging.js";
import { rule } from "./channel-tag-decision-effects.js";

const operationAt = (at: number, index: number) => {
  const stamp = at.toString(16).padStart(12, "0");
  return `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8000-${index.toString(16).padStart(12, "0")}`;
};

const auditMessages = async (f: Fixture) => (await f.manager.streams.info(f.auditStream)).state.messages;

async function submit(f: Fixture, id: string, expectedRevision = revision, tag = "team:eng") {
  return enterChannelTagWrite(f.authority, { requester: person, transportId: id,
    raw: Buffer.from(JSON.stringify({ form: "submit", operationId: id, channel: "build", tag, expectedRevision })) });
}

async function expire(f: Fixture, now: number) {
  await f.editFixtureHead(head => ({ ...head, now, horizon: 1 }));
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
    const attempts: string[] = [];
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
      if (index % 3 === 0 && index < 10) await expire(f, now + 200);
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
  } finally { await control.close(); }
}

async function outOfOrder(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const scenario = { ...neutralSave, rules: [rule("01", { tags: ["o21", "o22", "missing"] })] };
  const { f } = await effectFixture(broker, account, scenario, { capacity: 3, maxRetainedMessages: 18 });
  try {
    const first = await submit(f, operationAt(1000, 20));
    assert.equal(first.kind, "registered");
    for (let index = 21; index <= 22; index++) {
      const original = await submit(f, operationAt(1000, index), "7", `o${index}`);
      assert.equal(original.kind, "registered");
      assert.equal((await decide(f, original, await pin(f))).kind, "stored");
    }
    await expire(f, 1001);
    const next = await submit(f, operationAt(1001, 23));
    assert.equal(next.kind, "registered");
    const head = (await f.read()).head;
    assert(head.registrations[first.key], "an earlier unfinished registration may stay while later finished rows leave");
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
  for (const maxRetainedMessages of [14, 64]) {
    const closed: string[] = [], gate = finalGate(closed);
    const { f } = await effectFixture(broker, account, { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 2, maxRetainedMessages });
    try {
      const first = await submit(f, operationAt(1000, 30)), second = await submit(f, operationAt(1000, 31));
      assert.equal(first.kind, "registered");
      assert.equal(second.kind, "registered");
      await expire(f, 1001);
      const landed = await submit(f, operationAt(1001, 32));
      assert.equal(landed.kind, "registered", "open registrations below the floor leave and the request lands on its next try");
      assert.deepEqual(new Set(closed), new Set([first.attempt, second.attempt]));
    } finally { await f.close(); }
  }
  const closed: string[] = [], gate = finalGate(closed), { f } = await effectFixture(broker, account,
    { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 1, maxRetainedMessages: 14 });
  try {
    const atFloor = await submit(f, operationAt(1000, 34));
    assert.equal(atFloor.kind, "registered");
    const before = await f.read(), refused = await submit(f, operationAt(1000, 35));
    assert.notEqual(refused.kind, "registered");
    assert.equal((await f.read()).position, before.position);
    assert.deepEqual(closed, [], "a registration exactly at the floor is not closed or copied");
  } finally { await f.close(); }
}

async function whoStays(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const gate = finalGate();
  const { f } = await effectFixture(broker, account, { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 2 });
  try {
    const equal = await submit(f, operationAt(1000, 40)), leaves = await submit(f, operationAt(1000, 41));
    assert.equal(equal.kind, "registered");
    assert.equal(leaves.kind, "registered");
    await expire(f, 1001);
    const next = await submit(f, operationAt(1001, 42));
    assert.equal(next.kind, "registered");
    const head = (await f.read()).head;
    assert(!Object.values(head.registrations).some(row => row.attempt === equal.attempt || row.attempt === leaves.attempt));
    assert.equal(await auditMessages(f), 0, "registrations without a result are removed without invented audit records");
  } finally { await f.close(); }
}

async function gateFinality(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const gate = finalGate(), { f } = await effectFixture(broker, account,
    { ...neutralSave, extraEvidence: { gate6: gate } }, { capacity: 1 });
  try {
    const original = await submit(f, operationAt(1000, 50));
    assert.equal(original.kind, "registered");
    await expire(f, 1001);
    assert.equal((await submit(f, operationAt(1001, 51))).kind, "registered");
    const operation = { space: account.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: 0 };
    assert.equal(await gate.register(operation), false, "register cannot return after close");
    const other = { ...operation, attempt: operationAt(1001, 52) };
    assert.equal(await gate.register(other), true, "another attempt under the key stays independent");
  } finally { await f.close(); }
}

async function absentRecovery(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { capacity: 1 });
  try {
    const original = await submit(f, operationAt(1000, 60));
    assert.equal(original.kind, "registered");
    const ticket = { key: original.key, attempt: original.attempt, basis: (await f.read()).position };
    await expire(f, 1001);
    assert.equal((await submit(f, operationAt(1001, 61))).kind, "registered");
    const current = await pin(f);
    assert(current);
    assert.equal(await recoverStagedChannelTagWrite(current, ticket), "reconciled");
    const binding = pinnedChannelTagAuthority(current);
    assert(binding);
    assert.equal(await recoverStagedChannelTagWrite(current, { key: original.key, attempt: operationAt(1001, 62), basis: (await f.read()).position }), "owed");
  } finally { await f.close(); }
}

async function floorTransitions(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { capacity: 1 });
  try {
    const original = await submit(f, operationAt(1000, 70));
    assert.equal(original.kind, "registered");
    const before = await f.read();
    await expire(f, 1001);
    assert.equal((await submit(f, operationAt(1001, 71))).kind, "registered");
    const after = await f.read();
    assert(after.head.floor > before.head.floor, "a removal stores the live floor while its before point keeps the old floor");
    assert(f.pinnedStore);
    const reread = await f.pinnedStore.read();
    assert(reread);
    assert(reread.revision === after.position, "a second read accepts the two allowed floor values and continues");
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
