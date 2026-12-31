import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { StorageType } from "@nats-io/jetstream";
import { createAccount } from "@nats-io/nkeys";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture, type HostedAuthAccount, type HostedAuthFixture } from "./_hosted-auth-fixture.js";
import type { Requester } from "../src/channel-tag-entry.js";
import { agent, agentLink, decide, fixture, memberKey, nextRevision, operationId, person, pin, policy, policyModule, previousRevision, reply, revision, silent,
  type Creator, type Fixture, type FixtureHead } from "./_channel-tag-decision-fixture.js";
import { g2Cells } from "./channel-tag-decision-gates.js";
import { g4Cells } from "./channel-tag-decision-withdrawal.js";
import { g3Cells } from "./channel-tag-decision-effects.js";
import { guaranteeCells } from "./channel-tag-decision-guarantee.js";
import { finalReadyCells } from "./channel-tag-decision-ready.js";
import { stagingCells } from "./channel-tag-decision-staging.js";
import { cleanupOwnerCells } from "./channel-tag-decision-cleanup-owner.js";
import { assertReadRefused, legacyCells, refusedOutsideRecord } from "./_channel-tag-decision-legacy.js";

function assertAfter(before: Awaited<ReturnType<Fixture["read"]>>, after: Awaited<ReturnType<Fixture["read"]>>,
  original: Creator, control: { floor?: number; fenced?: boolean; stop?: "A" | "K" },
) {
  const { head, position } = before;
  const row = head.registrations[original.key];
  assert(row);
  const registrations = control.stop ? { ...head.registrations, [original.key]: {
    ...row, terminal: { kind: "stop", reason: control.stop, phase: "continuity", at: head.now, predecessor: position + 1, revision },
  } } : head.registrations;
  assert.deepEqual(after, { position: position + (control.stop ? 2 : Number(control.floor !== undefined)), head: {
    ...head, registrations, fence: head.fence + (control.fenced ? 1 : 0), floor: control.floor ?? head.floor,
    lastTime: control.stop || control.floor !== undefined ? head.now : head.lastTime,
  } }, "whole head, exact policy bytes, one Reg, terminal count, and no effect records");
}

async function pinnedStore(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register();
    const inspected = await f.read();
    const basis = await pin(f);
    assert.equal(basis?.revision, revision, "E1's valid Reg has no proved exact space revision");
    assert.deepEqual(basis.policy, { ...policy }, "one independently inspected policy snapshot");
    assert.equal(basis.position, inspected.position);
    assert.equal(basis.account, account.accountPublicKey);
    assert.equal(basis.space, account.space);
    assert.equal(basis.incarnation, f.openOptions.incarnation);
    assert(Object.isFrozen(basis) && Object.isFrozen(basis.policy.assignments?.[0]));
    assert(policyModule && f.pinnedStore);
    const reopened = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    assert.deepEqual(await policyModule.pinChannelTagSpace(reopened), basis);
    await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector, account: createAccount().getPublicKey() }), /ChannelTagStoreAccountUnproved/);
    await assert.rejects(() => decide(f, { ...original }, basis), /ChannelTagFirstCreatorUnproved/);
    await assert.rejects(() => decide(f, original, { ...basis }), /ChannelTagBasisUnproved/);
    const reopenedBasis = await policyModule.pinChannelTagSpace(reopened);
    await assert.rejects(() => decide(f, original, reopenedBasis), /ChannelTagBasisUnproved/);
    await assert.rejects(() => decide(f, original, basis), /ChannelTagGate4Unavailable/);
    assertAfter(inspected, await f.read(), original, {});
    await pinnedEvidenceGaps(f, original);
    await f.editFixtureHead((head) => ({ ...head, policyVersion: 0 }));
    await assert.rejects(() => policyModule!.pinChannelTagSpace(f.pinnedStore!), /ChannelTagStoreUnsupported/);
    await f.editFixtureHead((head) => ({ ...head, policyVersion: 1 }));
    await lostOrReplacedStore(f);
  } finally { await f.close(); }
}

