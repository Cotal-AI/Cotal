import assert from "node:assert/strict";
import { proposeTagSave } from "../src/channel-tag-save-records.js";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { parseTagAssignment } from "../src/tag-store-records.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { agent, assertRefusedClause, decide, fixture, memberKey, nextRevision, person, pin, previousRevision, refusedDetail, reply, revision, silent, type Fixture } from "./_channel-tag-decision-fixture.js";

const owner = person.id;
const subject = { kind: "channel", id: "build" } as const;
const decisionCap = "cap-2";
const originalId = "first-transport";
const priorAgent = `ag_${"b".repeat(26)}`;
const otherOwner = "u_bbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const allowDelegation = { recordedSideAuthority: true, entireReachAuthority: true, eligibleFutureReachAuthority: true };
const deniedDelegation = { recordedSideAuthority: false, entireReachAuthority: true, eligibleFutureReachAuthority: true };

type Seed = Parameters<typeof fixture>[2];
type Phase = "before-target" | "failed-target" | "projected";
type Stop = "A" | "P" | "K" | "F" | "Q" | "R" | "S" | "B";
type Expected = { phase?: Phase; application?: unknown; revision?: string | null } & (
  | { reason: Exclude<Stop, "B">; blocker?: never; unchanged?: never }
  | { reason: "B"; blocker: { id: string; incarnation: string }; unchanged?: never }
  | { reason?: never; blocker?: never; unchanged: true });

const gate4Unavailable = /ChannelTagGate4Unavailable/;
const blocked = (id: string, transport = originalId) => ({ kind: "reply", reply: { v: 1, id: transport, ok: false,
  error: { code: "permission-denied", message: `tag edit blocked by rule ${id}`, outcome: "not-executed",
    details: [refusedDetail("15.2"), { kind: "ai.cotal.access.tag-edit-rule", ruleId: id }] } } });
const unchanged = (id = originalId, full = true) => ({ kind: "reply", reply: { v: 1, id, ok: true,
  data: full ? { mutation: "unchanged", enforcement: "not-required", replacement: "not-required" } : { mutation: "unchanged" } } });

function assignment(tag: string, writer = { kind: "agent", id: priorAgent } as { kind: string; id?: unknown; agentUid?: unknown },
  writerOwner: string = owner, legacy = false) {
  return { object: subject, tag, owner: writerOwner, record: JSON.stringify({ v: 1, object: subject, tag,
    ...(legacy ? {} : { writerOwner }), addedBy: writer, addedAt: 850 }, null, 2) };
}
function assignments(count: number, writerOwner: string = owner) {
  return Array.from({ length: count }, (_, index) => assignment(`team:t${index}`, undefined, writerOwner));
}

function rule(id: string, overrides: Record<string, unknown> = {}) {
  return { id, record: JSON.stringify({ v: 1, incarnation: `rule-${id}`, action: "read", side: "subject", reach: "all-eligible",
    target: "build", tags: ["team:eng"], except: [], trustedOwners: [owner], ...overrides }) };
}

// STAND-IN: broker-seeded rule/assignment evidence, authority facts and controlled delivery.
// These feed individual proof reads; neither the fixture nor the rows select a gate result.
async function scenario(broker: HostedAuthFixture, account: HostedAuthAccount, seed: Seed, run: (f: Fixture) => Promise<void>) {
  const f = await fixture(broker, account, seed);
  try { await run(f); }
  finally { await f.close(); }
}

