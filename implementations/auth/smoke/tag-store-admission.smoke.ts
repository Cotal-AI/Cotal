// SPEC.md at fba886cdc0, section 15.2 (lines 9480-9644) write admission and refusals, plus the
// informative deployment settings of 15.1 (lines 9443-9445). Every refusal cell compares records,
// version and audit sequence before and after.
import assert from "node:assert/strict";
import { createSuite } from "@cotal-ai/smoke-kit";
import { loadTagSettings } from "../src/tag-store-settings.js";
import {
  admit, agent, alice, blue, bob, carol, chan, empty, gone, ofAgent, ofEndpoint, ofPerson, person, red, refusedAndUnchanged,
  refusedWith, row, snapshot, storeOf, stored, unlinked, world, type Blocker, type Caller, type Request, type World,
} from "./_tag-store-admission.js";

const suite = createSuite();
const dave = "u_dddddddddddddddddddddddddd";
const carolAgent = "ag_gggggggggggggggggggggggggg";
const daveAgent = "ag_hhhhhhhhhhhhhhhhhhhhhhhhhh";
const build = chan("build");
const add = (object: Request["object"], tag: string, caller: Caller, extra: object = {}) => ({ op: "add" as const, object, tag, caller, ...extra });
const blocker = (id: string, readable: boolean): Blocker => ({ id, delegation: false, readable });

async function cell(name: string, run: () => Promise<void>) {
  try { await run(); suite.check(name, true); }
  catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
}

async function memberAddsOnOwnAgent() {
  const out = stored(await admit(empty(), add(ofAgent(red), "team:red", person(bob), { at: 7000 })));
  assert.deepEqual(out.store.assignments, [row(ofAgent(red), "team:red", bob, person(bob), 7000)]);
  assert.equal(out.store.version, 1);
  assert.deepEqual(out.entries.map(e => e.op), ["write"]);
}

async function agentOwnerComesFromIdentityRecord() {
  const out = stored(await admit(empty(), add(build, "env:a", agent(red), { at: 7000, owner: carol })));
  assert.deepEqual(out.store.assignments, [row(build, "env:a", bob, agent(red), 7000)],
    "writerOwner is the identity record owner; a caller-supplied owner is ignored");
}

async function callerWithoutTagsRefused() {
  const w = world({ holdsTags: () => false });
  const error = await refusedAndUnchanged(empty(), add(build, "env:a", person(bob)), ["15.2"], w);
  assert.equal(error.code, "permission-denied");
}

async function unlinkedAgentWriterRefused() {
  await refusedAndUnchanged(empty(), add(build, "env:a", agent(unlinked)), ["15.1"]);
  await refusedAndUnchanged(empty(), add(build, "env:a", agent("ag_zzzzzzzzzzzzzzzzzzzzzzzzzz")), ["15.1"]);
}

async function exactObjectsMustExist() {
  await refusedAndUnchanged(empty(), add(ofAgent("ag_ffffffffffffffffffffffffff"), "t:a", person(bob)), ["15.1"]);
  await refusedAndUnchanged(empty(), add(ofEndpoint("nope", bob), "t:a", person(bob)), ["15.1"]);
  await refusedAndUnchanged(empty(), add(ofPerson(dave), "t:a", person(alice)), ["15.1"]);
  stored(await admit(empty(), add(ofPerson(carol), "t:a", person(alice))));
  stored(await admit(empty(), add(ofEndpoint("linear", bob), "t:a", person(bob))));
}

async function revokedAgentIsNoNewReference() {
  await refusedAndUnchanged(empty(), add(ofAgent(gone), "team:red", person(bob)), ["15.1"]);
  const kept = storeOf(row(ofAgent(gone), "team:red", bob, person(bob)));
  const out = stored(await admit(kept, { op: "remove", object: ofAgent(gone), tag: "team:red", caller: person(alice), owner: bob }));
  assert.deepEqual(out.store.assignments, [], "a space owner removes the retained assignment on a retired agent");
}

