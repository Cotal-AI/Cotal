/** Values-only cells for the dormant cut comparison. Every case carries its control. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { epDescribeAllGrantRow, epGoalProgressGrantRow, epJournalGrantRow, epRequestGrantRows, permissionsFor, subjectPatternCovers, type EpCaller } from "@cotal-ai/core";
import {
  accessInput, addAgent, addPerson, addRule, agent, agentId, channelId, channelPattern,
  compileInput, completeRows, emptyFixture, launch, person, personId, standing, type Fixture,
} from "./_access-lowering-fixture.js";
import {
  compareSnapshots, cutEffect,
  type CutComparisonFacts, type CutEffectInput, type CutEffectResult, type CutRecords, type CutRequestRows,
} from "../src/cut-agent-effect.js";
import { compileChannelRows, type AccessAction, type AccessCall, type AccessRule, type AccessTarget } from "../src/access-evaluator.js";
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
  f.people.map(item => [item.key, f.agents.filter(agent => agent.owner === item.key && agent.active).map((_agent, i) => `actor_${i}`)]),
);

const emptyRequestRows = (f: Fixture): ReadonlyMap<string, CutRequestRows> => new Map(
  [...f.people.map(item => `person:${JSON.stringify(item.key)}`), ...f.agents.map(item => `agent:${JSON.stringify(item.agentUid)}`)]
    .map(key => [key, { allow: [], deny: [] }]),
);

function facts(f: Fixture): CutComparisonFacts {
  return {
    boundEndpoints: [],
    ownerActors: actorMap(f),
    suppliedRows: { before: emptyRequestRows(f), after: emptyRequestRows(f) },
    eventReadRows: { before: emptyRequestRows(f), after: emptyRequestRows(f) },
  };
}

const principalKey = (uid: string): string => `agent:${JSON.stringify(uid)}`;

function withRequestRows(f: Fixture, uid: string, before: CutRequestRows, after: CutRequestRows): CutComparisonFacts {
  const base = emptyRequestRows(f);
  return {
    boundEndpoints: [],
    ownerActors: actorMap(f),
    suppliedRows: { before: new Map(base).set(principalKey(uid), before), after: new Map(base).set(principalKey(uid), after) },
    eventReadRows: { before: base, after: base },
  };
}

function withEventRows(f: Fixture, uid: string, before: CutRequestRows, after: CutRequestRows): CutComparisonFacts {
  const out = facts(f), base = emptyRequestRows(f);
  return {
    ...out,
    eventReadRows: { before: new Map(base).set(principalKey(uid), before), after: new Map(base).set(principalKey(uid), after) },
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

/** Each changed principal with its two flags, in the order the comparison gives. */
const changes = (result: Extract<CutEffectResult, { kind: "effect" }>): (readonly [string, string, boolean])[] =>
  result.principals.map(item => [item.principal.kind === "agent" ? item.principal.agentUid : item.principal.id, item.change, item.readNarrowed]);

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
    const changed = result.principals.map(item =>
      item.principal.kind === "agent" ? item.principal.agentUid : item.principal.id);
    ck.eq(`${action}: T and its child change, not the outside agent`, changed, [w.target, w.child].sort());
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
  ck.eq("an exact deny below a wide row is found for T and its child", changes(secret),
    [[w.target, "narrowed", true], [w.child, "narrowed", true]].sort());
  const tf = emptyFixture(), to = addPerson(tf), tx = addAgent(tf, to);
  standing(tf, agent(tx), "tags", { kind: "channel", pattern: "lab.>" });
  const tags = resultEffect(effect(tf, to, tx, "tags", channelPattern("lab.>")));
  ck.eq("a tags-only loss is decision-only and has no channel row", tags.principals.map(item => [item.change, item.lists.read.patterns]), [["decision-only", []]]);
  ck.eq("the same lab cut on a principal without the grant lists nobody",
    effect(tf, to, addAgent(tf, to), "tags", channelPattern("lab.>")), { kind: "effect", changed: false, principals: [] });
  const af = emptyFixture(), ao = addPerson(af), at = addAgent(af, ao), ax = addAgent(af, ao);
  standing(af, person(ao), "read", { kind: "channel", pattern: "work.>" });
  standing(af, agent(at), "read", { kind: "channel", pattern: "work.>" });
  standing(af, agent(at), "access", { kind: "agent", id: ax });
  addRule(af, { who: agentId(ax), action: "read", which: channelPattern("work.>"), effect: "may", author: agent(at), authorOwner: ao });
  const accessRead = resultEffect(effect(af, ao, at, "access", agentId(ax)));
  ck.eq("an access cut that takes X's read row makes X read-narrowed and T decision-only", changes(accessRead),
    [[at, "decision-only", false], [ax, "narrowed", true]].sort());
  const overlap = emptyFixture(), oo = addPerson(overlap), ox = addAgent(overlap, oo), oy = addAgent(overlap, oo);
  standing(overlap, agent(oy), "read", { kind: "channel", pattern: "team.>" });
  forbid(overlap, oo, oy, "read", channelId("team.secret"));
  const untouched = effect(overlap, oo, ox, "read", channelId("none"));
  ck.eq("an untouched overlapping allow and deny do not make a principal changed", resultEffect(untouched).principals, []);
  const redundantBefore = records(overlap);
  standing(overlap, agent(oy), "read", { kind: "channel", id: "team.open" });
  ck.eq("a redundant covered row coming or going changes nothing",
    compareSnapshots(redundantBefore, records(overlap), facts(overlap)), { kind: "effect", changed: false, principals: [] });
  const source = emptyFixture(), so = addPerson(source), sx = addAgent(source, so);
  standing(source, person(so), "read", { kind: "channel", id: "same" });
  standing(source, agent(sx), "read", { kind: "channel", id: "same" });
  const sourceBefore = records(source);
  source.grants.pop();
  addRule(source, { who: agentId(sx), action: "read", which: channelId("same"), effect: "may", author: person(so), authorOwner: so });
  ck.eq("a decision allowed by another source is unchanged",
    compareSnapshots(sourceBefore, records(source), facts(source)), { kind: "effect", changed: false, principals: [] });
  const lab = emptyFixture(), lo = addPerson(lab), lx = addAgent(lab, lo), ly = addAgent(lab, lo);
  standing(lab, agent(lx), "tags", { kind: "channel", pattern: "lab.>" });
  const labCut = resultEffect(effect(lab, lo, lx, "tags", channelPattern("lab.>")));
  ck.ok("the lab cut lists the holder and not the principal without the grant", labCut.principals.some(item =>
    item.principal.kind === "agent" && item.principal.agentUid === lx) && !labCut.principals.some(item =>
    item.principal.kind === "agent" && item.principal.agentUid === ly));
  const patterns = emptyFixture(), po = addPerson(patterns), px = addAgent(patterns, po);
  standing(patterns, agent(px), "read", { kind: "channel", pattern: "team.*" });
  const narrow = records(patterns);
  standing(patterns, agent(px), "read", { kind: "channel", pattern: "team.>" });
  const wider = compareSnapshots(narrow, records(patterns), facts(patterns));
  ck.ok("a new wider pattern covering unrecorded names is refused as narrowing",
    wider.kind === "refused" && wider.finding.check === "narrowing" && wider.finding.action === "read");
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
  addAgent(events, eo); addAgent(events, eo);
  standing(events, agent(ex), "read", { kind: "channel", pattern: `events.${eo}.*` });
  const future = resultEffect(effect(events, eo, ex, "read", channelId(`events.${eo}.future`)));
  const changedEvent = future.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === ex);
  ck.eq("an unrecorded actor cut keeps the event actors", changedEvent?.lists.eventActors, ["actor_0", "actor_1", "actor_2"]);
  ck.eq("and replaces the wide own-event row with exact per-actor rows", changedEvent?.lists.ownEventRows,
    ["actor_0", "actor_1", "actor_2"].map(actor => `events.${eo}.${actor}`));
  const crowd: CutComparisonFacts = { ...facts(events), ownerActors: new Map([[eo, Array.from({ length: 300 }, (_, i) => `actor_${i}`)]]) };
  const rule = forbid(events, eo, ex, "read", channelId(`events.${eo}.future`));
  events.rules.pop();
  ck.eq("per-actor rows are names, so an owner with more actors than the pattern limit is compared",
    resultEffect(cutEffect({ ...records(events), ...crowd, rule })).principals.map(item => [item.change, item.readNarrowed, item.lists.ownEventRows.length]),
    [["narrowed", true, 300]]);
  ck.eq("control: no event loss leaves the wide row unchanged",
    compareSnapshots(records(events), records(events), facts(events)), { kind: "effect", changed: false, principals: [] });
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
  return { allow: kept.map(subject => ({ subject, suppliers: ["capability"] })), deny };
}