async function terminal(f: Fixture, expected: Expected, requester = person as typeof person | typeof agent,
  supplied = revision, prepare?: (original: Awaited<ReturnType<Fixture["register"]>>) => Promise<void>,
  afterHandoff?: () => Awaited<ReturnType<Fixture["read"]>> | undefined) {
  const original = await f.register(requester, supplied);
  const basis = await pin(f);
  await prepare?.(original);
  const before = await f.read();
  const { reason, blocker, phase = "projected" } = expected;
  const proof = { phase, revision: expected.revision === undefined ? basis?.revision : expected.revision,
    at: before.head.now, predecessor: before.position + 1, ...(phase === "projected" ? { ceiling: decisionCap } : {}) };
  const payload = expected.unchanged ? { kind: "unchanged", ...proof } : { kind: "stop", reason, ...proof, ...(blocker ? { blocker } : {}) };
  const application = expected.application ?? (expected.unchanged ? unchanged() : expected.reason === "B"
    ? blocked(expected.blocker.id) : reply(originalId, expected.reason));
  const result = await decide(f, original, basis);
  assert.deepEqual(result, expected.unchanged
    ? { kind: "unchanged", terminal: payload, application }
    : { kind: "stopped", reason, terminal: payload, application });
  if (!expected.unchanged && reason !== undefined && reason !== "B") assertRefusedClause((result as { application: unknown }).application, reason);
  const selected = { position: before.position + 2, head: { ...before.head, lastTime: before.head.now,
    fence: before.head.fence + (reason === "A" ? 1 : 0),
    registrations: { ...before.head.registrations, [original.key]: { ...before.head.registrations[original.key], terminal: payload } } } };
  const handoff = afterHandoff?.();
  if (handoff) assert.deepEqual(handoff.head.registrations, selected.head.registrations);
  assert.deepEqual(await f.read(), handoff ?? selected, "single terminal; original Reg, policy bytes, revision and all effect state preserved");
  return selected;
}

async function reachesG4(f: Fixture, requester = person as typeof person | typeof agent, supplied = revision) {
  const original = await f.register(requester, supplied);
  const before = await f.read();
  const basis = await pin(f);
  await assert.rejects(() => decide(f, original, basis), gate4Unavailable);
  assert.deepEqual(await f.read(), before);
  assert.equal(f.releases(), 0);
}

async function formBeforeTarget(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const [persona, global, reason] of [[false, true, "P"], [true, false, "P"], [null, true, "K"]] as const) {
    await scenario(broker, account, { policy: { revision: persona === false ? null : revision },
      evidence: { formTags: () => ({ persona, global, generation: "form-1" }), projectTarget: () => assert.fail("early form denial projected") } }, async (f) => {
      await terminal(f, { reason, phase: "before-target" }, agent);
      assert.deepEqual(f.projections, []);
    });
  }
  await scenario(broker, account, { evidence: { formTags: () => assert.fail("person has no agent prerequisite") } }, reachesG4);
  await scenario(broker, account, { evidence: { firstFormGeneration: () => "form-1",
    formTags: () => ({ persona: true, global: true, generation: null }), projectTarget: () => assert.fail("required generation was unreadable") } },
    async (f) => { await terminal(f, { reason: "K", phase: "before-target" }, agent); });
  await scenario(broker, account, { policy: { revision: null } },
    async (f) => { await terminal(f, { reason: "K" }); });
}

async function checkedFormGeneration(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const [generation, reason] of [["form-2", "A"], [null, "K"]] as const) {
    await scenario(broker, account, { evidence: {
      // STAND-IN: the original first-use evidence and the deciding-slot generation differ or the latter is unreadable.
      firstFormGeneration: () => "form-1", formTags: () => ({ persona: true, global: true, generation }),
      projectTarget: () => assert.fail("first-use generation refusal projected the target"),
    } }, async (f) => {
      const selected = await terminal(f, { reason, phase: "before-target" }, agent);
      assert.deepEqual(f.projections, []);
      assert.equal(f.releases(), 1);
      assert.equal(f.terminalSends(), 1);
      assert.deepEqual((await f.manager.streams.list().next()).map((entry) => entry.config.name), [f.auditStream, f.stream].sort());
      assert.equal((await f.manager.streams.info(f.stream)).state.last_seq, selected.position);
    });
  }
}

async function targetProjection(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const live of ["never-used", "deleted"] as const) {
    await scenario(broker, account, { policy: { liveChannel: live },
      evidence: { projectTarget: () => ({ visibility: "visible", ceiling: decisionCap }) } }, reachesG4);
  }
  await scenario(broker, account, { evidence: { projectTarget: () => ({ visibility: "no-channel", ceiling: decisionCap }) } }, reachesG4);
  await scenario(broker, account, { evidence: { projectTarget: () => ({ visibility: "absent" }) } },
    async (f) => { await terminal(f, { reason: "F", phase: "failed-target" }); assert.deepEqual(f.projections, []); });
  await scenario(broker, account, { evidence: { projectTarget: () => ({ visibility: "unknown" }) } }, async (f) => {
    const original = await f.register();
    const before = await f.read();
    assert.deepEqual(await decide(f, original, await pin(f)), { kind: "unresolved", application: reply(originalId, "U") });
    assert.deepEqual(await f.read(), before);
    assert.deepEqual(f.relinquished, [original.attempt]);
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
    assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1,
      registrations: { [original.key]: { ...before.head.registrations[original.key], terminal: { kind: "stop", reason: "A",
        phase: "before-target", at: before.head.now, predecessor: before.position + 1, revision } } } } });
    assert.deepEqual(await f.call(person, "observe", "recover"), reply("recover", "A"));
  });
}