async function absentChannelStillTaggable() {
  const out = stored(await admit(empty(), add(chan("Gone.channel-1"), "env:a", person(bob))));
  assert.equal(out.store.assignments.length, 1);
  await refusedAndUnchanged(empty(), add(chan("bad..name"), "env:a", person(bob)), ["15.1"]);
  await refusedAndUnchanged(empty(), add(chan("a.*"), "env:a", person(bob)), ["15.1"]);
}

async function templateKindRefused() {
  await refusedAndUnchanged(empty(), add({ kind: "template", id: "x" }, "t:a", person(alice)), ["15.1"]);
}

async function invalidTagNotNormalized() {
  for (const tag of ["Env:A", " env:a", "env:a:b", "env:*", "a".repeat(65)]) {
    await refusedAndUnchanged(empty(), add(build, tag, person(bob)), ["15.1"]);
  }
}

async function removalNamesOneFullKey() {
  const mine = row(build, "env:a", bob, person(bob)), theirs = row(build, "env:a", alice, person(alice)), other = row(build, "env:b", bob, person(bob));
  const out = stored(await admit(storeOf(mine, theirs, other), { op: "remove", object: build, tag: "env:a", caller: person(bob), owner: bob }));
  assert.deepEqual(out.store.assignments, [theirs, other], "only (kind, id, tag, writerOwner) is removed");
  assert.deepEqual(out.entries.map(e => e.op), ["remove"]);
}

async function removalAuthority() {
  const w = world({ members: { [alice]: "active", [bob]: "active", [dave]: "active" } });
  const held = storeOf(row(build, "env:a", bob, person(bob)));
  const remove = (caller: Caller) => ({ op: "remove" as const, object: build, tag: "env:a", caller, owner: bob });
  await refusedAndUnchanged(held, remove(person(dave)), ["15.2"], w);
  stored(await admit(held, remove(person(bob)), w));
  stored(await admit(held, remove(agent(red)), w));
  stored(await admit(held, remove(person(alice)), w));
  const agentRow = storeOf(row(ofAgent(red), "t:a", dave, person(dave)));
  await refusedAndUnchanged(agentRow, { ...remove(person(dave)), object: ofAgent(red), tag: "t:a", owner: dave }, ["15.2"], world({ holdsTags: c => c.kind === "agent" }));
  stored(await admit(agentRow, { op: "remove", object: ofAgent(red), tag: "t:a", caller: person(bob), owner: dave }, w));
}

async function unreadableBlockerNamesNoRule() {
  const w = world({ rulesReading: () => [blocker("ab".repeat(16), false)] });
  const error = await refusedAndUnchanged(empty(), add(build, "env:a", person(bob)), ["15.2"], w);
  assert.equal(error.code, "permission-denied");
  assert.deepEqual(error.details.filter(d => d.kind === "ai.cotal.access.tag-edit-rule"), []);
  assert.match(error.message, /rule .*cannot see/i);
  assert.match(error.message, /space owner/i);
  assert.doesNotMatch(JSON.stringify(error), /ab{16}/, "no unreadable rule id appears anywhere");
}

async function readableBlockerIsNamed() {
  const w = world({ rulesReading: () => [blocker("22".repeat(16), true)] });
  const error = await refusedAndUnchanged(empty(), add(build, "env:a", person(bob)), ["15.2"], w);
  assert.equal(error.code, "permission-denied");
  assert.ok(error.message.includes("22".repeat(16)));
  assert.deepEqual(error.details.filter(d => d.kind === "ai.cotal.access.tag-edit-rule"), [{ kind: "ai.cotal.access.tag-edit-rule", ruleId: "22".repeat(16) }]);
  assert.doesNotMatch(error.message, /selector|effect|author|may-not/i, "no selectors, action, effect or author");
}

async function mixedBlockersNameOnlyReadable() {
  const w = world({ rulesReading: () => [blocker("11".repeat(16), false), blocker("33".repeat(16), true), blocker("44".repeat(16), false)] });
  const error = await refusedAndUnchanged(empty(), add(build, "env:a", person(bob)), ["15.2"], w);
  const named = error.details.filter(d => d.kind === "ai.cotal.access.tag-edit-rule");
  assert.deepEqual(named, [{ kind: "ai.cotal.access.tag-edit-rule", ruleId: "33".repeat(16) }]);
  assert.doesNotMatch(JSON.stringify(error), /1{32}|4{32}/);
}

