import type {
  AccessAction, AccessAgent, AccessObject, AccessPrincipal, AccessQuery, AccessRule, AccessSelector, AccessTarget, ChannelRows,
} from "../src/access-evaluator.js";
import { evaluateAccess } from "../src/access-evaluator.js";
import { parseRule } from "../src/access-records.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import { commitCut, receiptKey, type PolicyHeadState } from "../src/channel-tag-policy-head.js";
import { checkCutAgentRequest } from "../src/cut-agent-request.js";
import {
  accessInput, addAgent, addAgentFrom, addPerson, addTag, agent, agentId, agentObject, channelId, channelObject, compileInput,
  completeRows, emptyFixture, person, standing, type Fixture,
} from "./_access-lowering-fixture.js";
import { INCARNATION, policyChangeFixture, type TestRequest } from "./_policy-change-fixture.js";

type CutReaderCheck = {
  eq(label: string, actual: unknown, expected: unknown): void;
  ok(label: string, condition: boolean): void;
};

type World = {
  readonly f: Fixture;
  readonly spaceOwner: string;
  readonly targetOwner: string;
  readonly chainPerson: string;
  readonly chainAgentOwner: string;
  readonly manager: string;
  readonly chainAgent: string;
  readonly target: string;
  readonly child: string;
  readonly sibling: string;
};

type Author = {
  readonly label: string;
  readonly principal: AccessPrincipal;
  readonly owner: string;
  readonly reach: "space" | "owner";
  readonly spaceOwnerTags: boolean;
};

type ActionCase = {
  readonly name: "read" | "post" | "tags" | "access";
  readonly action: AccessAction;
  readonly which: AccessTarget;
  readonly object: AccessObject;
};

const SPACE = "cutreaderspace";
const CREATED = 1_700_000_000_000;
const INSTANCE = "lc1".padEnd(26, "x");
const hex = (n: number): string => n.toString(16).padStart(32, "0");
const digest = (n: number): string => n.toString(16).padStart(64, "0");
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

function makeWorld(): World {
  const f = emptyFixture();
  const spaceOwner = addPerson(f, true);
  const targetOwner = addPerson(f);
  const chainPerson = addPerson(f);
  const chainAgentOwner = addPerson(f);
  const manager = addPerson(f);
  const chainAgent = addAgentFrom(f, chainAgentOwner, [{ kind: "person", id: chainPerson }]);
  const target = addAgentFrom(f, targetOwner, [{ kind: "agent", id: chainAgent }, { kind: "person", id: chainPerson }]);
  const child = addAgentFrom(f, targetOwner, [
    { kind: "agent", id: target }, { kind: "agent", id: chainAgent }, { kind: "person", id: chainPerson },
  ]);
  const sibling = addAgent(f, targetOwner);
  return { f, spaceOwner, targetOwner, chainPerson, chainAgentOwner, manager, chainAgent, target, child, sibling };
}

function authors(w: World): readonly Author[] {
  return [
    { label: "the space owner acting as a person", principal: person(w.spaceOwner), owner: w.spaceOwner, reach: "space", spaceOwnerTags: true },
    { label: "the target's owner", principal: person(w.targetOwner), owner: w.targetOwner, reach: "owner", spaceOwnerTags: false },
    { label: "a person in the target's start chain", principal: person(w.chainPerson), owner: w.chainPerson, reach: "owner", spaceOwnerTags: false },
    { label: "an agent in the target's start chain", principal: agent(w.chainAgent), owner: w.chainAgentOwner, reach: "owner", spaceOwnerTags: false },
  ];
}

function actionCases(w: World): readonly ActionCase[] {
  return [
    { name: "read", action: "read", which: { kind: "channel", id: "cut.read" }, object: channelObject("cut.read") },
    { name: "post", action: "post", which: { kind: "channel", id: "cut.post" }, object: channelObject("cut.post") },
    { name: "tags", action: "tags", which: { kind: "channel", id: "cut.tags" }, object: channelObject("cut.tags") },
    { name: "access", action: "access", which: { kind: "agent", id: w.sibling }, object: agentObject(w.sibling) },
  ];
}

function itemAt<T>(items: readonly T[], index: number, what: string): T {
  const item = items[index];
  if (item === undefined) throw new Error(`${what} is absent`);
  return item;
}