function cellB2c(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), x = addAgent(f, owner);
  const endpoint: readonly [string, string] = ["jobs", owner];
  const one = "a".repeat(26), two = "b".repeat(26), caller: EpCaller = { owner, actor: "caller", uid: "c".repeat(26) };
  const rows = builtRows("cut", caller, endpoint[0], one, two);
  const all = [rows.one, rows.all, rows.inst1, rows.inst2, rows.journal];
  const none: CutRequestRows = { allow: all.map(subject => ({ subject, suppliers: ["capability"] })), deny: [] };
  const onlyInst2: CutRequestRows = { allow: [rows.one, rows.all, rows.inst2, rows.journal].map(subject => ({ subject, suppliers: ["capability"] })), deny: [] };
  const call1: AccessCall = { call: ["run"], endpoint, instanceId: one };
  const call2: AccessCall = { call: ["run"], endpoint, instanceId: two };
  standing(f, person(owner), call1, { kind: "endpoint", id: endpoint });
  standing(f, person(owner), call2, { kind: "endpoint", id: endpoint });
  standing(f, person(owner), "access", { kind: "agent", id: x });
  const instances = [{ endpoint, instanceId: one, commands: ["run"] }, { endpoint, instanceId: two, commands: ["run"] }];
  const t = addAgent(f, owner), other = addAgent(f, owner);
  standing(f, agent(t), call1, { kind: "endpoint", id: endpoint });
  addRule(f, { who: agentId(x), action: call1, which: { kind: "endpoint", id: endpoint }, effect: "may", author: agent(t), authorOwner: owner });
  standing(f, agent(other), call2, { kind: "endpoint", id: endpoint });
  addRule(f, { who: agentId(x), action: call2, which: { kind: "endpoint", id: endpoint }, effect: "may", author: agent(other), authorOwner: owner });
  const base = records(f);
  const beforeWithCalls: CutRecords = { ...records(f), instances };
  const cutRule = forbid(f, owner, t, "access", agentId(x));
  f.rules.pop();
  const afterWithCut: CutRecords = { ...beforeWithCalls, rules: [...beforeWithCalls.rules, cutRule] };
  const beforeCalls: CutRequestRows = {
    allow: [
      { subject: rows.one, suppliers: ["capability"] }, { subject: rows.all, suppliers: ["capability"] },
      { subject: rows.inst1, suppliers: [call1] }, { subject: rows.inst2, suppliers: [call2] },
      { subject: rows.journal, suppliers: ["capability"] },
    ],
    deny: [],
  };
  const afterCalls: CutRequestRows = {
    allow: [
      { subject: rows.one, suppliers: ["capability"] }, { subject: rows.all, suppliers: ["capability"] },
      { subject: rows.inst2, suppliers: [call2] }, { subject: rows.journal, suppliers: ["capability"] },
    ],
    deny: [],
  };
  const instanceFacts: CutComparisonFacts = { ...withRequestRows(f, x, beforeCalls, afterCalls), boundEndpoints: [endpoint] };
  const tRows: CutRequestRows = { allow: [{ subject: rows.inst1, suppliers: [call1] }], deny: [] };
  const otherRows: CutRequestRows = { allow: [{ subject: rows.inst2, suppliers: [call2] }], deny: [] };
  const withAuthors = (map: ReadonlyMap<string, CutRequestRows>): ReadonlyMap<string, CutRequestRows> =>
    new Map(map).set(principalKey(t), tRows).set(principalKey(other), otherRows);
  const factsWithT: CutComparisonFacts = { ...instanceFacts, suppliedRows: {
    before: withAuthors(instanceFacts.suppliedRows.before), after: withAuthors(instanceFacts.suppliedRows.after),
  } };
  const instanceLoss = resultEffect(compareSnapshots(beforeWithCalls, afterWithCut, factsWithT));
  const instanceX = instanceLoss.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === x);
  ck.eq("an instance row can be lost while class and journal rows stay",
    [instanceX?.change, instanceX?.lists.requestRows.allow.map(row => row.subject)],
    ["narrowed", [rows.all, rows.inst2, rows.journal, rows.one].sort()]);
  ck.eq("control: equal supplied rows are unchanged",
    compareSnapshots(beforeWithCalls, beforeWithCalls, { ...factsWithT, suppliedRows: {
      before: factsWithT.suppliedRows.before, after: factsWithT.suppliedRows.before,
    } }),
    { kind: "effect", changed: false, principals: [] });

  const forbidden = lowerRequestRows("cut", owner, caller, all, one);
  const forbidLoss = resultEffect(compareSnapshots(base, base, { ...withRequestRows(f, x, none, forbidden), boundEndpoints: [endpoint] }));
  ck.eq("a call forbid takes class, journal and the named instance and leaves the other instance",
    forbidLoss.principals[0]?.lists.requestRows.allow.map(row => row.subject), [rows.inst2]);

  const absent = [rows.one, rows.all, rows.journal];
  const absentBefore: CutRequestRows = { allow: absent.map(subject => ({ subject, suppliers: ["capability"] })), deny: [] };
  const absentAfter = lowerRequestRows("cut", owner, caller, absent, one);
  const absentInstance = resultEffect(compareSnapshots(
    base, base, withRequestRows(f, x, absentBefore, absentAfter),
  ));
  ck.eq("a forbid on an unregistered instance still removes class and journal rows", absentInstance.principals[0]?.change, "narrowed");

  const describeWide = epDescribeAllGrantRow("cut", caller);
  const describe = epRequestGrantRows("cut", { endpoint: "registry", command: "describe", routes: ["one"] }, caller)[0];
  if (describe === undefined) throw new Error("the builder emitted no describe row");
  const loweredDescribe = lowerRequestRows("cut", owner, caller, [describeWide], one, "registry", "describe");
  const describeDeny: CutRequestRows = {
    allow: [{ subject: describeWide, suppliers: ["capability"] }], deny: loweredDescribe.deny,
  };
  ck.ok("the describe deny comes from shipped lowering", loweredDescribe.deny.some(deny => subjectPatternCovers(deny, describe)));
  const describeLoss = resultEffect(compareSnapshots(base, base, withRequestRows(f, x,
    { allow: [{ subject: describeWide, suppliers: ["capability"] }], deny: [] }, describeDeny)));
  ck.eq("a wide describe allow plus a new deny is narrowed", describeLoss.principals[0]?.change, "narrowed");

  for (const subject of [rows.one, rows.all, rows.inst1, rows.journal]) {
    const after: CutRequestRows = {
      allow: all.map(item => ({ subject: item, suppliers: ["capability"] })), deny: [subject],
    };
    const result = resultEffect(compareSnapshots(base, base, withRequestRows(f, x, none, after)));
    ck.eq(`a deny on ${subject.split(".").slice(2, 5).join(".")} loses only its form`, result.principals[0]?.change, "narrowed");
    const omitted: CutRequestRows = { allow: none.allow.filter(row => row.subject !== subject), deny: [subject] };
    ck.eq("control: omitting the denied allow changes no effective subject",
      compareSnapshots(base, base, withRequestRows(f, x, after, omitted)), { kind: "effect", changed: false, principals: [] });
  }

  const lostMinted = compareSnapshots(base, base, withRequestRows(f, x, none, { allow: onlyInst2.allow, deny: [] }));
  ck.ok("a lost minted row without a deny is refused", lostMinted.kind === "refused" && lostMinted.finding.check === "exactness");
  const gained = compareSnapshots(base, base, withRequestRows(f, x, onlyInst2, none));
  ck.ok("a new request row is refused", gained.kind === "refused" && gained.finding.check === "narrowing");
  const missingDeny = compareSnapshots(base, base, withRequestRows(f, x, { allow: none.allow, deny: [rows.one] }, none));
  ck.ok("a removed deny under a retained allow is refused", missingDeny.kind === "refused" && missingDeny.finding.check === "narrowing");
}