async function ruleWithDelegationDoesNotBlock() {
  const w = world({ rulesReading: () => [{ id: "55".repeat(16), delegation: true, readable: true }] });
  stored(await admit(empty(), add(build, "env:a", person(bob)), w));
}

async function quotaRefusalNamed() {
  const full = storeOf(...Array.from({ length: 64 }, (_, i) => row(ofAgent(red), `n:${i}`, bob, i % 2 ? person(bob) : agent(red))));
  await refusedAndUnchanged(full, add(ofAgent(red), "n:extra", agent(red)), ["15.1"]);
  stored(await admit(full, add(ofAgent(red), "n:extra", person(alice))));
}

async function retiredWriterReplacementIsChecked() {
  const old = row(build, "env:a", bob, agent(gone), 1000);
  const out = stored(await admit(storeOf(old), add(build, "env:a", agent(red), { at: 7000 })));
  assert.deepEqual(out.store.assignments, [row(build, "env:a", bob, agent(red), 1000)]);
  assert.deepEqual(out.entries.map(e => e.op), ["write"], "the replacement is audited");
  const w = world({ rulesReading: () => [blocker("66".repeat(16), true)] });
  await refusedAndUnchanged(storeOf(old), add(build, "env:a", agent(red)), ["15.2"], w);
  assert.equal((await admit(storeOf(row(build, "env:a", bob, agent(blue), 1000)), add(build, "env:a", agent(red)))).status, "unchanged",
    "a live recorded writer is not replaced");
}

async function unchangedWriteStoresNothing() {
  const held = storeOf(row(build, "env:a", bob, person(bob)));
  const before = snapshot(held);
  assert.deepEqual(await admit(held, add(build, "env:a", person(bob))), { status: "unchanged" });
  assert.deepEqual(await admit(held, { op: "remove", object: build, tag: "env:zzz", caller: person(bob), owner: bob }), { status: "unchanged" });
  assert.equal(snapshot(held), before);
}

async function setIsAllOrNothing() {
  const held = storeOf(row(build, "env:a", bob, person(bob)), row(build, "env:b", bob, person(bob)), row(build, "env:a", alice, person(alice)));
  const calls: string[] = [];
  const w = world({ rulesReading: (_o, tag) => { calls.push(tag); return tag === "env:b" ? [blocker("77".repeat(16), true)] : []; } });
  await refusedAndUnchanged(held, { op: "set", object: build, tag: "env:c", caller: person(bob) }, ["15.2"], w);
  assert.deepEqual([...new Set(calls)].sort(), ["env:a", "env:b", "env:c"], "each removal and the add are checked");
  const out = stored(await admit(held, { op: "set", object: build, tag: "env:c", caller: person(bob) }));
  assert.deepEqual(out.entries.map(e => e.op), ["remove", "remove", "write"]);
  assert.equal(out.store.auditSeq, held.auditSeq + 3);
  assert.ok(out.store.assignments.some(a => a.writerOwner === alice && a.tag === "env:a"), "another owner's assignment is untouched");
}

async function settingsValueList() {
  const w = world({ settings: { values: { env: ["prod", "dev"] }, oneValue: [] } });
  stored(await admit(empty(), add(build, "env:prod", person(bob)), w));
  await refusedAndUnchanged(empty(), add(build, "env:staging", person(bob)), ["15.1"], w);
  stored(await admit(empty(), add(build, "env", person(bob)), w));
  stored(await admit(empty(), add(build, "team:anything", person(bob)), w));
}