function cutRule(w: World, author: Author, action: ActionCase, id: string): AccessRule {
  return {
    v: 1, id, who: agentId(w.target), action: action.action, which: action.which, effect: "may-not",
    author: author.principal, authorOwner: author.owner, reach: author.reach, spaceOwnerTags: author.spaceOwnerTags, createdAt: CREATED,
  };
}

function closedTarget(selector: AccessTarget): AccessTarget {
  if (selector.kind === "channel") {
    if ("id" in selector) return { kind: "channel", id: selector.id };
    if ("pattern" in selector) return { kind: "channel", pattern: selector.pattern };
    throw new Error("a channel target needs an id or pattern");
  }
  if (!("id" in selector)) return { kind: selector.kind };
  if (selector.kind === "person") return { kind: "person", id: selector.id };
  if (selector.kind === "agent") return { kind: "agent", id: selector.id };
  return { kind: "endpoint", id: selector.id };
}

function seedGrants(w: World, action: ActionCase): void {
  for (const subject of [w.target, w.child, w.sibling]) standing(w.f, agent(subject), action.action, closedTarget(action.which));
}

const queriesFor = (w: World, action: ActionCase): readonly AccessQuery[] => [w.target, w.child, w.sibling].map(agentUid => ({
  subject: agent(agentUid), action: action.action, object: action.object,
}));

function throwsMessage(run: () => unknown): string {
  try { run(); }
  catch (error) { return error instanceof Error ? error.message : String(error); }
  return "did not throw";
}

function enabledHead(): { readonly cut: { readonly started: true; readonly forbidWrite: true } } {
  return { cut: { started: true, forbidWrite: true } };
}

function requestCandidates(w: World): readonly { readonly name: string; readonly action: unknown; readonly which: AccessSelector }[] {
  return [
    { name: "read", action: "read", which: channelId("cut.read") },
    { name: "post", action: "post", which: channelId("cut.post") },
    { name: "tags", action: "tags", which: channelId("cut.tags") },
    { name: "access", action: "access", which: agentId(w.sibling) },
    { name: "manage", action: "manage", which: agentId(w.target) },
    { name: "see", action: "see", which: { kind: "endpoint", id: ["billing", w.spaceOwner] } },
    { name: "call", action: { call: ["send"], endpoint: ["billing", w.spaceOwner], instanceId: INSTANCE }, which: { kind: "endpoint", id: ["billing", w.spaceOwner] } },
  ];
}

function requestOf(w: World, candidate: { readonly action: unknown; readonly which: AccessSelector }): Record<string, unknown> {
  return { requestId: "request", agent: w.target, action: candidate.action, which: candidate.which };
}

function rawRule(w: World, action: unknown, which: AccessSelector): Record<string, unknown> {
  return {
    v: 1, id: hex(1), who: agentId(w.target), action, which, effect: "may-not", author: person(w.chainPerson),
    authorOwner: w.chainPerson, reach: "owner", spaceOwnerTags: false, createdAt: CREATED,
  };
}

function readableActionsCell(ck: CutReaderCheck): void {
  const w = makeWorld(), candidates = requestCandidates(w), head = enabledHead();
  const accepted = candidates.filter(candidate => checkCutAgentRequest(requestOf(w, candidate), head).ok);
  ck.eq("R1: the request check accepts four of the seven action forms", accepted.length, 4);
  for (const candidate of accepted) {
    const parsed = parseRule(rawRule(w, candidate.action, candidate.which));
    ck.eq(`R1: the stored ${candidate.name} rule parses`, parsed.action, candidate.action);
  }
  for (const [name, reason] of [["manage", "manage"], ["see", "see"], ["call", "class grant"]] as const) {
    const candidate = candidates.find(item => item.name === name), result = candidate === undefined ? undefined : checkCutAgentRequest(requestOf(w, candidate), head);
    ck.ok(`R1 control: ${name} is refused by the request check for its reader or decision gap`, result !== undefined && !result.ok && result.reply.error.message.includes(reason));
  }
  const call = candidates.find(item => item.name === "call");
  if (call === undefined) throw new Error("the call candidate is absent");
  ck.eq("R1 control: parseRule accepts the same call form, so the request check keeps it out for the issuer gap", parseRule(rawRule(w, call.action, call.which)).action, call.action);
  for (const name of ["manage", "see"]) {
    const candidate = candidates.find(item => item.name === name);
    ck.eq(`R1 control: the same ${name} rule is unreadable by the stored action parser`, candidate === undefined ? "missing candidate" : throwsMessage(() => parseRule(rawRule(w, candidate.action, candidate.which))), "action: expected one of read, post, tags, access");
  }
}