function cellB2d(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), x = addAgent(f, owner);
  const t = addAgent(f, owner), other = addAgent(f, owner);
  const endpoint: readonly [string, string] = ["manager", owner], one = "e".repeat(26);
  const spawn: AccessCall = { call: ["spawn"], endpoint, instanceId: one };
  const launch: AccessCall = { call: ["launch"], endpoint, instanceId: one };
  standing(f, person(owner), spawn, { kind: "endpoint", id: endpoint });
  standing(f, person(owner), launch, { kind: "endpoint", id: endpoint });
  standing(f, person(owner), "access", { kind: "agent", id: x });
  standing(f, agent(t), spawn, { kind: "endpoint", id: endpoint });
  standing(f, agent(other), launch, { kind: "endpoint", id: endpoint });
  standing(f, agent(other), "access", { kind: "agent", id: x });
  addRule(f, { who: agentId(x), action: spawn, which: { kind: "endpoint", id: endpoint }, effect: "may", author: agent(t), authorOwner: owner });
  addRule(f, { who: agentId(x), action: launch, which: { kind: "endpoint", id: endpoint }, effect: "may", author: agent(other), authorOwner: owner });
  const instances = [{ endpoint, instanceId: one, commands: ["spawn", "launch"] }];
  const before = { ...records(f), instances };
  const progress = epGoalProgressGrantRow("cut", endpoint[0], { owner, actor: "caller", uid: "f".repeat(26) });
  const readCapability = progress.replace(".goal.", ".read.");
  const both: CutRequestRows = { allow: [{ subject: progress, suppliers: [spawn, launch] }], deny: [] };
  const oneLeft: CutRequestRows = { allow: [{ subject: progress, suppliers: [launch] }], deny: [] };
  const eventFacts = (left: CutRequestRows, right: CutRequestRows): CutComparisonFacts =>
    ({ ...withEventRows(f, x, left, right), boundEndpoints: [endpoint] });
  const oneLost = compareSnapshots(before, before, eventFacts(both, oneLeft));
  ck.eq("one of two event-read suppliers can stop while the row stays", oneLost, { kind: "effect", changed: false, principals: [] });

  const rule = forbid(f, owner, other, "access", agentId(x));
  f.rules.pop();
  const after = { ...before, rules: [...before.rules, rule] };
  const lastLost = resultEffect(compareSnapshots(before, after, eventFacts(oneLeft, { allow: [], deny: [] })));
  const changed = lastLost.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === x);
  ck.eq("the last supplier lost by a cap loss narrows without read-narrowing",
    [changed?.change, changed?.readNarrowed], ["narrowed", false]);

  const withRead: CutRequestRows = { allow: [
    { subject: progress, suppliers: [launch] }, { subject: readCapability, suppliers: ["capability"] },
  ], deny: [] };
  const readStays: CutRequestRows = { allow: [{ subject: readCapability, suppliers: ["capability"] }], deny: [] };
  const separate = resultEffect(compareSnapshots(before, after, eventFacts(withRead, readStays)));
  const separateX = separate.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === x);
  ck.eq("an independent read-capability row stays while the call row is lost",
    separateX?.lists.eventReadRows.allow.map(item => item.subject), [readCapability]);

  const unexplained = compareSnapshots(before, before, withEventRows(f, x, oneLeft, { allow: [], deny: [] }));
  ck.ok("a row gone while its supplier stands is refused and named", unexplained.kind === "refused" && unexplained.finding.item === progress);
  const baseFacts = facts(f);
  const missingBefore: CutComparisonFacts = { ...baseFacts, eventReadRows: { ...baseFacts.eventReadRows, before: new Map() } };
  const noBefore = compareSnapshots(before, before, missingBefore);
  ck.ok("missing event-read rows at R are unavailable", noBefore.kind === "refused" && noBefore.reply.error.code === "unavailable");
  const missingAfter: CutComparisonFacts = { ...baseFacts, eventReadRows: { ...baseFacts.eventReadRows, after: new Map() } };
  const missing = compareSnapshots(before, before, missingAfter);
  ck.ok("missing event-read rows only at R' are not-narrowing", missing.kind === "refused" && missing.reply.error.code === "internal");
  ck.eq("empty event-read lists on both sides give an effect", compareSnapshots(before, before, baseFacts), { kind: "effect", changed: false, principals: [] });
}