async function pinnedEvidenceGaps(f: Fixture, original: Creator) {
  await f.editFixtureHead((head) => ({ ...head, policy: { ...policy, rules: null } }));
  const rulesUnknown = await pin(f), before = await f.read();
  assert.equal(rulesUnknown?.policy.rules, null);
  assert.deepEqual(rulesUnknown?.policy.assignments, policy.assignments);
  assertAfter(before, await f.read(), original, {});
  await f.editFixtureHead((head) => ({ ...head, policy: { ...policy, assignments: [policy.assignments[0], policy.assignments[0]] } }));
  assert.equal((await pin(f))?.policy.assignments, null, "duplicate owner/object/tag coordinates are unproved");
  // STAND-IN: an authorized fixture policy writer changes a different target and advances R once.
  const editedPolicy = { ...policy, revision: (BigInt(revision) + 1n).toString(),
    rules: [...policy.rules, { id: "02", record: '{ "v":1, "action":"read", "target":"release", "tag":"team:ops" }' }],
  };
  await f.editFixtureHead((head) => ({ ...head, policy: editedPolicy }));
  const moved = await f.read();
  const movedPin = await pin(f);
  assert.equal(movedPin?.revision, nextRevision);
  assert.deepEqual(movedPin?.policy, editedPolicy);
  assertAfter(moved, await f.read(), original, {});
  await f.editFixtureHead((head) => ({ ...head, policy: { ...editedPolicy, revision: previousRevision } }));
  await assert.rejects(() => pin(f), /ChannelTagStoreUnavailable.*rolled back/);
  await f.editFixtureHead((head) => ({ ...head, policy: { ...editedPolicy, revision: "07" } }));
  const revisionUnknown = await pin(f), second = await f.read();
  assert.equal(revisionUnknown?.revision, null);
  assert.deepEqual(revisionUnknown?.policy.rules, editedPolicy.rules);
  assertAfter(second, await f.read(), original, {});
  f.withholdHistory();
  assert.deepEqual(await decide(f, original, revisionUnknown), { kind: "unresolved", application: reply(original.transportId, "U") });
  assert.deepEqual(f.relinquished, [original.attempt]);
  await assert.rejects(() => decide(f, original, revisionUnknown), /ChannelTagDecisionRelinquished/);
  assertAfter(second, await f.read(), original, {});
}

async function lostOrReplacedStore(f: Fixture) {
  assert(policyModule && f.pinnedStore);
  const saved = await f.pinnedStore.read();
  assert(saved && Object.isFrozen(saved.head));
  const policyEdit = { ...saved.head, policy: null };
  await assert.rejects(() => f.pinnedStore!.append(saved, policyEdit), /ChannelTagPolicyEditUnavailable/);
  assert.equal(await f.pinnedStore.append(saved, saved.head), "unavailable", "missing non-rollback proof cannot publish a control");
  const config = (await f.manager.streams.info(f.stream)).config;
  const previous = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
  assert(previous);
  await f.manager.streams.delete(f.stream);
  await assert.rejects(() => policyModule!.pinChannelTagSpace(f.pinnedStore!), /ChannelTagStoreUnavailable/);
  await assert.rejects(() => f.manager.streams.info(f.stream), /stream not found/i);
  await f.manager.streams.add({ name: f.stream, subjects: [f.subject], storage: StorageType.File });
  await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector }), /ChannelTagStoreReplaced/);
  assert.equal((await f.manager.streams.info(f.stream)).state.messages, 0, "no new head after replacement");
  await f.manager.streams.delete(f.stream);
  await f.manager.streams.add(config);
  // The replacement deliberately matches the old numeric sequence. Only the native predecessor ID differs.
  for (let i = 0; i < saved.revision; i++) {
    await f.js.publish(f.subject, previous.data, { msgID: `${f.openOptions.incarnation}:${randomUUID()}` });
  }
  const replacement = await f.read();
  assert.equal(replacement.position, saved.revision);
  const lastId = previous.header?.get("Nats-Msg-Id");
  assert(lastId);
  await assert.rejects(() => f.js.publish(f.subject, previous.data, { msgID: `${f.openOptions.incarnation}:${randomUUID()}`,
    expect: { streamName: f.stream, lastSubjectSequence: saved.revision, lastMsgID: lastId } }), { code: 10070 });
  assert.notEqual((await f.manager.streams.info(f.stream)).created, f.openOptions.created);
  await assert.rejects(() => policyModule!.pinChannelTagSpace(f.pinnedStore!), /ChannelTagStoreReplaced/);
  await assert.rejects(() => f.pinnedStore!.append(saved, saved.head), /ChannelTagStoreReplaced/);
  assert.deepEqual(await f.read(), replacement);
}