function decisionSummary(input: ReturnType<typeof evaluateAccess>): readonly { readonly reason: string; readonly by: readonly unknown[] }[] {
  return input.map(({ reason, by }) => ({ reason, by }));
}

function directReadersCell(ck: CutReaderCheck): void {
  for (let authorIndex = 0; authorIndex < 4; authorIndex++) {
    for (let actionIndex = 0; actionIndex < 4; actionIndex++) {
      const w = makeWorld(), action = itemAt(actionCases(w), actionIndex, "the action fixture"), author = itemAt(authors(w), authorIndex, "the author fixture");
      seedGrants(w, action);
      const id = hex(100 + authorIndex * 10 + actionIndex), rule = cutRule(w, author, action, id);
      w.f.rules.push(rule);
      const decided = decisionSummary(evaluateAccess(accessInput(w.f, queriesFor(w, action))));
      ck.eq(`R2 ${author.label}, ${action.name}: the target is forbidden by the cut`, decided[0], { reason: "forbidden", by: [id] });
      ck.eq(`R2 ${author.label}, ${action.name}: the target's child is forbidden by the same cut`, decided[1], { reason: "forbidden", by: [id] });
      ck.eq(`R2 ${author.label}, ${action.name}: a sibling outside the target's chain stays granted`, decided[2]?.reason, "granted");
      w.f.rules.length = 0;
      ck.eq(`R2 ${author.label}, ${action.name} control: without the cut the target is granted`, evaluateAccess(accessInput(w.f, [itemAt(queriesFor(w, action), 0, "the target query")]))[0]?.reason, "granted");
    }
  }
  const w = makeWorld(), action = itemAt(actionCases(w), 0, "the read fixture");
  seedGrants(w, action);
  const author: Author = { label: "a manage holder indistinguishable from a chain person", principal: person(w.manager), owner: w.manager, reach: "owner", spaceOwnerTags: false };
  const id = hex(199), rule = cutRule(w, author, action, id);
  w.f.rules.push(rule);
  const decided = decisionSummary(evaluateAccess(accessInput(w.f, queriesFor(w, action))));
  ck.eq("R2 manage holder, whose stored shape does not say why it could write: the target is forbidden", decided[0], { reason: "forbidden", by: [id] });
  ck.eq("R2 manage holder: the target's child is forbidden", decided[1], { reason: "forbidden", by: [id] });
  ck.eq("R2 manage holder: a sibling outside the target's chain stays granted", decided[2]?.reason, "granted");
  w.f.rules.length = 0;
  ck.eq("R2 manage holder control: without the rule the target is granted", evaluateAccess(accessInput(w.f, [itemAt(queriesFor(w, action), 0, "the target query")]))[0]?.reason, "granted");
}

const emptyCut = (): PolicyHeadState => ({ started: true, forbidWrite: true, rules: {}, receipts: {}, reservations: {}, intents: {}, changes: {} });
const { documents, nextToken, keep, reserve, install } = policyChangeFixture(SPACE);

function storeHead(w: World): RegistrationHead {
  const members = Object.fromEntries([w.spaceOwner, w.targetOwner, w.chainPerson, w.chainAgentOwner, w.manager].map((id, i) => [JSON.stringify(id), `interval-${i}`]));
  const raw = {
    v: 1, space: SPACE, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 5, members, agents: {}, registrations: {},
    fence: 0, incarnation: INCARNATION, policy: { v: 1, revision: "5", assignments: [] }, cut: emptyCut(),
  };
  const decoded = decodeRegistrationHead(bytes(raw), SPACE, 1);
  if (decoded === undefined) throw new Error("the store fixture does not decode");
  return decoded.head;
}

function authorEntity(author: Author): { readonly kind: "person" | "agent"; readonly id: string } {
  return author.principal.kind === "person" ? { kind: "person", id: author.principal.id } : { kind: "agent", id: author.principal.agentUid };
}

