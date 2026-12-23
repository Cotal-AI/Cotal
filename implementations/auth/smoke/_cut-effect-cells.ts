/** Values-only cells for the dormant cut comparison. Every case carries its control. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { epJournalGrantRow, epRequestGrantRows, permissionsFor, subjectPatternCovers, type EpCaller } from "@cotal-ai/core";
import {
  accessInput, addAgent, addPerson, addRule, agent, agentId, channelId, channelPattern,
  emptyFixture, person, standing, type Fixture,
} from "./_access-lowering-fixture.js";
import {
  compareSnapshots, cutEffect,
  type CutComparisonFacts, type CutEffectInput, type CutEffectResult, type CutRecords, type CutRequestRows,
} from "../src/cut-agent-effect.js";
import type { AccessAction, AccessCall, AccessRule, AccessTarget } from "../src/access-evaluator.js";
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

const emptyRequestRows = (f: Fixture): ReadonlyMap<string, { readonly allow: readonly []; readonly deny: readonly [] }> => new Map(
  [...f.people.map(item => `person:${JSON.stringify(item.key)}`), ...f.agents.map(item => `agent:${JSON.stringify(item.agentUid)}`)]
    .map(key => [key, { allow: [], deny: [] }]),
);

function facts(f: Fixture): CutComparisonFacts {
  return {
    boundEndpoints: [],
    ownerActors: actorMap(f),
    requestRows: { before: emptyRequestRows(f), after: emptyRequestRows(f) },
  };
}

const principalKey = (uid: string): string => `agent:${JSON.stringify(uid)}`;

function withRequestRows(f: Fixture, uid: string, before: CutRequestRows, after: CutRequestRows): CutComparisonFacts {
  const base = emptyRequestRows(f);
  return {
    boundEndpoints: [],
    ownerActors: actorMap(f),
    requestRows: { before: new Map(base).set(principalKey(uid), before), after: new Map(base).set(principalKey(uid), after) },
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

  const events = emptyFixture(), eo = addPerson(events), ex = addAgent(events, eo);
  const ea = addAgent(events, eo), eb = addAgent(events, eo);
  standing(events, agent(ex), "read", { kind: "channel", pattern: `events.${eo}.*` });
  const future = resultEffect(effect(events, eo, ex, "read", channelId(`events.${eo}.future`)));
  const changedEvent = future.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === ex);
  ck.eq("an unrecorded actor cut keeps the event actors", changedEvent?.lists.eventActors, [ex, ea, eb]);
  ck.ok("and replaces the wide own-event row with per-actor rows", changedEvent?.lists.ownEventRows.every(row => row !== `events.${eo}.*`) === true);
}

type BuiltRows = {
  readonly one: string;
  readonly all: string;
  readonly inst1: string;
  readonly inst2: string;
  readonly journal: string;
};

function builtRows(space: string, caller: EpCaller, endpoint: string, one: string, two: string): BuiltRows {
  const row = (rows: readonly string[], label: string): string => {
    const first = rows[0];
    if (first === undefined) throw new Error(`the builder emitted no ${label} row`);
    return first;
  };
  return {
    one: row(epRequestGrantRows(space, { endpoint, command: "run", routes: ["one"] }, caller), "one"),
    all: row(epRequestGrantRows(space, { endpoint, command: "run", routes: ["all"] }, caller), "all"),
    inst1: row(epRequestGrantRows(space, { endpoint, command: "run", routes: [], instanceId: one }, caller), "first instance"),
    inst2: row(epRequestGrantRows(space, { endpoint, command: "run", routes: [], instanceId: two }, caller), "second instance"),
    journal: epJournalGrantRow(space, { endpoint, command: "run" }, caller),
  };
}

function lowerRequestRows(space: string, owner: string, caller: EpCaller, allow: readonly string[], instanceId: string,
  endpoint = "jobs", command = "run"): CutRequestRows {
  const principal = { owner, actor: caller.actor, connId: "conn0123456789abcdef", lifecycleUid: caller.uid };
  const permissions = permissionsFor("agent", space, principal, {
    lifecycleUid: caller.uid,
    endpointCapabilities: [{ endpoint: "other", command: "keep" }],
    callForbids: [{ endpoint, instanceId, commands: [command] }],
  });
  const lowered = permissions.pub;
  const rawDeny: unknown = typeof lowered === "object" && lowered !== null ? Reflect.get(lowered, "deny") : undefined;
  const deny = Array.isArray(rawDeny) && rawDeny.every((item): item is string => typeof item === "string") ? rawDeny : [];
  const kept = allow.filter(subject => !deny.some(pattern => subjectPatternCovers(pattern, subject)));
  return { allow: kept.map(subject => ({ subject })), deny };
}

function cellB2c(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), x = addAgent(f, owner);
  const endpoint: readonly [string, string] = ["jobs", owner];
  const one = "a".repeat(26), two = "b".repeat(26), caller: EpCaller = { owner, actor: "caller", uid: "c".repeat(26) };
  const rows = builtRows("cut", caller, endpoint[0], one, two);
  const all = [rows.one, rows.all, rows.inst1, rows.inst2, rows.journal];
  const base = records(f);
  const none: CutRequestRows = { allow: all.map(subject => ({ subject })), deny: [] };
  const onlyInst2: CutRequestRows = { allow: [rows.one, rows.all, rows.inst2, rows.journal].map(subject => ({ subject })), deny: [] };
  const call1: AccessCall = { call: ["run"], endpoint, instanceId: one };
  const call2: AccessCall = { call: ["run"], endpoint, instanceId: two };
  const instances = [{ endpoint, instanceId: one, commands: ["run"] }, { endpoint, instanceId: two, commands: ["run"] }];
  const t = addAgent(f, owner), other = addAgent(f, owner);
  standing(f, agent(t), call1, { kind: "endpoint", id: endpoint });
  addRule(f, { who: agentId(x), action: call1, which: { kind: "endpoint", id: endpoint }, effect: "may", author: agent(t), authorOwner: owner });
  standing(f, agent(other), call2, { kind: "endpoint", id: endpoint });
  addRule(f, { who: agentId(x), action: call2, which: { kind: "endpoint", id: endpoint }, effect: "may", author: agent(other), authorOwner: owner });
  const beforeWithCalls: CutRecords = { ...records(f), instances };
  const cutRule = forbid(f, owner, t, "access", agentId(x));
  f.rules.pop();
  const afterWithCut: CutRecords = { ...beforeWithCalls, rules: [...beforeWithCalls.rules, cutRule] };
  const beforeCalls: CutRequestRows = {
    allow: [
      { subject: rows.one }, { subject: rows.all }, { subject: rows.inst1, call: call1 },
      { subject: rows.inst2, call: call2 }, { subject: rows.journal },
    ],
    deny: [],
  };
  const afterCalls: CutRequestRows = {
    allow: [
      { subject: rows.one }, { subject: rows.all }, { subject: rows.inst2, call: call2 },
      { subject: rows.journal },
    ],
    deny: [],
  };
  const instanceFacts = withRequestRows(f, x, beforeCalls, afterCalls);
  const tRows: CutRequestRows = { allow: [{ subject: rows.inst1, call: call1 }], deny: [] };
  const factsWithT: CutComparisonFacts = { ...instanceFacts, requestRows: {
    before: new Map(instanceFacts.requestRows.before).set(principalKey(t), tRows),
    after: new Map(instanceFacts.requestRows.after).set(principalKey(t), { allow: [], deny: [] }),
  } };
  const instanceLoss = resultEffect(compareSnapshots(beforeWithCalls, afterWithCut, factsWithT));
  ck.eq("an instance row can be lost while class and journal rows stay", instanceLoss.principals[0]?.change, "narrowed");
  ck.eq("control: equal supplied rows are unchanged",
    compareSnapshots(beforeWithCalls, beforeWithCalls, { ...factsWithT, requestRows: {
      before: factsWithT.requestRows.before, after: factsWithT.requestRows.before,
    } }),
    { kind: "effect", changed: false, principals: [] });

  const forbidden = lowerRequestRows("cut", owner, caller, all, one);
  const forbidLoss = resultEffect(compareSnapshots(base, base, withRequestRows(f, x, none, forbidden)));
  ck.eq("a call forbid takes class, journal and the named instance and leaves the other instance",
    forbidLoss.principals[0]?.lists.requestRows.allow.map(row => row.subject), [rows.inst2]);

  const absent = [rows.one, rows.all, rows.journal];
  const absentBefore: CutRequestRows = { allow: absent.map(subject => ({ subject })), deny: [] };
  const absentAfter = lowerRequestRows("cut", owner, caller, absent, one);
  const absentInstance = resultEffect(compareSnapshots(base, base, withRequestRows(f, x, absentBefore, absentAfter)));
  ck.eq("a forbid on an unregistered instance still removes class and journal rows", absentInstance.principals[0]?.change, "narrowed");

  const describe = epRequestGrantRows("cut", { endpoint: "registry", command: "describe", routes: ["one"] }, caller)[0];
  if (describe === undefined) throw new Error("the builder emitted no describe row");
  const describeWide = describe.replace(".registry.describe.", ".*.describe.");
  const loweredDescribe = lowerRequestRows("cut", owner, caller, [describeWide], one, "registry", "describe");
  const describeDeny: CutRequestRows = { allow: [{ subject: describeWide }], deny: loweredDescribe.deny };
  ck.ok("the describe deny comes from shipped lowering", loweredDescribe.deny.some(deny => subjectPatternCovers(deny, describe)));
  const describeLoss = resultEffect(compareSnapshots(base, base, withRequestRows(f, x, { allow: [{ subject: describeWide }], deny: [] }, describeDeny)));
  ck.eq("a wide describe allow plus a new deny is narrowed", describeLoss.principals[0]?.change, "narrowed");

  for (const subject of [rows.one, rows.all, rows.inst1, rows.journal]) {
    const after: CutRequestRows = { allow: all.map(item => ({ subject: item })), deny: [subject] };
    const result = resultEffect(compareSnapshots(base, base, withRequestRows(f, x, none, after)));
    ck.eq(`a deny on ${subject.split(".").slice(2, 5).join(".")} loses only its form`, result.principals[0]?.change, "narrowed");
  }

  const lostMinted = compareSnapshots(base, base, withRequestRows(f, x, none, { allow: onlyInst2.allow, deny: [] }));
  ck.ok("a lost minted row without a deny is refused", lostMinted.kind === "refused" && lostMinted.finding.check === "exactness");
  const gained = compareSnapshots(base, base, withRequestRows(f, x, onlyInst2, none));
  ck.ok("a new request row is refused", gained.kind === "refused" && gained.finding.check === "narrowing");
  const missingDeny = compareSnapshots(base, base, withRequestRows(f, x, { allow: none.allow, deny: [rows.one] }, none));
  ck.ok("a removed deny under a retained allow is refused", missingDeny.kind === "refused" && missingDeny.finding.check === "narrowing");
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
  f.rules.pop();
  const caller: EpCaller = { owner, actor: "caller", uid: "d".repeat(26) };
  const [subject] = epRequestGrantRows("cut", { endpoint: endpoint[0], command: "run", routes: [], instanceId }, caller);
  if (subject === undefined) throw new Error("the request builder emitted no instance row");
  const beforeRequest: CutRequestRows = { allow: [{ subject, call: action }], deny: [] };
  const afterRequest: CutRequestRows = { allow: [], deny: [] };
  const requestFacts = withRequestRows(f, x, beforeRequest, afterRequest);
  const callLoss = resultEffect(compareSnapshots(
    withCall,
    { ...withCall, rules: [...withCall.rules, rule] },
    { ...requestFacts, boundEndpoints: [endpoint] },
  ));
  ck.ok("an access cut on T over X removes its supplied request row", callLoss.principals.some(item =>
    item.principal.kind === "agent" && item.principal.agentUid === x && item.lists.requestRows.allow.length === 0));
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
  const noRequestBefore = facts(f);
  const missingBefore: CutComparisonFacts = { ...noRequestBefore, requestRows: { ...noRequestBefore.requestRows, before: new Map() } };
  ck.ok("missing request rows at R are unreadable R", compareSnapshots(records(f), records(f), missingBefore).kind === "refused");
  const missingAfter: CutComparisonFacts = { ...noRequestBefore, requestRows: { ...noRequestBefore.requestRows, after: new Map() } };
  const unavailableAfter = compareSnapshots(records(f), records(f), missingAfter);
  ck.ok("missing request rows only at R' are not-narrowing", unavailableAfter.kind === "refused" && unavailableAfter.reply.error.code === "internal");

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
  await cell("B2c supplied request rows are compared by form and deny", cellB2c);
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