async function settingsOneValueCategory() {
  const w = world({ settings: { values: {}, oneValue: ["tier"] } });
  const held = storeOf(row(build, "tier:gold", bob, person(bob)));
  await refusedAndUnchanged(held, add(build, "tier:silver", person(bob)), ["15.1"], w);
  const out = stored(await admit(held, { op: "set", object: build, tag: "tier:silver", caller: person(bob) }, w));
  assert.deepEqual(out.store.assignments.map(a => a.tag), ["tier:silver"]);
  assert.equal((await admit(held, add(build, "tier:gold", person(bob)), w)).status, "unchanged");
  stored(await admit(held, add(chan("other"), "tier:silver", person(bob)), w));
}

async function settingsOneValueAcrossOwners() {
  const w = world({ settings: { values: {}, oneValue: ["tier"] } });
  const held = storeOf(row(build, "tier:gold", alice, person(alice)));
  await refusedAndUnchanged(held, add(build, "tier:silver", person(bob)), ["15.1"], w);
}

async function settingsDoNotRewriteHistory() {
  const w = world({ settings: { values: { env: ["prod"] }, oneValue: ["tier"] } });
  const held = storeOf(row(build, "env:legacy", bob, person(bob)), row(build, "tier:a", bob, person(bob)), row(build, "tier:b", alice, person(alice)));
  const out = stored(await admit(held, { op: "remove", object: build, tag: "env:legacy", caller: person(bob), owner: bob }, w));
  assert.equal(out.store.assignments.length, 2, "removing an off-list value is allowed");
  assert.equal((await admit(held, add(build, "tier:a", person(bob)), w)).status, "unchanged", "an existing assignment stays and repeats as unchanged");
}

async function settingsCheckedWithRuleEdit() {
  const w = world({ settings: { values: { env: ["prod"] }, oneValue: [] }, rulesReading: () => [blocker("88".repeat(16), true)] });
  const error = refusedWith(await admit(empty(), add(build, "env:staging", person(bob)), w), ["15.1", "15.2"]);
  assert.equal(error.details.filter(d => d.kind === "ai.cotal.access.refused").length, 2, "one entry for each refusing subsection");
}

async function agentOfRetiredOwnerHoldsNothing() {
  const known = world();
  const w = world({ agents: { ...known.agents,
    [carolAgent]: { owner: carol, state: "active", linked: true }, [daveAgent]: { owner: dave, state: "active", linked: true } } });
  for (const caller of [agent(carolAgent), agent(daveAgent)]) {
    await refusedAndUnchanged(empty(), add(build, "env:a", caller), ["15.2"], w);
    await refusedAndUnchanged(empty(), { op: "set", object: build, tag: "env:a", caller }, ["15.2"], w);
    await refusedAndUnchanged(empty(), { op: "remove", object: build, tag: "env:a", caller }, ["15.2"], w);
  }
  stored(await admit(empty(), add(build, "env:a", agent(red)), w));
}

async function controllerGrantFollowsTheTable() {
  const w = world({ members: { [alice]: "active", [bob]: "active", [dave]: "active", [carol]: "ended" } });
  const remove = (object: Request["object"], tag: string, caller: Caller, owner: string) => ({ op: "remove" as const, object, tag, caller, owner });
  for (const object of [ofPerson(bob), ofEndpoint("linear", bob)]) {
    const held = storeOf(row(object, "t:a", dave, person(dave)));
    await refusedAndUnchanged(held, remove(object, "t:a", agent(red), dave), ["15.2"], w);
    stored(await admit(held, remove(object, "t:a", person(bob), dave), w));
    stored(await admit(held, remove(object, "t:a", person(alice), dave), w));
    stored(await admit(storeOf(row(object, "t:b", bob, person(bob))), remove(object, "t:b", agent(red), bob), w));
  }
  const onAgent = storeOf(row(ofAgent(red), "t:a", dave, person(dave)));
  stored(await admit(onAgent, remove(ofAgent(red), "t:a", agent(red), dave), w));
}