const targetIdOf = (rule: AccessRule): string => "id" in rule.who && typeof rule.who.id === "string" ? rule.who.id : "";

function requestFor(rule: AccessRule, author: Author, requestId: string): TestRequest {
  const altered = [{ kind: "agent", id: targetIdOf(rule) }] as const;
  return { changeId: rule.id, attempt: `attempt-${requestId}`, receiptKey: receiptKey(authorEntity(author), requestId), base: "5", change: { kind: "cut", rule }, altered, reach: altered, unresolved: [] };
}

function commitFor(rule: AccessRule, author: Author, requestId: string): Parameters<typeof commitCut>[2] {
  const caller = authorEntity(author), { attempt, changeId, altered } = requestFor(rule, author, requestId);
  return {
    attempt, changeId, rule, altered, obligations: [], decisions: [], token: nextToken(),
    audit: { v: 1, seq: 1, op: "write", writer: caller, at: CREATED + 1, before: null, after: rule },
    receipt: {
      v: 1, caller, requestId, inputDigest: digest(1), target: targetIdOf(rule), ruleId: rule.id, revision: "6", changed: true, affected: 1, at: CREATED + 2,
    },
  };
}

function storedRules(head: RegistrationHead): readonly unknown[] {
  return Object.values(head.cut?.rules ?? {}).map(entry => entry.rule);
}

function evaluateStored(w: World, action: ActionCase, rules: readonly unknown[]): ReturnType<typeof evaluateAccess> {
  return evaluateAccess({ ...accessInput(w.f, queriesFor(w, action)), rules });
}

function roundTripReadersCell(ck: CutReaderCheck): void {
  for (let authorIndex = 0; authorIndex < 4; authorIndex++) {
    for (let actionIndex = 0; actionIndex < 4; actionIndex++) {
      const w = makeWorld(), action = itemAt(actionCases(w), actionIndex, "the action fixture"), author = itemAt(authors(w), authorIndex, "the author fixture");
      const rule = cutRule(w, author, action, hex(300 + authorIndex * 10 + actionIndex));
      const requestId = `r${authorIndex}${actionIndex}`;
      seedGrants(w, action);
      const expected = decisionSummary(evaluateStored(w, action, [rule]));
      const before = storeHead(w), request = requestFor(rule, author, requestId), opened = keep(install(keep(reserve(before, request)), request));
      ck.eq(`R3 ${author.label}, ${action.name} control: the head before open holds no committed rule`, storedRules(before), []);
      ck.eq(`R3 ${author.label}, ${action.name} control: before open the target is granted`, evaluateStored(w, action, storedRules(before))[0]?.reason, "granted");
      ck.eq(`R3 ${author.label}, ${action.name}: the open head holds no committed rule`, storedRules(opened), []);
      const committed = keep(commitCut(opened, documents, commitFor(rule, author, requestId)));
      const decoded = decodeRegistrationHead(bytes(committed), SPACE, 2);
      if (decoded === undefined) throw new Error("the committed head does not decode");
      ck.eq(`R3 ${author.label}, ${action.name}: the committed head round-trips the rule`, storedRules(decoded.head), [rule]);
      ck.eq(`R3 ${author.label}, ${action.name}: its decision equals the direct reader's`, decisionSummary(evaluateStored(w, action, storedRules(decoded.head))), expected);
    }
  }
}

function rowsFor(w: World): ChannelRows {
  return completeRows(compileInput(w.f), agent(w.target));
}

function compiledRowsCell(ck: CutReaderCheck): void {
  for (const cutAction of ["read", "post"] as const) {
    const w = makeWorld();
    const read: ActionCase = { name: "read", action: "read", which: { kind: "channel", id: "rows.read" }, object: channelObject("rows.read") };
    const post: ActionCase = { name: "post", action: "post", which: { kind: "channel", id: "rows.post" }, object: channelObject("rows.post") };
    seedGrants(w, read);
    seedGrants(w, post);
    const baseline = rowsFor(w), selected = cutAction === "read" ? read : post;
    const channel = cutAction === "read" ? "rows.read" : "rows.post";
    const rule = cutRule(w, itemAt(authors(w), 2, "the chain author"), selected, hex(cutAction === "read" ? 401 : 402));
    w.f.rules.push(rule);
    const rows = rowsFor(w);
    ck.ok(`R4 ${cutAction}: a complete compile puts the cut channel in ${cutAction} deny`, rows[cutAction].deny.includes(channel));
    ck.ok(`R4 ${cutAction}: the other action's deny does not hold the cut channel`, !(cutAction === "read" ? rows.post : rows.read).deny.includes(channel));
    ck.ok(`R4 ${cutAction} control: without the rule read deny does not hold it`, !baseline.read.deny.includes(channel));
    ck.ok(`R4 ${cutAction} control: without the rule post deny does not hold it`, !baseline.post.deny.includes(channel));
  }
}