async function effectiveTags(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const [proof, reason, requester] of [[false, "P", person], [false, "P", agent], [null, "K", person]] as const) {
    await scenario(broker, account, { policy: { assignments: null, rules: null }, evidence: { effectiveTags: () => proof } },
      (f) => terminal(f, { reason }, requester, previousRevision).then(() => {}));
  }
}

async function exactStale(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const [current, expected] of [[revision, previousRevision], [previousRevision, revision]] as const) {
    await scenario(broker, account, { policy: { revision: current, assignments: assignments(64) },
      evidence: { baseSupport: () => assert.fail("stale preempted base") } }, async (f) => { await terminal(f, { reason: "S" }, person, expected); });
  }
  const wide = "9007199254740993";
  await scenario(broker, account, {}, async (f) => {
    await f.editPolicy({ revision: wide });
    await terminal(f, { reason: "S", revision: wide }, person, "9007199254740992");
  });
  await scenario(broker, account, {}, async (f) => {
    await f.editPolicy({ revision: wide });
    await reachesG4(f, person, wide);
  });
  await scenario(broker, account, {}, reachesG4);
  await scenario(broker, account, {}, async (f) => {
    await terminal(f, { reason: "S", revision: nextRevision }, person, revision, async () => {
      await f.editPolicy({ revision: nextRevision });
    });
  });
  await scenario(broker, account, { policy: { revision: previousRevision } }, async (f) => {
    const original = await f.register();
    const basis = await pin(f);
    await f.editPolicy({ revision });
    const before = await f.read();
    await assert.rejects(() => decide(f, original, basis), gate4Unavailable);
    assert.deepEqual(await f.read(), before);
  });
}

async function newKeyQuota(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await scenario(broker, account, { policy: { assignments: [...assignments(63), ...assignments(64, otherOwner)] } }, reachesG4);
  await scenario(broker, account, { policy: { assignments: assignments(64) },
    evidence: { assignmentInventory: () => false, baseSupport: () => assert.fail("quota preempts base") } },
    async (f) => { await terminal(f, { reason: "Q" }); });
  await scenario(broker, account, { policy: { assignments: assignments(64) } },
    async (f) => { await terminal(f, { reason: "S" }, person, previousRevision); });
  await scenario(broker, account, { evidence: { assignmentInventory: () => false } },
    async (f) => { await terminal(f, { reason: "K" }); });
}

async function sameKey(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const row of [assignment("team:eng"), assignment("team:eng", person), assignment("team:eng", undefined, owner, true)]) {
    await scenario(broker, account, { policy: { assignments: [...assignments(63), row] }, evidence: {
      retirement: () => false, historicalOwner: () => true, delegationFacts: () => assert.fail("no-op must not consult delegation"),
    } }, async (f) => {
      await terminal(f, { unchanged: true });
      await f.editPolicy({ revision: nextRevision, assignments: [] });
      const removed = await f.read();
      assert.deepEqual(await f.call(person, "observe", "observe-noop"), unchanged("observe-noop"));
      assert.deepEqual(await f.read(), removed);
    });
  }
  await scenario(broker, account, { policy: { assignments: [assignment("team:eng", person)] } },
    async (f) => { await terminal(f, { reason: "S" }, person, previousRevision); });
}

async function baseSupport(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const policy = { assignments: [assignment("team:eng", person)] };
  for (const incomplete of [{ userAuthenticated: false }, { hidingOff: false }, { ordinaryChannel: false }, { ownerKeys: false },
    { ruleSemantics: false }, { atomicDecisionAudit: false }, { prohibited: "form" as const }, { recovery: null }, { boundReply: null }]) {
    await scenario(broker, account, { policy, base: incomplete }, async (f) => { await terminal(f, { reason: "K" }); });
  }
  await scenario(broker, account, { policy, base: { prohibited: "replacement" } }, async (f) => { await terminal(f, { unchanged: true }); });
  await scenario(broker, account, { policy: { rules: [rule("01", { trustedOwners: [otherOwner] })] } },
    async (f) => { await terminal(f, { reason: "K" }); });
  await scenario(broker, account, { policy: { rules: [rule("01", { trustedOwners: [otherOwner] })] } },
    async (f) => { await terminal(f, { reason: "S" }, person, previousRevision); });
}