async function retiredObjectKeepsOnlyControllerAndSpaceOwnerRemoval() {
  const w = world({ members: { [alice]: "active", [bob]: "active", [dave]: "active", [carol]: "ended" } });
  const remove = (object: Request["object"], tag: string, caller: Caller) => ({ op: "remove" as const, object, tag, caller, owner: dave });
  const onAgent = storeOf(row(ofAgent(gone), "team:red", dave, person(dave)));
  const onPerson = storeOf(row(ofPerson(carol), "t:a", dave, person(dave)));
  await refusedAndUnchanged(onAgent, remove(ofAgent(gone), "team:red", person(dave)), ["15.1"], w);
  await refusedAndUnchanged(onPerson, remove(ofPerson(carol), "t:a", person(dave)), ["15.1"], w);
  stored(await admit(onAgent, remove(ofAgent(gone), "team:red", person(bob)), w));
  stored(await admit(onAgent, remove(ofAgent(gone), "team:red", agent(red)), w));
  stored(await admit(onAgent, remove(ofAgent(gone), "team:red", person(alice)), w));
  stored(await admit(onPerson, remove(ofPerson(carol), "t:a", person(alice)), w));
}

const endedMemberWorld = () => world({ members: { [alice]: "active", [bob]: "active", [dave]: "active", [carol]: "ended" } });

async function addOnAnEndedMember() {
  await refusedAndUnchanged(empty(), add(ofPerson(carol), "t:a", person(dave)), ["15.1"], endedMemberWorld());
}

async function setOnAnEndedMember() {
  await refusedAndUnchanged(empty(), { op: "set", object: ofPerson(carol), tag: "t:a", caller: person(dave) }, ["15.1"], endedMemberWorld());
}

async function removeOnAnObjectTheCallerCannotSee() {
  const w = world({ members: { [alice]: "active", [bob]: "active", [dave]: "active", [carol]: "ended" } });
  const remove = (object: Request["object"], caller: Caller) => ({ op: "remove" as const, object, tag: "t:a", caller });
  const missing = await refusedAndUnchanged(empty(), remove(ofAgent("ag_ffffffffffffffffffffffffff"), person(dave)), ["15.1"], w);
  const hidden = await refusedAndUnchanged(empty(), remove(ofAgent(gone), person(dave)), ["15.1"], w);
  assert.deepEqual([hidden.code, hidden.message, hidden.details], [missing.code, missing.message, missing.details],
    "a hidden object and a missing one get the same refusal");
  await refusedAndUnchanged(empty(), remove(ofAgent("ag_ffffffffffffffffffffffffff"), person(alice)), ["15.1"], w);
  await refusedAndUnchanged(empty(), remove(ofPerson(dave), person(alice)), ["15.1"], world());
  await refusedAndUnchanged(empty(), remove(ofEndpoint("nope", bob), person(bob)), ["15.1"], w);
  for (const [object, caller] of [[ofAgent(red), person(bob)], [ofAgent(gone), person(bob)], [chan("Gone.channel-1"), person(dave)],
    [ofEndpoint("linear", bob), person(bob)]] as const) {
    assert.deepEqual(await admit(empty(), remove(object, caller), w), { status: "unchanged" }, "an absent assignment on a visible object");
  }
}

const settingsOf = (config?: unknown): World["settings"] => {
  const loaded = loadTagSettings(config);
  return { values: Object.fromEntries(Object.entries(loaded.values).map(([category, list]) => [category, [...list]])), oneValue: [...loaded.oneValue] };
};

async function settingsLoadRefusesUnknownCategories() {
  for (const bad of [{ unknown: 1 }, { values: { Bad: ["a"] } }, { values: { "a:b": ["c"] } }, { values: { env: [] } },
    { values: { env: ["a", "a"] } }, { oneValue: ["Bad"] }, { oneValue: ["tier", "tier"] }]) {
    assert.throws(() => loadTagSettings(bad), Error, JSON.stringify(bad));
  }
  for (const config of [undefined, {}]) assert.deepEqual(settingsOf(config), { values: {}, oneValue: [] }, "an empty config restricts nothing");
  stored(await admit(storeOf(row(build, "tier:a", bob, person(bob))), add(build, "tier:b", person(bob)), world({ settings: settingsOf({}) })));
  const w = world({ settings: settingsOf({ values: { env: ["prod"] }, oneValue: ["tier"] }) });
  stored(await admit(empty(), add(build, "env:prod", person(bob)), w));
  await refusedAndUnchanged(empty(), add(build, "env:staging", person(bob)), ["15.1"], w);
}