function readOneRule(w: World, rule: unknown): ReturnType<typeof evaluateAccess> {
  const action: ActionCase = { name: "read", action: "read", which: { kind: "channel", id: "fault.read" }, object: channelObject("fault.read") };
  seedGrants(w, action);
  return evaluateAccess({ ...accessInput(w.f, [{ subject: agent(w.target), action: "read", object: action.object }]), rules: [rule] });
}

function refusalPairsCell(ck: CutReaderCheck): void {
  const cases: readonly { readonly label: string; readonly bad: (w: World, good: AccessRule) => AccessRule; readonly message: (id: string) => string }[] = [
    {
      label: "an owner-reach grant naming another owner's agent", bad: (_w, good) => ({ ...good, effect: "may" }),
      message: id => `unreadable-rule: rule ${id}: an exact who lies outside the owner reach of the author owner`,
    },
    {
      label: "an owner-reach forbid naming a person", bad: (w, good) => ({ ...good, who: { kind: "person", id: w.targetOwner } }),
      message: id => `unreadable-rule: rule ${id}: an exact who lies outside the owner reach of the author owner`,
    },
    {
      label: "a forbid naming an agent nobody recorded", bad: (_w, good) => ({ ...good, who: { kind: "agent", id: "ag_zzzzzzzzzzzzzzzzzzzzzzzzzz" } }),
      message: id => `unreadable-rule: rule ${id}: who names a principal with no recorded membership or identity`,
    },
    {
      label: "an agent author whose owner is not authorOwner", bad: (w, good) => ({ ...good, authorOwner: w.chainPerson }),
      message: id => `unreadable-rule: rule ${id}: the author agent is owned by someone else than authorOwner`,
    },
    {
      label: "an agent author with space reach", bad: (_w, good) => ({ ...good, reach: "space" }),
      message: () => "unreadable-rule: record 0: an agent author has owner reach only",
    },
  ];
  const expected = new Set([
    "unreadable-rule: rule <id>: an exact who lies outside the owner reach of the author owner",
    "unreadable-rule: rule <id>: who names a principal with no recorded membership or identity",
    "unreadable-rule: rule <id>: the author agent is owned by someone else than authorOwner",
    "unreadable-rule: record 0: an agent author has owner reach only",
  ]);
  ck.eq("R5 control: the five refused forms expect the four specified refusal texts", new Set(cases.map(test => test.message("<id>"))), expected);
  ck.eq("R5 control: all five refused forms are present beside their readable twins", cases.length, 5);
  for (let i = 0; i < cases.length; i++) {
    const test = itemAt(cases, i, "the refusal fixture");
    const w = makeWorld(), action: ActionCase = { name: "read", action: "read", which: { kind: "channel", id: "fault.read" }, object: channelObject("fault.read") };
    const author = itemAt(authors(w), i >= 3 ? 3 : 2, "the rule author");
    const good = cutRule(w, author, action, hex(500 + i)), bad = test.bad(w, good);
    ck.eq(`R5 ${test.label}: the readable twin forbids`, readOneRule(w, good)[0]?.reason, "forbidden");
    ck.eq(`R5 ${test.label}: the unreadable form keeps its exact refusal`, throwsMessage(() => readOneRule(w, bad)), test.message(bad.id));
  }
}

function replaceAgent(w: World, id: string, change: (record: AccessAgent) => AccessAgent): void {
  const index = w.f.agents.findIndex(record => record.agentUid === id), current = w.f.agents[index];
  if (index < 0 || current === undefined) throw new Error("the agent record is absent");
  w.f.agents[index] = change(current);
}