async function takeover(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const legacy = assignment("team:eng", undefined, owner, true);
  await scenario(broker, account, { policy: { assignments: [...assignments(63), legacy] }, evidence: {
    historicalOwner: () => true, retirement: () => true,
  } }, reachesG4);
  const unknownKind = assignment("team:eng", { kind: "other", id: "unproved" });
  for (const [row, verified, retirement] of [[legacy, null, true], [unknownKind, true, true], [legacy, true, null]] as const) {
    await scenario(broker, account, { policy: { assignments: [row] }, evidence: {
      historicalOwner: () => verified, retirement: () => retirement,
    } }, async (f) => { await terminal(f, { reason: "K" }); });
  }
}

async function legacyAgentUidRowIsUnreadable(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const legacy = assignment("team:eng", { kind: "agent", agentUid: priorAgent });
  await scenario(broker, account, { policy: { assignments: [...assignments(63), legacy] }, evidence: {
    historicalOwner: () => true, retirement: () => true,
  } }, async (f) => { await terminal(f, { reason: "K" }); });
}

async function currentAgentRowIsReadable(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await scenario(broker, account, { policy: { assignments: [...assignments(63), assignment("team:eng")] }, evidence: {
    historicalOwner: () => true, retirement: () => true,
  } }, reachesG4);
}

async function blockerOrder(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const items = [rule("01"), rule("02"), rule("03")];
  for (const rules of [items, [...items].reverse()]) {
    await scenario(broker, account, { policy: { rules }, evidence: { ruleInventory: () => false,
      delegationFacts: () => deniedDelegation, readRule: (key) => key.id !== "01" } }, async (f) => {
      await terminal(f, { reason: "B", blocker: { id: "02", incarnation: "rule-02" } }, person, previousRevision);
    });
  }
  for (const denied of [true, false]) {
    await scenario(broker, account, { policy: { rules: items }, evidence: { ruleInventory: () => denied,
      delegationFacts: () => denied ? deniedDelegation : allowDelegation, readRule: () => null } }, async (f) => { await terminal(f, { reason: "K" }, person, previousRevision); });
  }
  await scenario(broker, account, { policy: { rules: [rule("01"), rule("02")] }, evidence: { delegationFacts: () => deniedDelegation, readRule: () => false } },
    async (f) => { await terminal(f, { reason: "R" }, person, previousRevision); });
  await scenario(broker, account, { policy: { rules: [rule("01")] }, evidence: { delegationFacts: () => deniedDelegation } }, async (f) => {
    await terminal(f, { reason: "B", revision: nextRevision, blocker: { id: "02", incarnation: "rule-02" } }, person, revision,
      async () => f.editPolicy({ revision: nextRevision, rules: [rule("02")] }));
  });
}

async function incompleteInventoryIsK(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await scenario(broker, account, { policy: { rules: [rule("01")] }, evidence: { ruleInventory: () => false,
    delegationFacts: () => deniedDelegation, readRule: () => false } }, async (f) => { await terminal(f, { reason: "K" }, person, previousRevision); });
  await scenario(broker, account, { policy: { rules: [rule("01"), { id: "02", record: JSON.stringify({ v: 1 }) }] },
    evidence: { delegationFacts: () => deniedDelegation, readRule: () => false } }, async (f) => { await terminal(f, { reason: "K" }, person, previousRevision); });
  await scenario(broker, account, { policy: { rules: [rule("01"), rule("02")] }, evidence: {
    delegationFacts: (entry) => entry.id === "01" ? { recordedSideAuthority: null, entireReachAuthority: true, eligibleFutureReachAuthority: true } : deniedDelegation,
    readRule: (entry) => entry.id === "01" } }, async (f) => { await terminal(f, { reason: "K" }, person, previousRevision); });
}