for (const [name, run] of [
  ["A1 a member adds a tag to an agent they own; the record, version and one audit entry commit together", memberAddsOnOwnAgent],
  ["A2 an agent writer's owner comes from its identity record, not from the request", agentOwnerComesFromIdentityRecord],
  ["A3 a caller without tags is refused (15.2) and the store is unchanged", callerWithoutTagsRefused],
  ["A4 an agent without a linked identity cannot write", unlinkedAgentWriterRefused],
  ["A5 exact agent, endpoint and person references must exist; an ended member is still a person object", exactObjectsMustExist],
  ["A6 a revoked agent ID is no new reference, and its retained assignment can still be removed by a space owner", revokedAgentIsNoNewReference],
  ["A7 a valid channel name with no channel is taggable; malformed names are refused, not sanitized", absentChannelStillTaggable],
  ["A8 the template kind is refused", templateKindRefused],
  ["A9 invalid tag spellings are refused, never normalized, with the store unchanged", invalidTagNotNormalized],
  ["A10 removal names one full key and leaves other owners' and other tags' rows", removalNamesOneFullKey],
  ["A11 only the assigning owner, the controller or a space owner may remove; others are refused unchanged", removalAuthority],
  ["A12 a blocking rule the editor cannot read: permission-denied, no rule id, ask-a-space-owner text", unreadableBlockerNamesNoRule],
  ["A13 a blocking rule the editor can read is named in the message and in the tag-edit-rule detail only", readableBlockerIsNamed],
  ["A14 with readable and unreadable blockers only a readable one is named", mixedBlockersNameOnlyReadable],
  ["A15 a rule whose delegation check passes does not block the edit", ruleWithDelegationDoesNotBlock],
  ["A16 the 64-assignment quota refuses at 15.1, counted per owner, with the store unchanged", quotaRefusalNamed],
  ["A17 a retired writer's assignment is replaced under the same rule check, audited, addedAt kept", retiredWriterReplacementIsChecked],
  ["A18 a write that changes nothing stores nothing", unchangedWriteStoresNothing],
  ["A19 a set checks each removal and the add against one policy view and stores all or nothing", setIsAllOrNothing],
  ["S1 a fixed value list refuses an off-list value and leaves bare names and other categories alone", settingsValueList],
  ["S2 a one-value category refuses a second value on the object, set swaps it, other objects are free", settingsOneValueCategory],
  ["S3 a one-value category counts values of every owner on the object", settingsOneValueAcrossOwners],
  ["S4 settings change only admission: existing off-list rows stay, repeat as unchanged and can be removed", settingsDoNotRewriteHistory],
  ["S5 a write refused by a setting and by a rule carries both clause entries", settingsCheckedWithRuleEdit],
  ["A20 an agent whose owner is not an active member holds no tags: add, set and remove are refused (15.2)", agentOfRetiredOwnerHoldsNothing],
  ["A21 the person and endpoint controller is that person or proved owner, never an agent acting for its owner", controllerGrantFollowsTheTable],
  ["A22 on a retired object only its controller and a space owner may remove, not the assigning owner", retiredObjectKeepsOnlyControllerAndSpaceOwnerRemoval],
  ["A22a an add on an ended member the caller cannot see is the 15.1 refusal of a missing one", addOnAnEndedMember],
  ["A22b a set on an ended member the caller cannot see is the 15.1 refusal of a missing one", setOnAnEndedMember],
  ["A23 a remove on an object the caller cannot see is the 15.1 refusal of a missing one; unchanged only on a visible object", removeOnAnObjectTheCallerCannotSee],
  ["S6 an unknown category refuses to load, an empty config restricts nothing, and a loaded config gates a write", settingsLoadRefusesUnknownCategories],
] as const) await cell(name, run);

const count = suite.passed() + suite.failed();
if (count !== 31) suite.check(`cell count: ran ${count}, expected 31`, false);
suite.finish();