function replacePerson(w: World, id: string, active: boolean): void {
  const index = w.f.people.findIndex(record => record.key === id), current = w.f.people[index];
  if (index < 0 || current === undefined) throw new Error("the person record is absent");
  w.f.people[index] = { ...current, active };
}

function outlivingCell(ck: CutReaderCheck): void {
  const action: ActionCase = { name: "read", action: "read", which: { kind: "channel", id: "fault.read" }, object: channelObject("fault.read") };
  const personWorld = makeWorld(), personAuthor = itemAt(authors(personWorld), 2, "the person author");
  replacePerson(personWorld, personWorld.chainPerson, false);
  ck.eq("R6: the cut still forbids after its person author's membership ended", readOneRule(personWorld, cutRule(personWorld, personAuthor, action, hex(601)))[0]?.reason, "forbidden");

  const agentWorld = makeWorld(), agentAuthor = itemAt(authors(agentWorld), 3, "the agent author");
  replaceAgent(agentWorld, agentWorld.chainAgent, record => ({ ...record, active: false }));
  ck.eq("R6: the cut still forbids after its agent author's identity was revoked", readOneRule(agentWorld, cutRule(agentWorld, agentAuthor, action, hex(602)))[0]?.reason, "forbidden");

  const targetWorld = makeWorld(), targetAuthor = itemAt(authors(targetWorld), 2, "the target author");
  replaceAgent(targetWorld, targetWorld.target, record => ({ ...record, active: false }));
  standing(targetWorld.f, agent(targetWorld.sibling), action.action, closedTarget(action.which));
  const siblingQuery: AccessQuery = { subject: agent(targetWorld.sibling), action: "read", object: action.object };
  const before = evaluateAccess(accessInput(targetWorld.f, [siblingQuery]));
  targetWorld.f.rules.push(cutRule(targetWorld, targetAuthor, action, hex(603)));
  ck.eq("R6: with the target revoked, another agent's decision is unchanged and the stored cut remains readable", evaluateAccess(accessInput(targetWorld.f, [siblingQuery])), before);

  const unknown = "u_zzzzzzzzzzzzzzzzzzzzzzzzzz";
  const unrecorded: AccessRule = { ...cutRule(targetWorld, targetAuthor, action, hex(604)), author: person(unknown), authorOwner: unknown };
  ck.eq("R6 control: an author whose person has no recorded membership still makes the rule unreadable", throwsMessage(() => readOneRule(targetWorld, unrecorded)), `unreadable-rule: rule ${unrecorded.id}: authorOwner has no recorded membership`);
}

type TargetCase = {
  readonly label: string;
  readonly action: AccessAction;
  readonly which: AccessSelector;
  readonly matching: AccessObject;
  readonly other: AccessObject;
  readonly separates: "which" | "same";
};

function targetCases(w: World): readonly TargetCase[] {
  const endpointOwner = w.spaceOwner;
  return [
    { label: "a channel ID", action: "read", which: channelId("forms.id"), matching: channelObject("forms.id"), other: channelObject("forms.other"), separates: "which" },
    { label: "a channel pattern", action: "read", which: { kind: "channel", pattern: "forms.pattern.>" }, matching: channelObject("forms.pattern.one"), other: channelObject("forms.other"), separates: "which" },
    { label: "channel tags", action: "read", which: { kind: "channel", tags: ["selected:yes"] }, matching: channelObject("forms.tagged"), other: channelObject("forms.other"), separates: "which" },
    { label: "an agent for tags", action: "tags", which: { kind: "agent", tags: ["selected:yes"] }, matching: agentObject(w.child), other: agentObject(w.sibling), separates: "which" },
    { label: "a person for tags", action: "tags", which: { kind: "person", tags: ["selected:yes"] }, matching: { kind: "person", id: w.targetOwner }, other: { kind: "person", id: w.manager }, separates: "which" },
    { label: "an endpoint for tags", action: "tags", which: { kind: "endpoint", tags: ["selected:yes"] }, matching: { kind: "endpoint", id: ["billing", endpointOwner] }, other: { kind: "endpoint", id: ["other", endpointOwner] }, separates: "which" },
    { label: "an exact agent ID", action: "access", which: { kind: "agent", id: w.child }, matching: agentObject(w.child), other: agentObject(w.sibling), separates: "which" },
    { label: "an exact person ID", action: "tags", which: { kind: "person", id: w.targetOwner }, matching: { kind: "person", id: w.targetOwner }, other: { kind: "person", id: w.manager }, separates: "which" },
    { label: "an exact endpoint ID", action: "tags", which: { kind: "endpoint", id: ["billing", endpointOwner] }, matching: { kind: "endpoint", id: ["billing", endpointOwner] }, other: { kind: "endpoint", id: ["other", endpointOwner] }, separates: "which" },
    { label: "every agent", action: "access", which: { kind: "agent" }, matching: agentObject(w.child), other: agentObject(w.sibling), separates: "same" },
    { label: "every person", action: "tags", which: { kind: "person" }, matching: { kind: "person", id: w.targetOwner }, other: { kind: "person", id: w.manager }, separates: "same" },
    { label: "every endpoint", action: "tags", which: { kind: "endpoint" }, matching: { kind: "endpoint", id: ["billing", endpointOwner] }, other: { kind: "endpoint", id: ["other", endpointOwner] }, separates: "same" },
  ];
}