function cellB3(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), target = addAgent(f, owner), x = addAgent(f, owner);
  standing(f, person(owner), "read", { kind: "channel", pattern: "work.>" });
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
  standing(f, person(owner), action, { kind: "endpoint", id: endpoint });
  standing(f, person(owner), "access", { kind: "agent", id: x });
  standing(f, agent(target), action, { kind: "endpoint", id: endpoint });
  addRule(f, { who: agentId(x), action, which: { kind: "endpoint", id: endpoint }, effect: "may", author: agent(target), authorOwner: owner });
  const withCall: CutRecords = { ...records(f), instances: [{ endpoint, instanceId, commands: ["run"] }] };
  const rule = forbid(f, owner, target, "access", agentId(x));
  f.rules.pop();
  const caller: EpCaller = { owner, actor: "caller", uid: "d".repeat(26) };
  const [subject] = epRequestGrantRows("cut", { endpoint: endpoint[0], command: "run", routes: [], instanceId }, caller);
  if (subject === undefined) throw new Error("the request builder emitted no instance row");
  const beforeRequest: CutRequestRows = { allow: [{ subject, suppliers: [action] }], deny: [] };
  const afterRequest: CutRequestRows = { allow: [], deny: [] };
  const requestFacts = withRequestRows(f, x, beforeRequest, afterRequest);
  const callLoss = resultEffect(compareSnapshots(
    withCall,
    { ...withCall, rules: [...withCall.rules, rule] },
    { ...requestFacts, boundEndpoints: [endpoint] },
  ));
  ck.ok("an access cut on T over X removes its supplied request row", callLoss.principals.some(item =>
    item.principal.kind === "agent" && item.principal.agentUid === x && item.lists.requestRows.allow.length === 0));
  const tags = emptyFixture(), tagOwner = addPerson(tags), tagT = addAgent(tags, tagOwner), tagX = addAgent(tags, tagOwner, [tagT]);
  standing(tags, person(tagOwner), "tags", { kind: "agent" });
  standing(tags, agent(tagT), "tags", { kind: "agent" });
  launch(tags, agent(tagX), "tags", { kind: "agent" });
  const tagsLoss = resultEffect(effect(tags, tagOwner, tagT, "tags", { kind: "agent" }));
  ck.ok("T losing tags on every agent explains X losing tags on T", tagsLoss.principals.some(item =>
    item.principal.kind === "agent" && item.principal.agentUid === tagX && item.change === "decision-only"));
}

function cellB4(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), target = addAgent(f, owner);
  standing(f, agent(target), "read", { kind: "channel", pattern: "top.>" });
  forbid(f, owner, target, "read", channelPattern("top.a.>"));
  const before = records(f);
  f.rules.pop();
  forbid(f, owner, target, "read", channelPattern("top.a.*"));
  forbid(f, owner, target, "read", channelPattern("top.a.*.>"));
  const together = records(f);
  ck.eq("two denies together preserve the old denied set", compareSnapshots(before, together, facts(f)),
    { kind: "effect", changed: false, principals: [] });
  ck.eq("the compile reaches the deny test with its allow and both denies",
    completeRows(compileInput(f), agent(target)).read,
    { exact: [], literals: [], patterns: ["top.>"], deny: ["top.a.*", "top.a.*.>"] });
  f.rules.pop();
  const half = compareSnapshots(before, records(f), facts(f));
  ck.ok("one deny alone leaves part of the old deny uncovered", half.kind === "refused" && half.finding.check === "narrowing");
  f.rules.pop();
  forbid(f, owner, target, "read", channelPattern("top.a.>"));
  const widerBefore = records(f);
  f.rules.pop();
  forbid(f, owner, target, "read", channelPattern("top.>"));
  ck.eq("a wider deny under the kept allow narrows", changes(resultEffect(compareSnapshots(widerBefore, records(f), facts(f)))), [[target, "narrowed", true]]);
  f.rules.pop();
  const exactBefore = records(f);
  forbid(f, owner, target, "read", channelId("top.one"));
  ck.eq("a new exact-name deny under the kept allow narrows", changes(resultEffect(compareSnapshots(exactBefore, records(f), facts(f)))), [[target, "narrowed", true]]);
}

function cellB5(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), target = addAgent(f, owner), t = addAgent(f, owner), other = addAgent(f, owner);
  standing(f, person(owner), "read", { kind: "channel", pattern: "team.>" });
  standing(f, agent(t), "read", { kind: "channel", pattern: "team.>" });
  standing(f, agent(other), "read", { kind: "channel", id: "team.a.1" });
  addRule(f, { who: agentId(target), action: "read", which: channelPattern("team.>"), effect: "may", author: agent(t), authorOwner: owner });
  addRule(f, { who: agentId(target), action: "read", which: channelId("team.a.1"), effect: "may", author: agent(other), authorOwner: owner });
  forbid(f, owner, t, "read", channelPattern("team.a.>"));
  const refused = effect(f, owner, target, "read", channelId("team.a.1"));
  ck.ok("a cut that makes the wide row appear is refused", refused.kind === "refused"
    && refused.finding.check === "narrowing" && refused.finding.list === "read" && refused.finding.item === "team.>");
  const whole = resultEffect(effect(f, owner, target, "read", channelPattern("team.>")));
  ck.eq("control: the cut on the whole pattern narrows the same principal", whole.principals.map(item => [item.principal, item.change]),
    [[agent(target), "narrowed"]]);
}

function cellB6(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), target = addAgent(f, owner);
  const foreign = addPerson(f);
  addAgent(f, owner); addAgent(f, owner);
  addAgent(f, foreign);
  standing(f, agent(target), "read", { kind: "channel", pattern: `events.${owner}.*` });
  const one = resultEffect(effect(f, owner, target, "read", channelId(`events.${owner}.actor_1`)));
  const changedOne = one.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === target);
  ck.ok("one event actor is removed", changedOne?.lists.eventActors.includes("actor_1") === false);
  ck.ok("another actor of the owner remains", changedOne?.lists.eventActors.includes("actor_2") === true);
  ck.eq("the cut leaves exact own-event rows for every open actor", changedOne?.lists.ownEventRows,
    ["actor_0", "actor_2"].map(actor => `events.${owner}.${actor}`));
  ck.ok("an actor of another owner is absent", !changedOne?.lists.ownEventRows.some(row => row.includes(`events.${foreign}.`)));
  const all = resultEffect(effect(f, owner, target, "read", channelPattern(`events.${owner}.*`)));
  const changedAll = all.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === target);
  ck.eq("the owner-wide cut leaves no actor", changedAll?.lists.eventActors, []);
}