async function firstCutCase(broker: HostedAuthFixture, account: HostedAuthAccount,
  edit: (head: FixtureHead, position: number, original: Creator) => FixtureHead,
  expected: (original: Creator) => unknown, control: Parameters<typeof assertAfter>[3],
  options: { requester?: Requester; route?: Requester | null; loseOwner?: true; pinBeforeEdit?: true;
    before?: (f: Fixture, original: Creator) => Promise<void>;
    after?: (f: Fixture, original: Creator) => Promise<void> } = {},
) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register(options.requester);
    if (options.route !== undefined) f.routeTo(options.route);
    await options.before?.(f, original);
    const staged = options.pinBeforeEdit ? await pin(f) : undefined;
    await f.editFixtureHead((head, position) => edit(head, position, original));
    if (options.loseOwner) f.loseOwner();
    const before = await f.read();
    const outcome = expected(original);
    assert.deepEqual(await decide(f, original, staged ?? await pin(f)), control.stop ? { ...outcome as object,
      terminal: { kind: "stop", reason: control.stop, phase: "continuity", at: before.head.now, predecessor: before.position + 1, revision },
    } : outcome);
    assertAfter(before, await f.read(), original, control);
    assert.deepEqual(f.projections, [], "the pre-gate cut never projects a target");
    assert.equal(f.releases(), 1, "one controlled handoff");
    await options.after?.(f, original);
  } finally { await f.close(); }
}

async function lossAndUnknown(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const lost = () => ({ kind: "stopped", reason: "A", application: silent });
  const absentMember = (head: FixtureHead) => ({ ...head, members: { [memberKey]: null } });
  const fenced = { stop: "A", fenced: true } as const;
  await firstCutCase(broker, account, absentMember, lost, fenced, { requester: agent, after: async (f) => {
    await f.editFixtureHead((head) => ({ ...head, members: { [memberKey]: "interval-2" } }));
    const before = await f.read();
    assert.deepEqual(before.head.agents[agent.lifecycle], agentLink);
    for (const verb of ["submit", "observe"] as const) assert.deepEqual(await f.call(agent, verb, verb), reply(verb, "D"));
    assert.deepEqual(await f.read(), before);
    assert.deepEqual(f.projections, []);
  } });
  for (const link of [{ ...agentLink, id: null }, { ...agentLink, link: "link-2" }]) {
    await firstCutCase(broker, account, (head) => ({ ...head, agents: { [agent.lifecycle]: link } }), lost, fenced, { requester: agent });
  }
  await firstCutCase(broker, account, (head) => ({ ...head, agents: { [agent.lifecycle]: { ...agentLink, link: null } } }),
    () => ({ kind: "stopped", reason: "K", application: silent }), { stop: "K", fenced: true }, { requester: agent });
}

