/** Values-only cells for the dormant cut comparison. Every case carries its control. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  accessInput, addAgent, addPerson, addRule, agent, agentId, channelId, channelPattern,
  emptyFixture, person, standing, type Fixture,
} from "./_access-lowering-fixture.js";
import {
  compareSnapshots, cutEffect,
  type CutComparisonFacts, type CutEffectInput, type CutEffectResult, type CutRecords,
} from "../src/cut-agent-effect.js";
import type { AccessAction, AccessCall, AccessInstance, AccessRule, AccessTarget } from "../src/access-evaluator.js";
import type { Ck } from "./_access-history-live.js";

type Cell = (name: string, body: (ck: Ck) => Promise<void> | void) => Promise<void>;
const CHANNEL_ALL: AccessTarget = { kind: "channel", pattern: ">" };

function records(f: Fixture): CutRecords {
  const input = accessInput(f, []);
  return {
    rules: [...input.rules],
    assignments: [...input.assignments],
    people: [...input.people],
    agents: [...input.agents],
    grants: [...input.grants],
    pluginChannelsEnabled: input.pluginChannelsEnabled,
    instances: [],
  };
}

const actorMap = (f: Fixture): ReadonlyMap<string, readonly string[]> => new Map(
  f.people.map(item => [item.key, f.agents.filter(agent => agent.owner === item.key && agent.active).map(agent => agent.agentUid)]),
);

function facts(f: Fixture): CutComparisonFacts {
  return {
    boundEndpoints: [],
    ownerActors: actorMap(f),
  };
}

function forbid(f: Fixture, owner: string, target: string, action: AccessAction, which: AccessRule["which"]): AccessRule {
  addRule(f, { who: agentId(target), action, which, effect: "may-not", author: person(owner), authorOwner: owner, reach: "space" });
  const rule = f.rules[f.rules.length - 1];
  if (rule === undefined) throw new Error("the fixture added no rule");
  return rule;
}

function effect(f: Fixture, owner: string, target: string, action: AccessAction, which: AccessRule["which"]): CutEffectResult {
  const before = records(f);
  const rule = forbid(f, owner, target, action, which);
  f.rules.pop();
  const input: CutEffectInput = { ...before, ...facts(f), rule };
  return cutEffect(input);
}

function resultEffect(result: CutEffectResult): Extract<CutEffectResult, { kind: "effect" }> {
  if (result.kind !== "effect") throw new Error(`expected effect, got ${result.kind}`);
  return result;
}

function world(): { f: Fixture; owner: string; target: string; child: string; other: string } {
  const f = emptyFixture();
  const owner = addPerson(f, true), target = addAgent(f, owner), child = addAgent(f, owner, [target]), other = addAgent(f, owner);
  standing(f, agent(target), "read", CHANNEL_ALL);
  standing(f, agent(child), "read", CHANNEL_ALL);
  standing(f, agent(target), "post", CHANNEL_ALL);
  standing(f, agent(child), "post", CHANNEL_ALL);
  standing(f, agent(target), "tags", CHANNEL_ALL);
  standing(f, agent(child), "tags", CHANNEL_ALL);
  const accessTarget: AccessTarget = { kind: "agent", id: other };
  standing(f, agent(target), "access", accessTarget);
  standing(f, agent(child), "access", accessTarget);
  return { f, owner, target, child, other };
}

function cellB1(ck: Ck): void {
  const w = world();
  for (const [action, which, read] of [
    ["read", channelPattern("work.>"), true], ["post", channelPattern("work.>"), false],
    ["tags", channelPattern("work.>"), false], ["access", agentId(w.other), false],
  ] as const) {
    const result = resultEffect(effect(w.f, w.owner, w.target, action, which));
    const changed = result.principals.map(item => item.principal.kind === "agent" ? item.principal.agentUid : item.principal.id);
    ck.eq(`${action}: T and its child change, not the outside agent`, changed, [w.target, w.child]);
    const change = action === "tags" || action === "access" ? "decision-only" : "narrowed";
    ck.eq(`${action}: flags`, result.principals.map(item => [item.change, item.readNarrowed]), [[change, read], [change, read]]);
  }
}

function cellB2(ck: Ck): void {
  const w = world();
  const outside = addAgent(w.f, w.owner);
  const miss = resultEffect(effect(w.f, w.owner, outside, "tags", channelId("none")));
  ck.eq("a cut that touches nobody reports no change", miss, { kind: "effect", changed: false, principals: [] });
  const before = records(w.f), same = { ...before, rules: [...before.rules] };
  ck.eq("identical records are unchanged", compareSnapshots(before, same, facts(w.f)), { kind: "effect", changed: false, principals: [] });
  const secret = resultEffect(effect(w.f, w.owner, w.target, "read", channelId("work.secret")));
  ck.ok("an exact deny below a wide row is found", secret.changed && secret.principals.some(item => item.principal.kind === "agent" && item.principal.agentUid === w.target));
  const tf = emptyFixture(), to = addPerson(tf), tx = addAgent(tf, to);
  standing(tf, agent(tx), "tags", { kind: "channel", pattern: "lab.>" });
  const tags = resultEffect(effect(tf, to, tx, "tags", channelPattern("lab.>")));
  ck.eq("a tags-only loss is decision-only and has no channel row", tags.principals.map(item => [item.change, item.lists.read.patterns]), [["decision-only", []]]);
  const access = resultEffect(effect(w.f, w.owner, w.target, "access", agentId(w.other)));
  ck.ok("an access loss that removes a read supplier is read-narrowed only when rows are lost", access.principals.every(item => item.readNarrowed === false));
}

function cellB2b(ck: Ck): void {
  const f = emptyFixture(true), owner = addPerson(f), target = addAgent(f, owner);
  standing(f, agent(target), "read", { kind: "channel", pattern: "ext.linear.>" });
  standing(f, agent(target), "read", { kind: "channel", pattern: ">" });
  const plugin = resultEffect(effect(f, owner, target, "read", channelPattern("ext.linear.>")));
  const changedPlugin = plugin.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === target);
  ck.eq("plugin loss is narrowed while chat stays", plugin.principals.map(item => item.change), ["narrowed"]);
  ck.ok("the plugin cut leaves the chat pattern", changedPlugin?.lists.read.patterns.includes(">") === true);
  const control = compareSnapshots(records(f), records(f), facts(f));
  ck.eq("control: no rail loss is unchanged", control, { kind: "effect", changed: false, principals: [] });
  ck.ok("the plugin loss is read-narrowed", changedPlugin?.readNarrowed === true);

  const calls = emptyFixture(), co = addPerson(calls), cx = addAgent(calls, co);
  const endpoint: readonly [string, string] = ["jobs", co];
  const one = "a".repeat(26), two = "b".repeat(26);
  const instances: AccessInstance[] = [one, two].map(instanceId => ({ endpoint, instanceId, commands: ["run"] }));
  for (const instanceId of [one, two]) {
    const action: AccessCall = { call: ["run"], endpoint, instanceId };
    standing(calls, agent(cx), action, { kind: "endpoint", id: endpoint });
  }
  const callBefore: CutRecords = { ...records(calls), instances };
  const callAction: AccessCall = { call: ["run"], endpoint, instanceId: one };
  const callRule = forbid(calls, co, cx, callAction, { kind: "endpoint", id: endpoint });
  const callAfter: CutRecords = { ...callBefore, rules: [...callBefore.rules, callRule] };
  const call = resultEffect(compareSnapshots(callBefore, callAfter, {
    boundEndpoints: [endpoint], ownerActors: actorMap(calls),
  }));
  const changedCall = call.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === cx);
  const forms = changedCall?.lists.requestRows.map(row => [row.form, row.instanceId ?? "class"]);
  ck.eq("one instance row is lost while the class forms and other instance stay", forms, [["all", "class"], ["inst", two], ["one", "class"]]);

  const events = emptyFixture(), eo = addPerson(events), ex = addAgent(events, eo);
  const ea = addAgent(events, eo), eb = addAgent(events, eo);
  standing(events, agent(ex), "read", { kind: "channel", pattern: `events.${eo}.*` });
  const future = resultEffect(effect(events, eo, ex, "read", channelId(`events.${eo}.future`)));
  const changedEvent = future.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === ex);
  ck.eq("an unrecorded actor cut keeps the event actors", changedEvent?.lists.eventActors, [ex, ea, eb]);
  ck.ok("and replaces the wide own-event row with per-actor rows", changedEvent?.lists.ownEventRows.every(row => row !== `events.${eo}.*`) === true);
}

function cellB3(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), target = addAgent(f, owner), x = addAgent(f, owner);
  standing(f, agent(target), "read", { kind: "channel", pattern: "work.>" });
  addRule(f, { who: agentId(x), action: "read", which: channelPattern("work.>"), effect: "may", author: agent(target), authorOwner: owner });
  const cut = resultEffect(effect(f, owner, target, "read", channelPattern("work.>")));
  ck.ok("a principal supplied only through T changes", cut.principals.some(item => item.principal.kind === "agent" && item.principal.agentUid === x));
  standing(f, agent(x), "read", { kind: "channel", pattern: "work.>" });
  const sourced = resultEffect(effect(f, owner, target, "read", channelPattern("work.>")));
  ck.ok("a second source leaves X unchanged", !sourced.principals.some(item => item.principal.kind === "agent" && item.principal.agentUid === x));
  ck.ok("T still changes", sourced.principals.some(item => item.principal.kind === "agent" && item.principal.agentUid === target));

  const endpoint: readonly [string, string] = ["jobs", owner], instanceId = "c".repeat(26);
  const action: AccessCall = { call: ["run"], endpoint, instanceId };
  standing(f, agent(target), action, { kind: "endpoint", id: endpoint });
  addRule(f, { who: agentId(x), action, which: { kind: "endpoint", id: endpoint }, effect: "may", author: agent(target), authorOwner: owner });
  const withCall: CutRecords = { ...records(f), instances: [{ endpoint, instanceId, commands: ["run"] }] };
  const rule = forbid(f, owner, target, "access", agentId(x));
  const callLoss = resultEffect(compareSnapshots(
    withCall,
    { ...withCall, rules: [...withCall.rules, rule] },
    { boundEndpoints: [endpoint], ownerActors: actorMap(f) },
  ));
  ck.ok("an access cut on T over X removes X's request rows", callLoss.principals.some(item =>
    item.principal.kind === "agent" && item.principal.agentUid === x && item.lists.requestRows.length === 0));
}

function cellB4(ck: Ck): void {
  const w = world();
  for (const pattern of [">", "work.*", "work.>"] as const) {
    const result = resultEffect(effect(w.f, w.owner, w.target, "read", channelPattern(pattern)));
    ck.ok(`${pattern}: denies as a set narrow`, result.changed);
  }
  const control = compareSnapshots(records(w.f), records(w.f), facts(w.f));
  ck.eq("control: equal deny sets are unchanged", control, { kind: "effect", changed: false, principals: [] });
}

function wideningPair(): { before: CutRecords; after: CutRecords; facts: CutComparisonFacts; target: string } {
  const f = emptyFixture(), owner = addPerson(f), target = addAgent(f, owner);
  standing(f, agent(target), "read", { kind: "channel", pattern: "team.a.1" });
  const before = records(f);
  standing(f, agent(target), "read", { kind: "channel", pattern: "team.>" });
  return { before, after: records(f), facts: facts(f), target };
}

function cellB5(ck: Ck): void {
  const w = wideningPair();
  const refused = compareSnapshots(w.before, w.after, w.facts);
  ck.ok("a newly appearing wide row is refused", refused.kind === "refused" && refused.finding.item.includes("channel"));
  ck.eq("control: the wide row unchanged passes", compareSnapshots(w.after, w.after, w.facts), { kind: "effect", changed: false, principals: [] });
}

function cellB6(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), target = addAgent(f, owner), a = addAgent(f, owner), b = addAgent(f, owner);
  standing(f, agent(target), "read", { kind: "channel", pattern: `events.${owner}.*` });
  const one = resultEffect(effect(f, owner, target, "read", channelId(`events.${owner}.${a}`)));
  const changedOne = one.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === target);
  ck.ok("one event actor is removed", changedOne?.lists.eventActors.includes(a) === false);
  ck.ok("the other owner's actor remains", changedOne?.lists.eventActors.includes(b) === true);
  const all = resultEffect(effect(f, owner, target, "read", channelPattern(`events.${owner}.*`)));
  const changedAll = all.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === target);
  ck.eq("the owner-wide cut leaves no actor", changedAll?.lists.eventActors, []);
}

function cellB7(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), foreign = addPerson(f), target = addAgent(f, owner);
  const name = `events.${foreign}.bot`;
  standing(f, agent(target), "read", { kind: "channel", id: name });
  const loss = resultEffect(effect(f, owner, target, "read", channelId(name)));
  const changed = loss.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === target);
  ck.ok("the exact foreign payload row is lost with its chat source", changed?.lists.foreignPayloadRows.length === 0);
  ck.eq("control: no cut keeps the payload row", compareSnapshots(records(f), records(f), facts(f)), { kind: "effect", changed: false, principals: [] });
}

const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${i}.>`);

function cellB8(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), target = addAgent(f, owner);
  for (const pattern of many(257)) standing(f, agent(target), "read", { kind: "channel", pattern });
  const over = compareSnapshots(records(f), records(f), facts(f));
  ck.ok("over-limit at both sides is unsupported", over.kind === "unsupported" && over.side === "both together");
  ck.ok("unsupported carries the not-narrowing reply", over.kind === "unsupported" && over.reply.error.code === "internal");
  f.grants.pop();
  ck.eq("one pattern fewer completes", compareSnapshots(records(f), records(f), facts(f)), { kind: "effect", changed: false, principals: [] });
  const missingActors = { ...facts(f), ownerActors: new Map<string, readonly string[]>() };
  ck.ok("a missing actor entry is unreadable", compareSnapshots(records(f), records(f), missingActors).kind === "refused");
  const complete = records(f);
  const noInstances: CutRecords = {
    rules: complete.rules,
    assignments: complete.assignments,
    people: complete.people,
    agents: complete.agents,
    grants: complete.grants,
    pluginChannelsEnabled: complete.pluginChannelsEnabled,
  };
  ck.ok("a missing instance list is unreadable", compareSnapshots(noInstances, noInstances, facts(f)).kind === "refused");
  ck.ok("empty actor and instance lists are readable", compareSnapshots(records(f), records(f), facts(f)).kind === "effect");

  const under = records(f);
  f.grants.push({ source: "standing", principal: agent(target), action: "read", which: { kind: "channel", pattern: "extra.>" } });
  const above = records(f);
  const left = compareSnapshots(above, under, facts(f)), right = compareSnapshots(under, above, facts(f));
  ck.ok("over-limit at R names R", left.kind === "unsupported" && left.side === "R");
  ck.ok("over-limit at R' names R'", right.kind === "unsupported" && right.side === "R'");

  const joined = emptyFixture(), jo = addPerson(joined), jx = addAgent(joined, jo);
  const crossing = (n: number): string[] => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => j === i ? "a" : "*").join("."));
  for (const pattern of crossing(9).slice(0, 4)) standing(joined, agent(jx), "read", { kind: "channel", pattern });
  const joinedBefore = records(joined);
  joined.grants.length = 0;
  for (const pattern of crossing(9).slice(4)) standing(joined, agent(jx), "read", { kind: "channel", pattern });
  const joinedAfter = records(joined);
  const joinedResult = compareSnapshots(joinedBefore, joinedAfter, facts(joined));
  ck.ok("only the joined closure can be over-limit", joinedResult.kind === "unsupported" && joinedResult.side === "both together");

  const tagLimit = emptyFixture(), tao = addPerson(tagLimit), tax = addAgent(tagLimit, tao);
  for (const pattern of many(257)) standing(tagLimit, agent(tax), "tags", { kind: "channel", pattern });
  const tags = compareSnapshots(records(tagLimit), records(tagLimit), facts(tagLimit));
  ck.ok("the tags closure has the same limit", tags.kind === "unsupported" && tags.action === "tags");
}

function cellB9(ck: Ck): void {
  const w = wideningPair();
  const gained = compareSnapshots(w.before, w.after, w.facts);
  ck.ok("an added may-equivalent grant fails narrowing", gained.kind === "refused" && gained.finding.check === "narrowing");
  const removed = compareSnapshots(w.after, w.before, w.facts);
  ck.ok("a grant removed without a cause fails exactness", removed.kind === "refused" && removed.finding.check === "exactness");
  ck.eq("control: restoring the cause gives no change", compareSnapshots(w.before, w.before, w.facts), { kind: "effect", changed: false, principals: [] });
  ck.eq("control: restoring the wider state gives no change", compareSnapshots(w.after, w.after, w.facts), { kind: "effect", changed: false, principals: [] });
}

function cellB10(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f);
  const agents = Array.from({ length: 20 }, () => addAgent(f, owner));
  for (const uid of agents) standing(f, agent(uid), "read", { kind: "channel", pattern: "work.>" });
  let observed = 0;
  const observedRecords: CutRecords = { ...records(f), observe: () => { observed++; } };
  const result = compareSnapshots(observedRecords, observedRecords, facts(f));
  ck.ok("the many-principal comparison completes", result.kind === "effect");
  ck.ok("fixpoints are memoized per action and object rather than rerun for every decision", observed < agents.length * agents.length);
}

function cellB11(ck: Ck): void {
  const w = world(), before = records(w.f);
  const shuffled: CutRecords = { ...before, people: [...before.people].reverse(), agents: [...before.agents].reverse(), grants: [...before.grants].reverse() };
  const original = JSON.stringify(before);
  ck.eq("shuffled records compare the same", compareSnapshots(before, shuffled, facts(w.f)), { kind: "effect", changed: false, principals: [] });
  ck.eq("the input is not changed", JSON.stringify(before), original);
}

function cellB12(ck: Ck): void {
  const root = join(import.meta.dirname, "..");
  const source = join(root, "src");
  const imports = readdirSync(source).filter(name => name.endsWith(".ts") && name !== "cut-agent-effect.ts")
    .filter(name => readFileSync(join(source, name), "utf8").includes("cut-agent-effect"));
  ck.eq("no shipped source imports the dormant module", imports, []);
  ck.ok("the package index does not name it", !readFileSync(join(source, "index.ts"), "utf8").includes("cut-agent-effect"));
}

export async function cutEffectCells(cell: Cell): Promise<void> {
  await cell("B1 ordinary read, post, tags and access cuts", cellB1);
  await cell("B2 changed principals and decision-only changes", cellB2);
  await cell("B2b rails and forms compared as separate sets", cellB2b);
  await cell("B3 cap losses follow suppliers", cellB3);
  await cell("B4 denies are compared as sets", cellB4);
  await cell("B5 a new wide row is refused", cellB5);
  await cell("B6 event channel cuts replace the wide row", cellB6);
  await cell("B7 a foreign payload loss follows its exact source", cellB7);
  await cell("B8 limits and unreadable snapshots are distinct", cellB8);
  await cell("B9 arbitrary snapshots need a narrowing cause", cellB9);
  await cell("B10 decisions share fixpoints", cellB10);
  await cell("B11 record order and input mutation", cellB11);
  await cell("B12 the effect module stays dormant", cellB12);
}