async function storeRecordKindsAreReadable(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const stored = (object: unknown, addedBy: unknown) => ({ object, owner, tag: "team:ops",
    record: JSON.stringify({ v: 1, object, tag: "team:ops", writerOwner: owner, addedBy, addedAt: 850 }) });
  for (const row of [stored({ kind: "person", id: otherOwner }, person), stored({ kind: "endpoint", id: ["linear", owner] }, person),
    stored(subject, { kind: "agent", id: priorAgent })]) {
    await scenario(broker, account, { policy: { assignments: [row] } }, reachesG4);
  }
  await scenario(broker, account, {}, async (f) => {
    const original = await f.register(agent);
    const { head } = await f.read();
    const proposal = proposeTagSave(head, head.registrations[original.key]!, 1000, undefined);
    assert(proposal, "the Save is proposed");
    assert.doesNotThrow(() => parseTagAssignment(JSON.parse(proposal.assignment.record)), "the Save writes the record shape the store parses");
  });
}

async function allConsulting(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const extra of [rule("02", { action: "post", tags: ["team:eng", "team:ops"] }),
    rule("02", { action: "post", tags: ["team:ops"], except: ["team:eng"] }),
    rule("02", { action: "post", side: "object", reach: "future-owner-agents", forbid: true })]) {
    const checks: unknown[] = [];
    await scenario(broker, account, { policy: { rules: [rule("01"), extra] }, evidence: {
      delegationFacts: (entry, cut) => {
        checks.push([entry.id, entry.side, entry.reach, cut.writer.kind]);
        if (entry.id === "01") return allowDelegation;
        return entry.reach === "future-owner-agents" ? { ...allowDelegation, eligibleFutureReachAuthority: false }
          : { ...allowDelegation, entireReachAuthority: false };
      },
    } }, async (f) => {
      await terminal(f, { reason: "B", blocker: { id: "02", incarnation: "rule-02" } }, agent);
      const { side, reach } = JSON.parse(extra.record);
      assert.deepEqual(checks, [["01", "subject", "all-eligible", "agent"], ["02", side, reach, "agent"]]);
    });
  }
  await scenario(broker, account, { policy: { rules: [rule("01"), rule("02", { action: "post", trustedOwners: [otherOwner] })] },
    evidence: { delegationFacts: (entry) => { assert.equal(entry.id, "01"); return allowDelegation; } } }, reachesG4);
  await scenario(broker, account, { policy: { rules: [rule("01"), rule("02", { action: "post", unsupportedPredicate: true })] } },
    async (f) => { await terminal(f, { reason: "K" }); });
}

async function decisionAck(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const readable of [true, false]) {
    await scenario(broker, account, {}, async (f) => {
      f.loseTerminalAck(readable);
      const original = await f.register(person, previousRevision);
      const before = await f.read();
      const basis = await pin(f);
      const payload = { kind: "stop", reason: "S", phase: "projected", revision, ceiling: decisionCap,
        at: before.head.now, predecessor: before.position + 1 };
      assert.deepEqual(await decide(f, original, basis), readable
        ? { kind: "stopped", reason: "S", terminal: payload, application: reply(originalId, "S") }
        : { kind: "unresolved", application: reply(originalId, "U") });
      const after = { position: before.position + 2, head: { ...before.head, lastTime: before.head.now,
        registrations: { [original.key]: { ...before.head.registrations[original.key], terminal: payload } } } };
      assert.deepEqual(await f.read(), after);
      assert.equal(f.terminalSends(), 1);
    if (!readable) {
        const [ticket] = f.abandoned;
        assert(ticket);
        f.restoreHistory();
        assert.equal(await recoverChannelTagEntries(f.authority.store, ticket), "reconciled");
        await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
      }
      assert.deepEqual(await f.call(person, "observe", "ack-observer", undefined, previousRevision), reply("ack-observer", "S"));
      assert.deepEqual(await f.read(), after);
    });
  }
  await scenario(broker, account, { capacity: 1 }, async (f) => {
    f.routeTo(agent);
    const contenders = await Promise.all([f.call(person, "submit", "a", undefined, previousRevision),
      f.call(agent, "submit", "b", undefined, previousRevision)]);
    const [first, second] = contenders;
    assert(first?.kind === "registered");
    assert.deepEqual(second, reply("b", "V"));
    const before = await f.read();
    f.routeTo(person);
    f.loseOwner();
    assert.deepEqual(await decide(f, first, await pin(f)), { kind: "unresolved", application: reply("a", "U") });
    assert.deepEqual(await f.read(), before);
    assert.equal(f.terminalSends(), 0);
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
    assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1,
      registrations: { [first.key]: { ...before.head.registrations[first.key], terminal: { kind: "stop", reason: "A",
        phase: "before-target", at: before.head.now, predecessor: before.position + 1, revision } } } } });
  });
  await scenario(broker, account, { capacity: 1 }, async (f) => {
    await terminal(f, { reason: "S" }, person, previousRevision);
    f.routeTo(agent);
    const before = await f.read();
    assert.deepEqual(await f.call(agent, "submit", "full"), reply("full", "V"));
    assert.deepEqual(await f.read(), before);
  });
  const checkpointHeadBytes = 5313;
  await scenario(broker, account, { capacity: 2, maxHeadBytes: checkpointHeadBytes }, async (f) => {
    const original = await f.register(person, previousRevision);
    const before = await f.read();
    const row = before.head.registrations[original.key];
    assert(row);
    const room = checkpointHeadBytes - Buffer.byteLength(JSON.stringify(before.head)) - 1024 - revision.length;
    assert(room > 0);
    f.routeTo(agent);
    assert.deepEqual(await f.call(agent, "submit", "byte-full", undefined, revision, "x".repeat(Math.min(room, checkpointHeadBytes))), reply("byte-full", "V"));
    assert.deepEqual(await f.read(), before);
    f.routeTo(person);
    const payload = { kind: "stop", phase: "projected", reason: "S", at: before.head.now, predecessor: before.position + 1, revision, ceiling: decisionCap };
    assert.deepEqual(await decide(f, original, await pin(f)), { kind: "stopped", reason: "S", terminal: payload, application: reply(originalId, "S") });
    assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head,
      registrations: { ...before.head.registrations, [original.key]: { ...row, terminal: payload } } } });
  });
}