async function expiryAndPrior(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // STAND-IN: ordered synthetic time is a head edit, including when horizon and policy do not move.
  for (const lost of [false, true]) {
    await firstCutCase(broker, account, (head) => ({ ...head, now: 1100, lastTime: 1100, members: lost ? { [memberKey]: null } : head.members }),
      (original) => ({ kind: "expired", application: lost ? silent : reply(original.transportId, "T") }), { floor: 1001 }, { pinBeforeEdit: true });
  }
  await firstCutCase(broker, account, (head) => head,
    (original) => ({ kind: "unresolved", application: reply(original.transportId, "U") }), {}, {
      loseOwner: true, after: async (f, original) => {
        assert.deepEqual(f.relinquished, [original.attempt]);
        const basis = await pin(f);
        await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
      },
    });
  for (const safe of [true, false]) {
    await firstCutCase(broker, account, (head) => ({ ...head, now: 999 }),
      (original) => ({ kind: "unresolved", application: safe ? reply(original.transportId, "U") : silent }), {}, {
        route: safe ? person : agent,
        after: async (f, original) => {
          assert.deepEqual(f.relinquished, [original.attempt]);
          f.routeTo(person);
          const before = await f.read();
          assert.deepEqual(await f.call(person, "submit", "fresh-transport", operationId.replace(/1$/, "2")), reply("fresh-transport", "V"));
          assert.deepEqual(await f.read(), before);
        },
      });
  }
  await outsideLegacyPriorIsRefused(broker, account);
}

// The fixture places a legacy stop P with a before-target decision on the pending registration as an outside record, at the live cut.
// The log reader must refuse it: the fixture's read through the pinned store rejects with the store's unavailable error, the record is the
// last message of the stream (read from the broker), every later read rejects, and the stand-in lists show no relinquishment or ticket.
async function outsideLegacyPriorIsRefused(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register();
    const before = await f.read();
    const edit = (head: FixtureHead, position: number): FixtureHead => {
      assert.equal(head.now, 1000);
      const row = head.registrations[original.key];
      assert(row);
      return { ...head, registrations: { ...head.registrations, [original.key]: {
        ...row, stop: "P", decision: { phase: "before-target", at: head.now, predecessor: position },
      } } };
    };
    await refusedOutsideRecord(() => f.editFixtureHead(edit), "legacy P before the target");
    const { state } = await f.manager.streams.info(f.stream);
    assert.deepEqual([state.messages, state.last_seq], [before.position + 1, before.position + 1], "read from the broker: no message follows the record");
    assert.deepEqual(await f.read(), { position: before.position + 1, head: edit(before.head, before.position) }, "the record stays in the stream");
    await assertReadRefused(f, "legacy P before the target: every later read refuses it too");
    assert.deepEqual([f.relinquished, f.abandoned], [[], []]);
  } finally { await f.close(); }
}

const { check, finish, passed, failed } = createSuite();
const broker = await startHostedAuthFixture("tagdecision", 1);
const account = broker.accounts[0]!;
try {
  for (const [name, run] of [
    ["01 PinnedStore: exact complete ordered snapshot, named refusals, no policy writes", () => pinnedStore(broker, account)],
    ["02 FirstCut: private continuity decisions, expiry, contradiction and earlier winner", async () => {
      await lossAndUnknown(broker, account);
      await expiryAndPrior(broker, account);
    }],
    ...g2Cells.map(([name, run]) => [name, () => run(broker, account)] as const),
    ...g4Cells.map(([name, run]) => [name, () => run(broker, account)] as const),
    ...g3Cells.map(([name, run]) => [name, () => run(broker, account)] as const),
    ...finalReadyCells.map(([name, run]) => [name, () => run(broker, account)] as const),
    ...guaranteeCells.map(([name, run]) => [name, () => run(broker, account)] as const),
    ...stagingCells.map(([name, run]) => [name, () => run(broker, account)] as const),
    ...cleanupOwnerCells.map(([name, run]) => [name, () => run(broker, account)] as const),
    ...legacyCells.map(([name, run]) => [name, () => run(broker, account)] as const),
  ] as const) {
    try { await run(); check(name, true); }
    catch (error) { check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
  check("cell count: 84 behavior cells plus this count check", passed() + failed() === 84, passed() + failed());
} finally {
  await broker.close();
  finish();
}