function cellB7(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), foreign = addPerson(f), target = addAgent(f, owner), t = addAgent(f, owner);
  const name = `events.${foreign}.bot`;
  standing(f, person(owner), "read", { kind: "channel", id: name });
  standing(f, person(owner), "access", { kind: "agent", id: target });
  standing(f, agent(target), "read", { kind: "channel", pattern: "events.>" });
  standing(f, agent(t), "read", { kind: "channel", id: name });
  standing(f, agent(t), "access", { kind: "agent", id: target });
  addRule(f, { who: agentId(target), action: "read", which: channelId(name), effect: "may", author: agent(t), authorOwner: owner });
  const loss = resultEffect(effect(f, owner, t, "access", agentId(target)));
  const changed = loss.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === target);
  ck.ok("the foreign payload row is lost while the pattern keeps the chat read",
    changed?.lists.foreignPayloadRows.length === 0 && changed.lists.read.patterns.includes("events.>"));
  const before = records(f), after: CutRecords = { ...before, rules: f.rules.filter(rule => rule.effect !== "may") };
  const refused = compareSnapshots(before, after, facts(f));
  ck.ok("the same payload loss without a cap cause is refused", refused.kind === "refused" && refused.finding.list === "foreignPayloadRows");
  const chat = addAgent(f, owner);
  standing(f, agent(chat), "read", { kind: "channel", pattern: "events.>" });
  addRule(f, { who: agentId(target), action: "read", which: channelId(name), effect: "may", author: agent(chat), authorOwner: owner });
  const kept = resultEffect(effect(f, owner, t, "access", agentId(target)));
  const keptTarget = kept.principals.find(item => item.principal.kind === "agent" && item.principal.agentUid === target);
  ck.ok("an exact rule of an author without payload authority keeps the chat read and not the payload row",
    keptTarget?.lists.foreignPayloadRows.length === 0 && keptTarget.lists.read.patterns.includes("events.>"));
  const second = emptyFixture(), o = addPerson(second), foreignOwner = addPerson(second);
  const s = addAgent(second, o), mid = addAgent(second, o), leaf = addAgent(second, o);
  const exact = `events.${foreignOwner}.bot`;
  standing(second, person(o), "read", { kind: "channel", id: exact });
  standing(second, agent(s), "read", { kind: "channel", id: exact });
  standing(second, agent(s), "access", { kind: "agent", id: mid });
  standing(second, person(o), "access", { kind: "agent", id: mid });
  standing(second, person(o), "read", { kind: "channel", pattern: "events.>" });
  addRule(second, { who: agentId(mid), action: "read", which: channelId(exact), effect: "may", author: agent(s), authorOwner: o });
  addRule(second, { who: agentId(leaf), action: "read", which: channelId(exact), effect: "may", author: agent(mid), authorOwner: o });
  standing(second, agent(mid), "read", { kind: "channel", pattern: "events.>" });
  standing(second, agent(leaf), "read", { kind: "channel", pattern: "events.>" });
  const chainLoss = resultEffect(effect(second, o, s, "access", agentId(mid)));
  ck.ok("payload-authority loss propagates through an exact rule chain", [mid, leaf].every(uid =>
    chainLoss.principals.some(item => item.principal.kind === "agent" && item.principal.agentUid === uid
      && item.lists.foreignPayloadRows.length === 0 && item.lists.read.patterns.includes("events.>"))));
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
  const missingActor = compareSnapshots(records(f), records(f), missingActors);
  ck.ok("a missing actor entry is unavailable", missingActor.kind === "refused" && missingActor.reply.error.code === "unavailable");
  const complete = records(f);
  const noInstances: CutRecords = {
    rules: complete.rules,
    assignments: complete.assignments,
    people: complete.people,
    agents: complete.agents,
    grants: complete.grants,
    pluginChannelsEnabled: complete.pluginChannelsEnabled,
  };
  const missingInstance = compareSnapshots(noInstances, noInstances, facts(f));
  ck.ok("a missing instance list is unavailable", missingInstance.kind === "refused" && missingInstance.reply.error.code === "unavailable");
  ck.ok("empty actor and instance lists are readable",
    compareSnapshots(records(f), records(f), { ...facts(f), ownerActors: new Map([[owner, []]]) }).kind === "effect");
  const noRequestBefore = facts(f);
  const missingBefore: CutComparisonFacts = { ...noRequestBefore, suppliedRows: { ...noRequestBefore.suppliedRows, before: new Map() } };
  const missingRequest = compareSnapshots(records(f), records(f), missingBefore);
  ck.ok("missing request rows at R are unavailable", missingRequest.kind === "refused" && missingRequest.reply.error.code === "unavailable");
  const missingAfter: CutComparisonFacts = { ...noRequestBefore, suppliedRows: { ...noRequestBefore.suppliedRows, after: new Map() } };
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
  const denied = emptyFixture(), deo = addPerson(denied), dex = addAgent(denied, deo);
  standing(denied, agent(dex), "read", { kind: "channel", pattern: ">" });
  for (let i = 0; i < 257; i++) forbid(denied, deo, dex, "read", channelId(`denied.${i}`));
  ck.ok("257 concrete denied names do not consume the pattern limit",
    compareSnapshots(records(denied), records(denied), facts(denied)).kind === "effect");
}

function cellB9(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), x = addAgent(f, owner);
  standing(f, agent(x), "read", { kind: "channel", id: "removed" });
  const before = records(f), after: CutRecords = { ...before, grants: [] };
  const removed = compareSnapshots(before, after, facts(f));
  ck.ok("a standing grant removed without a cause fails exactness and names the item",
    removed.kind === "refused" && removed.finding.check === "exactness" && removed.finding.item.includes("removed"));
  const ruleFixture = emptyFixture(), ro = addPerson(ruleFixture), rx = addAgent(ruleFixture, ro);
  const endpoint: readonly [string, string] = ["jobs", ro], instanceId = "a".repeat(26);
  const run: AccessCall = { call: ["run"], endpoint, instanceId };
  const instances = [{ endpoint, instanceId, commands: ["run"] }];
  const noRule: CutRecords = { ...records(ruleFixture), instances };
  addRule(ruleFixture, { who: agentId(rx), action: run, which: { kind: "endpoint", id: endpoint }, effect: "may", author: person(ro), authorOwner: ro });
  const withRule: CutRecords = { ...records(ruleFixture), instances };
  const gained = compareSnapshots(noRule, withRule, facts(ruleFixture));
  ck.ok("adding a may rule that only adds a decision fails narrowing and names the item", gained.kind === "refused"
    && gained.finding.check === "narrowing" && gained.finding.list === undefined
    && gained.finding.item === JSON.stringify({ kind: "endpoint", id: endpoint }));
  ck.eq("control: restoring the standing grant gives no change", compareSnapshots(before, before, facts(f)), { kind: "effect", changed: false, principals: [] });
  ck.eq("control: restoring the rule gives no change", compareSnapshots(withRule, withRule, facts(ruleFixture)), { kind: "effect", changed: false, principals: [] });
}

function cellB10(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f);
  const agents = Array.from({ length: 20 }, () => addAgent(f, owner));
  for (const uid of agents) standing(f, agent(uid), "read", { kind: "channel", pattern: "work.>" });
  const observed: string[] = [];
  const observedRecords: CutRecords = { ...records(f), observe: (_label, action, object) => { observed.push(JSON.stringify([action, object])); } };
  const result = compareSnapshots(observedRecords, observedRecords, facts(f));
  ck.ok("the many-principal comparison completes", result.kind === "effect");
  const counts = new Map<string, number>();
  for (const key of observed) counts.set(key, (counts.get(key) ?? 0) + 1);
  ck.ok("each snapshot runs each holder question once", observed.length > 0 && [...counts.values()].every(count => count === 2));
}

function cellB11(ck: Ck): void {
  const w = world();
  standing(w.f, person(w.owner), "read", CHANNEL_ALL);
  addRule(w.f, { who: agentId(w.other), action: "read", which: channelId("changed"), effect: "may", author: agent(w.target), authorOwner: w.owner });
  addRule(w.f, { who: agentId(w.other), action: "post", which: channelId("second"), effect: "may-not", author: person(w.owner), authorOwner: w.owner });
  const withRules = records(w.f);
  const rule = forbid(w.f, w.owner, w.target, "read", channelId("changed"));
  w.f.rules.pop();
  const shuffled: CutRecords = {
    ...withRules,
    rules: [...withRules.rules].reverse(),
    people: [...withRules.people].reverse(),
    agents: [...withRules.agents].reverse(),
    grants: [...withRules.grants].reverse(),
  };
  const original = JSON.stringify([withRules, shuffled]);
  const input: CutEffectInput = { ...withRules, ...facts(w.f), rule };
  const shuffledInput: CutEffectInput = { ...shuffled, ...facts(w.f), rule };
  const result = resultEffect(cutEffect(input));
  ck.ok("the cut also takes what the target's rule supplied", result.principals.some(item =>
    item.principal.kind === "agent" && item.principal.agentUid === w.other));
  ck.eq("the same cut on shuffled records gives the same changed principals", cutEffect(shuffledInput), result);
  ck.eq("the input is not changed", JSON.stringify([withRules, shuffled]), original);
}