function targetFormRule(w: World, target: TargetCase, id: string): AccessRule {
  return {
    v: 1, id, who: agentId(w.target), action: target.action, which: target.which, same: ["scope"], effect: "may-not",
    author: person(w.chainPerson), authorOwner: w.chainPerson, reach: "owner", spaceOwnerTags: false, createdAt: CREATED,
  };
}

function exactTarget(object: AccessObject): AccessTarget {
  switch (object.kind) {
    case "channel": return { kind: "channel", id: object.id };
    case "person": return { kind: "person", id: object.id };
    case "agent": return { kind: "agent", id: object.id };
    case "endpoint": return { kind: "endpoint", id: object.id };
  }
}

function targetFormsCell(ck: CutReaderCheck): void {
  const seed = makeWorld(), count = targetCases(seed).length;
  for (let i = 0; i < count; i++) {
    const w = makeWorld(), target = itemAt(targetCases(w), i, "the target-form fixture");
    const rule = targetFormRule(w, target, hex(700 + i));
    ck.ok(`R7 ${target.label}: the request form passes the request check`, checkCutAgentRequest({ requestId: `target-${i}`, agent: w.target, action: target.action, which: target.which, same: ["scope"] }, enabledHead()).ok);
    ck.eq(`R7 ${target.label}: the closed stored rule parses with same`, parseRule(rule), rule);
    addTag(w.f, agentObject(w.target), "scope:red", w.chainPerson);
    addTag(w.f, target.matching, "scope:red", w.chainPerson);
    addTag(w.f, target.matching, "selected:yes", w.chainPerson);
    addTag(w.f, target.other, target.separates === "which" ? "scope:red" : "scope:blue", w.chainPerson);
    standing(w.f, agent(w.target), target.action, exactTarget(target.matching));
    standing(w.f, agent(w.target), target.action, exactTarget(target.other));
    w.f.rules.push(rule);
    const decisions = evaluateAccess(accessInput(w.f, [
      { subject: agent(w.target), action: target.action, object: target.matching },
      { subject: agent(w.target), action: target.action, object: target.other },
    ]));
    ck.eq(`R7 ${target.label}: the matching object is forbidden by the rule`, decisionSummary(decisions)[0], { reason: "forbidden", by: [rule.id] });
    ck.eq(`R7 ${target.label}: ${target.separates} alone keeps the other object granted`, decisions[1]?.reason, "granted");
  }
}

export const cutReaderCells: readonly (readonly [string, (ck: CutReaderCheck) => void])[] = [
  ["R1: every action the request check admits is one the stored-rule parser reads, beside the refused manage, see and call forms", readableActionsCell],
  ["R2: each permitted author and accepted action forbids the target and its descendants", directReadersCell],
  ["R3: each permitted author and accepted action survives the policy-head round trip", roundTripReadersCell],
  ["R4: read and post cuts compile to complete deny rows for only their action", compiledRowsCell],
  ["R5: grants, people, missing identities and invalid agent authors remain unreadable beside readable cuts", refusalPairsCell],
  ["R6: a cut outlives its author and target while an author whose person has no recorded membership remains unreadable", outlivingCell],
  ["R7: every request target form parses and forbids only its matching object", targetFormsCell],
];