async function handoff(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await scenario(broker, account, { evidence: { projectTarget: () => ({ visibility: "absent" }) } }, async (f) => {
    f.loseTerminalAck(false);
    const original = await f.register();
    f.beforeHandoff(f.restoreHistory);
    const before = await f.read();
    assert.deepEqual(await decide(f, original, await pin(f)), { kind: "unresolved", application: reply(originalId, "U") });
    const after = { position: before.position + 2, head: { ...before.head, lastTime: before.head.now,
      registrations: { [original.key]: { ...before.head.registrations[original.key], terminal: { kind: "stop", reason: "F",
        phase: "failed-target", at: before.head.now, predecessor: before.position + 1, revision } } } } };
    assert.deepEqual(await f.read(), after);
    assert.deepEqual(f.relinquished, [original.attempt]);
    assert.deepEqual(await f.call(person, "observe", "late-f"), reply("late-f", "F"));
    assert.deepEqual(await f.read(), after);
  });
  for (const change of ["none", "delete", "replace", "unreadable"] as const) {
    let readable = true;
    await scenario(broker, account, { policy: { rules: [rule("01"), rule("02")] },
      evidence: { delegationFacts: () => deniedDelegation, readRule: () => readable } }, async (f) => {
      let handoffHead: Awaited<ReturnType<Fixture["read"]>> | undefined;
      f.beforeHandoff(async () => {
        if (change === "delete") await f.editPolicyHere({ revision: nextRevision, rules: [rule("02")] });
        if (change === "replace") await f.editPolicyHere({ rules: [rule("01", { incarnation: "replacement" }), rule("02")] });
        if (change === "unreadable") readable = false;
        handoffHead = await f.read();
      });
      const expect = change === "none" ? blocked("01") : reply(originalId, "U");
      const selected = await terminal(f, { reason: "B", blocker: { id: "01", incarnation: "rule-01" }, application: expect }, person, revision, undefined,
        () => handoffHead);
      assert(handoffHead);
      const policyEdit = change === "delete" ? { revision: nextRevision, rules: [rule("02")] }
        : change === "replace" ? { rules: [rule("01", { incarnation: "replacement" }), rule("02")] } : undefined;
      assert.deepEqual(handoffHead, policyEdit ? { position: selected.position + 1, head: { ...selected.head,
        policy: { ...selected.head.policy as object, ...policyEdit } } } : selected);
      const before = await f.read();
      assert.deepEqual(await f.call(person, "observe", "block-observe"), change === "none" ? blocked("01", "block-observe") : reply("block-observe", "U"));
      assert.deepEqual(await f.read(), before);
    });
  }
  for (const visibility of ["absent", "unknown"] as const) {
    await scenario(broker, account, { evidence: { effectiveTags: () => false } }, async (f) => {
      f.beforeHandoff(() => { f.setVisibility(visibility); });
      await terminal(f, { reason: "P", application: silent });
      const before = await f.read();
      assert.deepEqual(await f.call(person, "observe", "projection"), reply("projection", visibility === "absent" ? "F" : "U"));
      assert.deepEqual(await f.read(), before);
    });
  }
  await scenario(broker, account, { evidence: { effectiveTags: () => false, decisionVisibility: () => "unknown" } }, async (f) => {
    await terminal(f, { reason: "P", application: silent });
    const before = await f.read();
    f.beforeHandoff(() => { f.setVisibility("absent"); });
    assert.deepEqual(await f.call(person, "observe", "historical-decision"), reply("historical-decision", "U"));
    assert.deepEqual(await f.read(), before);
  });
  for (const scope of [true, false, null]) {
    await scenario(broker, account, { policy: { assignments: [assignment("team:eng", person)] }, evidence: {
      reportScope: () => ({ registration: true, decision: true, current: scope }),
    } }, async (f) => {
      await terminal(f, { unchanged: true, application: unchanged(originalId, scope === true) });
      const before = await f.read();
      assert.deepEqual(await f.call(person, "observe", "equal"), unchanged("equal", scope === true));
      assert.deepEqual(await f.read(), before);
    });
  }
  await scenario(broker, account, { evidence: { delegationFacts: () => deniedDelegation } }, async (f) => {
    await terminal(f, { reason: "B", blocker: { id: "01", incarnation: "rule-01" } });
    const before = await f.read();
    assert.deepEqual(await f.call(person, "observe", "mismatch", undefined, previousRevision), reply("mismatch", "C"));
    for (const visibility of ["absent", "unknown"] as const) {
      f.setVisibility(visibility);
      f.projections.length = 0;
      const response = await f.call(person, "observe", "invisible", undefined, previousRevision, "other");
      assert.deepEqual(response, reply("invisible", visibility === "absent" ? "F" : "U"));
      assert.deepEqual(f.projections, ["entry:other:cap-1"]);
    }
    f.setVisibility("visible");
    f.routeTo(agent);
    assert.deepEqual(await f.call(person, "observe", "unsafe"), silent);
    assert.deepEqual(await f.read(), before);
    await f.editFixtureHead((head) => ({ ...head, members: { [memberKey]: "interval-2" } }));
    f.routeTo(person);
    const readmitted = await f.read();
    const refused = await f.call(person, "observe", "readmitted");
    assert.deepEqual(refused, reply("readmitted", "D"));
    assertRefusedClause(refused, "D");
    assert.deepEqual(await f.read(), readmitted);
  });
}