function cellB12(ck: Ck): void {
  const root = join(import.meta.dirname, "..");
  const source = join(root, "src");
  const imports = readdirSync(source).filter(name => name.endsWith(".ts") && name !== "cut-agent-effect.ts")
    .filter(name => readFileSync(join(source, name), "utf8").includes("cut-agent-effect"));
  ck.eq("no shipped source imports the dormant module", imports, []);
  ck.ok("the package index does not name it", !readFileSync(join(source, "index.ts"), "utf8").includes("cut-agent-effect"));
}

const supplied = (allow: readonly string[], deny: readonly string[] = [], suppliers: CutRequestRows["allow"][number]["suppliers"] = ["capability"]): CutRequestRows =>
  ({ allow: allow.map(subject => ({ subject, suppliers })), deny });

/** What the comparison answered, in one word or as the check and item that refused. */
function verdict(result: CutEffectResult): string {
  if (result.kind === "refused") return `${result.reply.error.code}, ${result.finding.check}, ${result.finding.list ?? "no list"}`;
  return result.kind === "effect" ? (result.changed ? "changed" : "unchanged") : result.kind;
}

function cellB13(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), x = addAgent(f, owner), base = records(f);
  const request = (before: CutRequestRows, after: CutRequestRows): string => verdict(compareSnapshots(base, base, withRequestRows(f, x, before, after)));
  const eventRead = (before: CutRequestRows, after: CutRequestRows): string => verdict(compareSnapshots(base, base, withEventRows(f, x, before, after)));
  const malformed = ["", ">", "a..b", ".a", "a.", "a b", "a.b*", "a.>b", "a.>.b"], wellFormed = ["a", "*", "a.*.b", "a.>", "*.>", "$JS.a"];
  for (const compare of [request, eventRead]) {
    const good = supplied(["a"]), eachSide = malformed.map(() => ["unavailable, snapshot, no list", "internal, snapshot, no list"]);
    ck.eq("a malformed allow is unreadable on either side", malformed.map(row => [compare(supplied([row]), good), compare(good, supplied([row]))]), eachSide);
    ck.eq("a malformed deny is unreadable on either side", malformed.map(row => [compare(supplied(["a"], [row]), good), compare(good, supplied(["a"], [row]))]), eachSide);
    ck.eq("control: well-formed allows and denies are read", wellFormed.map(row => compare(supplied([row], [row]), supplied([row], [row]))), wellFormed.map(() => "unchanged"));
  }
  const depths = ["cut.*", "cut.*.*", "cut.*.*.*"];
  ck.eq("a deeper subject lost under fixed depths is found", request(supplied(["cut.>"]), supplied(depths)), "internal, exactness, requestRows");
  ck.eq("a deeper subject gained under fixed denied depths is found", request(supplied(["cut.>"], ["cut.>"]), supplied(["cut.>"], depths)), "internal, narrowing, requestRows");
}

function cellB14(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), x = addAgent(f, owner), y = addAgent(f, owner);
  standing(f, agent(x), "read", { kind: "channel", id: "work" });
  const live = records(f), ended: CutRecords = { ...live, agents: live.agents.map(item => item.agentUid === y ? { ...item, active: false as const } : item) };
  const all = facts(f), without = (map: ReadonlyMap<string, CutRequestRows>): ReadonlyMap<string, CutRequestRows> => new Map([...map].filter(([key]) => key !== principalKey(y)));
  for (const list of ["suppliedRows", "eventReadRows"] as const) {
    const noBefore: CutComparisonFacts = { ...all, [list]: { ...all[list], before: without(all[list].before) } };
    const noAfter: CutComparisonFacts = { ...all, [list]: { ...all[list], after: without(all[list].after) } };
    ck.eq(`${list}: a principal live only at R whose rows at R' were not read`, verdict(compareSnapshots(live, ended, noAfter)), "internal, snapshot, no list");
    ck.eq(`${list}: a principal live only at R' whose rows at R were not read`, verdict(compareSnapshots(ended, live, noBefore)), "unavailable, snapshot, no list");
    const neither: CutComparisonFacts = { ...all, [list]: { before: without(all[list].before), after: without(all[list].after) } };
    ck.eq(`${list}: control: a principal live on neither side needs no rows`, verdict(compareSnapshots(ended, ended, neither)), "unchanged");
  }
  ck.eq("control: with rows read on both sides either change of liveness is compared",
    [verdict(compareSnapshots(live, ended, all)), verdict(compareSnapshots(ended, live, all))], ["unchanged", "unchanged"]);
  const former = addPerson(f), people = records(f).people.map(item => item.key === former ? { ...item, active: false as const } : item);
  const owned: CutRecords = { ...live, people }, moved: CutRecords = { ...ended, people, agents: ended.agents.map(item => item.agentUid === y ? { ...item, owner: former } : item) };
  const read = facts(f), unlisted: CutComparisonFacts = { ...read, ownerActors: new Map([...read.ownerActors].filter(([key]) => key !== former)) };
  ck.eq("a principal live on one side whose owner on the other side has no actor list read is refused for that side",
    [verdict(compareSnapshots(owned, moved, unlisted)), verdict(compareSnapshots(moved, owned, unlisted))], ["internal, snapshot, no list", "unavailable, snapshot, no list"]);
  ck.ok("control: with that list read both comparisons reach the principal",
    [compareSnapshots(owned, moved, read), compareSnapshots(moved, owned, read)].every(result => result.kind === "refused" && result.finding.check !== "snapshot" && result.finding.principal !== "snapshot"));
}

/** Two sources of one row. The forbid on T stops the first for a listed cause. The second is taken away with none. */
function cellB15(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), foreign = addPerson(f), t = addAgent(f, owner), x = addAgent(f, owner);
  const event = `events.${foreign}.bot`;
  standing(f, person(owner), "read", { kind: "channel", pattern: "team.>" });
  standing(f, agent(t), "read", { kind: "channel", id: "team.a" });
  for (const who of [person(owner), agent(t), agent(x)]) standing(f, who, "read", { kind: "channel", pattern: "events.>" });
  for (const name of ["team.a", event]) addRule(f, { who: agentId(x), action: "read", which: channelId(name), effect: "may", author: agent(t), authorOwner: owner });
  for (const [name, list] of [["team.a", "read"], [event, "foreignPayloadRows"]] as const) {
    const one = records(f), rule = forbid(f, owner, t, "read", channelId(name));
    f.rules.pop();
    const two: CutRecords = { ...one, grants: [...one.grants, { source: "standing", principal: agent(x), action: "read", which: { kind: "channel", id: name } }] };
    const cut = (from: CutRecords): CutRecords => ({ ...from, rules: [...from.rules, rule] });
    ck.eq(`${list}: one source without a cause refuses the lost row`, verdict(compareSnapshots(two, cut(one), facts(f))), `internal, exactness, ${list}`);
    ck.eq(`${list}: control: the forbid alone changes T only`, changes(resultEffect(compareSnapshots(two, cut(two), facts(f)))).map(([id]) => id), [t]);
  }
  const single = records(f), rule = forbid(f, owner, t, "read", channelId("team.a"));
  f.rules.pop();
  ck.eq("control: a row whose only source stops for a cause is an effect",
    changes(resultEffect(cutEffect({ ...single, ...facts(f), rule }))), [[t, "narrowed", true], [x, "narrowed", true]].sort());
}

function cellB16(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), t = addAgent(f, owner), other = addAgent(f, owner), x = addAgent(f, owner);
  const endpoint: readonly [string, string] = ["jobs", owner], instanceId = "a".repeat(26), target = { kind: "endpoint", id: endpoint } as const;
  const call = (command: string): AccessCall => ({ call: [command], endpoint, instanceId }), run = call("run"), stop = call("stop");
  for (const [who, action] of [[person(owner), run], [person(owner), stop], [agent(t), run], [agent(other), stop]] as const) standing(f, who, action, target);
  addRule(f, { who: agentId(x), action: run, which: target, effect: "may", author: agent(t), authorOwner: owner });
  addRule(f, { who: agentId(x), action: stop, which: target, effect: "may", author: agent(other), authorOwner: owner });
  const cuts = [t, other].map(author => { const rule = forbid(f, owner, author, "access", agentId(x)); f.rules.pop(); return rule; });
  const compare = (commands: readonly string[], forbids: readonly AccessRule[], suppliers: readonly AccessCall[]): string => {
    const before: CutRecords = { ...records(f), instances: [{ endpoint, instanceId, commands: [...commands] }] };
    return verdict(compareSnapshots(before, { ...before, rules: [...before.rules, ...forbids] },
      { ...withEventRows(f, x, supplied(["cut.goal.jobs"], [], suppliers), supplied([])), boundEndpoints: [endpoint] }));
  };
  ck.eq("a row lost with both suppliers stopped for a cause is an effect", compare(["run", "stop"], cuts, [run, stop]), "changed");
  ck.eq("a supplier that supplies nothing at R explains no loss", compare(["run"], cuts.slice(0, 1), [run, stop]), "internal, exactness, eventReadRows");
  ck.eq("control: the same loss with only the supplier that stopped", compare(["run"], cuts.slice(0, 1), [run]), "changed");
  ck.eq("control: a supplier that still stands keeps the loss unexplained", compare(["run", "stop"], cuts.slice(0, 1), [run, stop]), "internal, exactness, eventReadRows");
}

/** T reads work.> through U, who is refused work.pay.>, and work.pay.ok.> by its own grant. No row can hold work.> with that deny, so a name no record gives is readable with no row. */
function cellB17(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), u = addAgent(f, owner), t = addAgent(f, owner);
  for (const who of [person(owner), agent(u)]) standing(f, who, "read", { kind: "channel", pattern: "work.>" });
  addRule(f, { who: agentId(t), action: "read", which: channelPattern("work.>"), effect: "may", author: agent(u), authorOwner: owner });
  forbid(f, owner, u, "read", channelPattern("work.pay.>"));
  standing(f, agent(t), "read", { kind: "channel", pattern: "work.pay.ok.>" });
  standing(f, agent(t), "tags", { kind: "channel", pattern: "work.>" });
  const before = compileChannelRows(compileInput(f), agent(t));
  if (before.kind !== "partial") throw new Error(`the compile is ${before.kind}, not partial`);
  const { exact, literals, patterns } = before.narrower.read;
  ck.eq("before the cut only the inner pattern has a read row", [exact, literals, patterns], [[], [], ["work.pay.ok.>"]]);
  const lost = resultEffect(effect(f, owner, t, "read", channelId("work.new")));
  ck.eq("a lost read decision that no row carried is its own kind of change and read-narrowed", changes(lost), [[t, "read-lost", true]]);
  ck.eq("and its read rows are the ones before the cut", lost.principals.map(({ lists: { read } }) => [read.exact, read.literals, read.patterns]), [[exact, literals, patterns]]);
  ck.eq("control: a read cut inside the row T holds is narrowed", changes(resultEffect(effect(f, owner, t, "read", channelId("work.pay.ok.one")))), [[t, "narrowed", true]]);
  ck.eq("control: a lost tags decision alone is decision-only", changes(resultEffect(effect(f, owner, t, "tags", channelPattern("work.new.>")))), [[t, "decision-only", false]]);
  ck.eq("control: a read cut on a name T could not read changes nobody", changes(resultEffect(effect(f, owner, t, "read", channelId("play.new")))), []);
  // A row that first appears after the cut is refused, also when it carries only what T could read before.
  const refusedAt = (result: CutEffectResult): string => `${verdict(result)}, ${result.kind === "refused" ? result.finding.item : "no item"}`;
  ck.eq("a cut on the whole inner pattern makes the wide row fit and is refused", refusedAt(effect(f, owner, t, "read", channelPattern("work.pay.ok.>"))), "internal, narrowing, read, work.>");
  ck.eq("a tags cut that records a name with no row gives it a read row and is refused", refusedAt(effect(f, owner, t, "tags", channelId("work.new"))), "internal, narrowing, read, work.new");
}

/** With the plugin route on, a held `>` covers no plugin channel, in the decisions and in the rows. Each case runs on the same records with the route off. */
function cellB18(ck: Ck): void {
  const both = (f: Fixture, target: string, owner: string, pattern: string): readonly CutEffectResult[] => {
    const on = records(f), rule = forbid(f, owner, target, "read", channelPattern(pattern));
    f.rules.pop();
    return [on, { ...on, pluginChannelsEnabled: false }].map(input => cutEffect({ ...input, ...facts(f), rule }));
  };
  const f = emptyFixture(true), owner = addPerson(f), t = addAgent(f, owner), x = addAgent(f, owner);
  for (const who of [person(owner), agent(t)]) standing(f, who, "read", { kind: "channel", pattern: "ext.linear.>" });
  standing(f, agent(x), "read", { kind: "channel", pattern: ">" });
  addRule(f, { who: agentId(x), action: "read", which: channelPattern("ext.linear.>"), effect: "may", author: agent(t), authorOwner: owner });
  const [lost, covered] = both(f, t, owner, "ext.linear.>").map(resultEffect);
  ck.eq("a plugin row lost beside a kept chat row is a lost row", lost && changes(lost), [[t, "narrowed", true], [x, "narrowed", true]].sort());
  ck.eq("and the chat row is all that is left, with no deny", lost?.principals.filter(item => item.principal.kind === "agent" && item.principal.agentUid === x)
    .map(({ lists: { read } }) => [read.patterns, read.deny]), [[[">"], []]]);
  ck.eq("control: with the route off the wide row covers it and only T changes", covered && changes(covered), [[t, "narrowed", true]]);

  const g = emptyFixture(true), o = addPerson(g), u = addAgent(g, o), y = addAgent(g, o);
  for (const who of [person(o), agent(u)]) standing(g, who, "read", { kind: "channel", pattern: "ext.work.>" });
  for (const pattern of [">", "ext.work.pay.ok.>"]) standing(g, agent(y), "read", { kind: "channel", pattern });
  addRule(g, { who: agentId(y), action: "read", which: channelPattern("ext.work.>"), effect: "may", author: agent(u), authorOwner: o });
  forbid(g, o, u, "read", channelPattern("ext.work.pay.>"));
  const [appeared, inside] = both(g, y, o, "ext.work.pay.ok.>");
  ck.eq("a plugin row that first appears after the cut is not covered by the held chat row", appeared?.kind === "refused" && [verdict(appeared), appeared.finding.item],
    ["internal, narrowing, read", "ext.work.>"]);
  ck.eq("control: with the route off the same cut is an effect", inside && verdict(inside), "changed");
}