export const g2Cells = [
  ["R25 first-use form generation: changed fences, unreadable refuses", checkedFormGeneration],
  ["03 FormBeforeTarget", formBeforeTarget], ["04 TargetProjection", targetProjection],
  ["05 EffectiveTags", effectiveTags], ["06 ExactStale", exactStale], ["07 NewKeyQuota", newKeyQuota],
  ["08 SameKey (WORKING RULE)", sameKey], ["09 BaseSupport", baseSupport], ["10 Takeover (WORKING RULE)", takeover],
  ["11 BlockerOrder", blockerOrder], ["12 AllConsulting", allConsulting], ["26 DecisionAck", decisionAck],
  ["28 IncompleteInventoryIsK: an unseen blocker never answers R while rule inventory or parsing is incomplete", incompleteInventoryIsK],
  ["29 StoreRecordKinds: person and endpoint rows and agent writers spelled { kind, id } are readable, and the Save writes a row the store parses", storeRecordKindsAreReadable],
  ["30a LegacyAgentUid: a stored row whose agent actor is { kind, agentUid } is unreadable, so the edit is refused K", legacyAgentUidRowIsUnreadable],
  ["30b LegacyAgentUid near miss: the same row spelled { kind, id } reads and reaches G4", currentAgentRowIsReadable],
  ["27 Handoff (OWNER CHOICE L2: A at cap interface; WORKING RULE interval)", handoff],
] as const;