/** X's payload row has a rule of T, who loses payload authority to the cut, and one more source of that authority. */
function cellB19(ck: Ck): void {
  const ids = (result: CutEffectResult): string[] => changes(resultEffect(result)).map(([id]) => id).sort();
  const wide: AccessTarget = { kind: "channel", pattern: "events.>" };
  const f = emptyFixture(), owner = addPerson(f), name = `events.${addPerson(f)}.bot`, exact: AccessTarget = { kind: "channel", id: name };
  const t = addAgent(f, owner), x = addAgent(f, owner), s = addAgent(f, owner), y = addAgent(f, owner, [s]);
  for (const who of [person(owner), agent(x), agent(s), agent(y)]) standing(f, who, "read", wide);
  for (const who of [person(owner), agent(t)]) standing(f, who, "read", exact);
  for (const uid of [x, s]) addRule(f, { who: agentId(uid), action: "read", which: channelId(name), effect: "may", author: agent(t), authorOwner: owner });
  launch(f, agent(y), "read", exact);
  const one = records(f), rule = forbid(f, owner, t, "read", channelId(name));
  f.rules.pop();
  const two: CutRecords = { ...one, grants: [...one.grants, { source: "standing", principal: agent(x), action: "read", which: exact }] };
  const cut = (from: CutRecords): CutRecords => ({ ...from, rules: [...from.rules, rule] });
  ck.eq("a standing grant taken away with no cause beside the lost rule refuses the lost row", verdict(compareSnapshots(two, cut(one), facts(f))), "internal, exactness, foreignPayloadRows");
  ck.eq("control: with that grant kept X keeps the row", ids(compareSnapshots(two, cut(two), facts(f))), [t, s, y].sort());
  ck.eq("control: with the rule alone X loses it, and so does a launch grant whose spawner lost it", ids(compareSnapshots(one, cut(one), facts(f))), [t, x, s, y].sort());

  const g = emptyFixture(), p = addPerson(g, true), a = addPerson(g), b = addPerson(g), event = `events.${addPerson(g)}.bot`;
  for (const id of [p, a, b]) standing(g, person(id), "read", wide);
  standing(g, person(a), "read", { kind: "channel", id: event });
  const byPerson = (who: string, author: string, effect: "may" | "may-not"): void =>
    addRule(g, { who: personId(who), action: "read", which: channelId(event), effect, author: person(author), authorOwner: author, reach: "space" });
  byPerson(p, a, "may"); byPerson(p, b, "may");
  const before = records(g);
  byPerson(a, b, "may-not");
  const after = records(g);
  const demoted = (from: CutRecords): CutRecords => ({ ...from, people: from.people.map(item => item.key === p ? { ...item, spaceOwner: false } : item) });
  ck.eq("payload authority by ownership taken away beside the lost rule refuses the lost row", verdict(compareSnapshots(before, demoted(after), facts(g))), "internal, exactness, foreignPayloadRows");
  ck.eq("control: a space owner keeps the row when the rule's author loses it", ids(compareSnapshots(before, after, facts(g))), [a]);
  ck.eq("control: a person who never had it by ownership loses the row with the author", ids(compareSnapshots(demoted(before), demoted(after), facts(g))), [a, p].sort());
}

/** A forbid on the call itself, lowered by the shipped builder. It takes the decision, and in the rows it is a deny on the request forms. The progress row has no such deny and stays. */
function cellB20(ck: Ck): void {
  const f = emptyFixture(), owner = addPerson(f), x = addAgent(f, owner), instanceId = "a".repeat(26);
  const endpoint: readonly [string, string] = ["manager", owner], target = { kind: "endpoint", id: endpoint } as const;
  const spawn: AccessCall = { call: ["spawn"], endpoint, instanceId }, caller: EpCaller = { owner, actor: "caller", uid: "c".repeat(26) };
  standing(f, person(owner), spawn, target);
  addRule(f, { who: agentId(x), action: spawn, which: target, effect: "may", author: person(owner), authorOwner: owner });
  const before: CutRecords = { ...records(f), instances: [{ endpoint, instanceId, commands: ["spawn"] }] };
  const after: CutRecords = { ...before, rules: [...before.rules, forbid(f, owner, x, spawn, target)] };
  const progress = epGoalProgressGrantRow("cut", endpoint[0], caller);
  const lowered = (commands: readonly string[]): { readonly request: CutRequestRows; readonly progress: CutRequestRows } => {
    const permissions = permissionsFor("agent", "cut", { owner, actor: caller.actor, connId: "conn0123456789abcdef", lifecycleUid: caller.uid },
      { lifecycleUid: caller.uid, capabilities: ["spawn"], ...(commands.length > 0 ? { callForbids: [{ endpoint: endpoint[0], instanceId, commands }] } : {}) });
    const rows = (side: "pub" | "sub", list: "allow" | "deny"): string[] => {
      const lists: unknown = permissions[side], found: unknown = typeof lists === "object" && lists !== null ? Reflect.get(lists, list) : undefined;
      return Array.isArray(found) ? found.filter((row): row is string => typeof row === "string") : [];
    };
    return {
      request: supplied(rows("pub", "allow").filter(row => row.includes(".manager.spawn.")), rows("pub", "deny"), [spawn]),
      progress: supplied(rows("sub", "allow").filter(row => row === progress), rows("sub", "deny"), [spawn]),
    };
  };
  const open = lowered([]), closed = lowered(["spawn"]);
  ck.ok("before the forbid the builder gives request rows for the call and its progress row", open.request.allow.length > 0 && open.progress.allow.length === 1);
  ck.eq("after it the request rows are gone and the progress row is the same", [closed.request.allow, closed.progress], [[], open.progress]);
  const compare = (request: CutRequestRows, eventRead: CutRequestRows): string => verdict(compareSnapshots(before, after, {
    ...withEventRows(f, x, open.progress, eventRead), suppliedRows: withRequestRows(f, x, open.request, request).suppliedRows, boundEndpoints: [endpoint],
  }));
  ck.eq("the rows as the builder lowered them are an effect", compare(closed.request, closed.progress), "changed");
  ck.eq("the same request rows left out with no deny are refused", compare({ allow: [], deny: open.request.deny }, closed.progress), "internal, exactness, requestRows");
  ck.eq("the progress row left out is refused, because the forbid on the call is no deny", compare(closed.request, { allow: [], deny: closed.progress.deny }), "internal, exactness, eventReadRows");
}

export async function cutEffectCells(cell: Cell): Promise<void> {
  await cell("B1 ordinary read, post, tags and access cuts", cellB1);
  await cell("B2 changed principals and decision-only changes", cellB2);
  await cell("B2b rails and forms compared as separate sets", cellB2b);
  await cell("B2c supplied request rows are compared by form and deny", cellB2c);
  await cell("B2d supplied event-read rows track all suppliers", cellB2d);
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
  await cell("B13 supplied rows have one strict form", cellB13);
  await cell("B14 supplied rows are read for everyone live on either side", cellB14);
  await cell("B15 a lost row needs a cause for each of its sources", cellB15);
  await cell("B16 a lost supplied row needs a cause for each of its calls", cellB16);
  await cell("B17 a lost read decision with no lost row is told apart from both other changes", cellB17);
  await cell("B18 plugin and chat rows do not cover each other", cellB18);
  await cell("B19 lost payload authority needs a cause for each of its sources", cellB19);
  await cell("B20 a forbid on a call is a deny in the rows and never an omission", cellB20);
}
