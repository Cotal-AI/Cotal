/**
 * Access evaluator cells (SPEC 15.3), broker-free: the one pure function that decides access from
 * committed rules, tag assignments, membership, identity records, launch grants and start chains.
 *
 * Every cell builds a small space of fresh principals, asks concrete questions and pins the exact
 * decision of each. Fixtures use disjoint principals, so E9 can merge them all into one space and
 * shuffle the records without changing a single answer.
 * Every cell has a paired near miss: the same input with only the condition its rule names changed,
 * expecting the opposite decision. Every inner check prints its own PASS or FAIL line.
 * Run: pnpm smoke:access-evaluator
 */
import assert from "node:assert/strict";
import {
  evaluateAccess,
  type AccessAction,
  type AccessAssignment,
  type AccessCall,
  type AccessInstance,
  type AccessBaseGrant,
  type AccessDecision,
  type AccessInput,
  type AccessObject,
  type AccessPerson,
  type AccessPrincipal,
  type AccessQuery,
  type AccessReason,
  type AccessRule,
  type AccessSelector,
  type AccessTarget,
} from "../src/access-evaluator.js";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
let serial = 0;
let ruleSerial = 0;

function nextToken(prefix: string): string {
  let n = ++serial;
  let body = "";
  while (n > 0) {
    body = BASE32[n % 32] + body;
    n = Math.floor(n / 32);
  }
  return prefix + body.padStart(26, "a");
}

type Check = { readonly query: AccessQuery; readonly reason: AccessReason };

/** One entry of a start chain: the person or agent that started a run, nearest starter first and the root last. */
type Entry = { readonly kind: "person" | "agent"; readonly id: string };

/** An agent record as the cells write it, typed here so that every record can be built, bad ones included, without a cast. */
type AgentRec = { readonly agentUid: string; readonly owner: string; readonly active: boolean; readonly startChain: readonly Entry[] };

type Space = {
  rules: AccessRule[];
  assignments: AccessAssignment[];
  people: AccessPerson[];
  agents: AgentRec[];
  grants: AccessBaseGrant[];
  checks: Check[];
  plugin: boolean;
  instances: AccessInstance[];
};

const space = (): Space => ({ rules: [], assignments: [], people: [], agents: [], grants: [], checks: [], plugin: false, instances: [] });
const asPerson = (id: string): AccessPrincipal => ({ kind: "person", id });
const asAgent = (agentUid: string): AccessPrincipal => ({ kind: "agent", agentUid });
const channel = (id: string): AccessObject => ({ kind: "channel", id });
const agentObject = (id: string): AccessObject => ({ kind: "agent", id });
const viaPerson = (id: string): Entry => ({ kind: "person", id });
const viaAgent = (id: string): Entry => ({ kind: "agent", id });
const allChannels: AccessTarget = { kind: "channel", pattern: ">" };
const allAgents: AccessTarget = { kind: "agent" };

/** A member with the member defaults: a read of every chat channel, and `tags` and `access` over agents and people. */
function member(s: Space, opts: { active?: boolean; spaceOwner?: boolean } = {}): string {
  const key = nextToken("u_");
  s.people.push({ key, active: opts.active ?? true, spaceOwner: opts.spaceOwner ?? false });
  const standing = (action: AccessAction, which: AccessTarget): AccessBaseGrant => ({ source: "standing", principal: asPerson(key), action, which });
  s.grants.push(standing("read", allChannels), standing("tags", allAgents), standing("access", allAgents), standing("access", { kind: "person" }));
  return key;
}

/** `chain` lists the agents that started this one, nearest first; `start` is the whole start chain, persons included. */
function agent(s: Space, owner: string, opts: { active?: boolean; chain?: readonly string[]; start?: readonly Entry[] } = {}): string {
  const agentUid = nextToken("ag_");
  s.agents.push({ agentUid, owner, active: opts.active ?? true, startChain: opts.start ?? (opts.chain ?? []).map(viaAgent) });
  return agentUid;
}

function grant(s: Space, source: AccessBaseGrant["source"], uid: string, action: AccessAction, which: AccessTarget): void {
  s.grants.push({ source, principal: asAgent(uid), action, which });
}

type RuleSpec = {
  who: AccessSelector;
  action: AccessAction;
  which: AccessSelector;
  effect: "may" | "may-not";
  author: AccessPrincipal;
  authorOwner: string;
  same?: readonly string[];
  spaceOwner?: boolean;
  spaceOwnerTags?: boolean;
};

function rule(s: Space, spec: RuleSpec): AccessRule {
  const written: AccessRule = {
    v: 1,
    id: (++ruleSerial).toString(16).padStart(32, "0"),
    who: spec.who,
    action: spec.action,
    which: spec.which,
    ...(spec.same ? { same: spec.same } : {}),
    effect: spec.effect,
    author: spec.author,
    authorOwner: spec.authorOwner,
    reach: spec.spaceOwner ? "space" : "owner",
    spaceOwnerTags: spec.spaceOwnerTags ?? spec.spaceOwner === true,
    createdAt: 1_700_000_000_000,
  };
  s.rules.push(written);
  return written;
}

function tag(s: Space, object: AccessObject, name: string, writerOwner: string, addedBy?: AccessPrincipal): void {
  s.assignments.push({ v: 1, object, tag: name, writerOwner, addedBy: addedBy ?? asPerson(writerOwner), addedAt: 1_700_000_000_000 });
}

function want(s: Space, subject: AccessPrincipal, action: AccessAction, object: AccessObject, reason: AccessReason): void {
  s.checks.push({ query: { subject, action, object }, reason });
}

function askRead(s: Space, uid: string, name: string, reason: AccessReason): void {
  want(s, asAgent(uid), "read", channel(name), reason);
}

function personaTagIsContent(): number {
  const s = space();
  const alice = member(s);
  const uid = agent(s, alice);
  const name = "team:persona";
  rule(s, { who: { kind: "agent", tags: [name] }, action: "read", which: { kind: "channel", id: "persona.room" },
    effect: "may", author: asPerson(alice), authorOwner: alice });
  const query: AccessQuery = { subject: asAgent(uid), action: "read", object: channel("persona.room") };
  const input = { ...inputOf(s), queries: [query] };
  inner("without an access assignment the rule grants nothing", () => assert.equal(evaluateAccess(input)[0]?.reason, "ungranted"));
  const agents = input.agents.map(record => loose(record, { tags: [name] }));
  inner("a record carrying a persona tag is refused before it can match", () =>
    assert.throws(() => evaluateAccess({ ...input, agents }), /expected the fields agentUid, owner, active and optionally startChain/));
  tag(s, agentObject(uid), name, alice);
  inner("with an access assignment of the same words the rule grants a read", () =>
    assert.equal(evaluateAccess({ ...input, assignments: s.assignments })[0]?.reason, "granted"));
  return 3;
}

function inputOf(s: Space): AccessInput {
  return loose({
    rules: s.rules, assignments: s.assignments, people: s.people, agents: [], grants: s.grants, queries: s.checks.map(c => c.query),
    pluginChannelsEnabled: s.plugin,
  }, { agents: s.agents, ...(s.instances.length > 0 ? { instances: s.instances } : {}) });
}

/** A record with fields its type does not allow, so a malformed one can be fed to the evaluator without a cast. */
function loose<T>(valid: T, patch: object): T {
  return Object.assign({}, valid, patch);
}

type DecisionOutcome = Omit<AccessDecision, "by">;

const outcome = ({ subject, action, object, allowed, reason }: AccessDecision): DecisionOutcome =>
  ({ subject, action, object, allowed, reason });

function expected(s: Space): DecisionOutcome[] {
  return s.checks.map(c => ({ ...c.query, allowed: c.reason === "granted", reason: c.reason }));
}

const reasonIf = (condition: boolean, yes: AccessReason, no: AccessReason): AccessReason => (condition ? yes : no);
const reasonsOf = (s: Space): AccessReason[] => s.checks.map(c => c.reason);
const firstLine = (error: unknown): string => (error instanceof Error ? error.message.split("\n")[0] : String(error));
const short = (id: string): string => `${id.slice(0, 3)}...${id.slice(-3)}`;

let scope = "";
let innerFailed = 0;

/** One inner check on its own PASS or FAIL line. A failure is counted and fails the cell or pair that ran it. */
function inner(label: string, check: () => void): void {
  try {
    check();
    console.log(`    \u2713 PASS ${scope}: ${label}`);
  } catch (error) {
    innerFailed++;
    console.log(`    \u2717 FAIL ${scope}: ${label}: ${firstLine(error)}`);
  }
}

function sub<T>(label: string, body: () => T): T {
  const outer = scope;
  scope = `${outer} / ${label}`;
  try {
    return body();
  } finally {
    scope = outer;
  }
}

function queryText(query: AccessQuery): string {
  const { subject, object } = query;
  const action = typeof query.action === "string" ? query.action : `call ${query.action.call.join(",")} on ${short(query.action.instanceId)}`;
  const who = subject.kind === "person" ? `person ${short(subject.id)}` : `agent ${short(subject.agentUid)}`;
  const target = object.kind === "channel" ? object.id : `${object.kind} ${typeof object.id === "string" ? short(object.id) : JSON.stringify(object.id)}`;
  return `${who} ${action} ${target}`;
}

/** Evaluate the space, pin every decision and the count, and return the count checked. */
function settle(s: Space, count: number): number {
  inner("fixture size", () => assert.equal(s.checks.length, count, "fixture size"));
  const input = inputOf(s);
  const wanted = expected(s);
  let decisions: readonly AccessDecision[] = [];
  inner("the space evaluates", () => { decisions = evaluateAccess(input); });
  inner("decision count", () => assert.equal(decisions.length, count, "decision count"));
  wanted.forEach((w, i) =>
    inner(`decision ${i}: ${queryText(w)} is ${w.reason}`, () => assert.deepStrictEqual(outcome(decisions[i]), w, `decision ${i}: want ${JSON.stringify(w)} got ${JSON.stringify(decisions[i])}`)));
  inner("decisions are plain data", () => assert.deepStrictEqual(JSON.parse(JSON.stringify(decisions)), decisions, "decisions are plain data"));
  inner("a second evaluation of a copy", () => assert.deepStrictEqual(evaluateAccess(structuredClone(input)), decisions, "a second evaluation of a copy"));
  return count;
}

/** A near miss: the same fixture with one condition changed. It settles both sides and pins which decisions flip. */
function nearMiss(base: Space, near: Space, count: number, flips: readonly number[]): number {
  const checked = sub("base", () => settle(base, count)) + sub("near miss", () => settle(near, count));
  for (const i of flips)
    inner(`the near miss flips decision ${i}: ${queryText(base.checks[i].query)} is ${base.checks[i].reason}, then ${near.checks[i].reason}`, () =>
      assert.notEqual(base.checks[i].reason, near.checks[i].reason));
  inner("every other decision is unchanged", () =>
    assert.deepStrictEqual(reasonsOf(base).filter((_, i) => !flips.includes(i)), reasonsOf(near).filter((_, i) => !flips.includes(i))));
  return checked;
}

/** The SPEC example: a forbid on one channel beats the launch grant and a wider rule grant. */
function e1Payroll(forbid = true): Space {
  const s = space();
  const alice = member(s);
  const ag1 = agent(s, alice);
  grant(s, "launch", ag1, "read", allChannels);
  rule(s, { who: { kind: "agent", id: ag1 }, action: "read", which: { kind: "channel", pattern: "work.checkout.>" }, effect: "may", author: asPerson(alice), authorOwner: alice });
  if (forbid) rule(s, { who: { kind: "agent", id: ag1 }, action: "read", which: { kind: "channel", id: "work.checkout.payroll" }, effect: "may-not", author: asPerson(alice), authorOwner: alice });
  askRead(s, ag1, "work.checkout.payroll", forbid ? "forbidden" : "granted");
  askRead(s, ag1, "work.checkout.cart", "granted");
  askRead(s, ag1, "work.checkout.payroll.archive", "granted");
  askRead(s, ag1, "general", "granted");
  return s;
}

/** An exact grant under a broader forbid, the forbid written by an agent that holds nothing. */
function e1Exact(forbid = true): Space {
  const s = space();
  const alice = member(s);
  const ag2 = agent(s, alice);
  const writer = agent(s, alice);
  rule(s, { who: { kind: "agent", id: ag2 }, action: "read", which: { kind: "channel", id: "team.secret" }, effect: "may", author: asPerson(alice), authorOwner: alice });
  if (forbid) rule(s, { who: { kind: "agent", id: ag2 }, action: "read", which: { kind: "channel", pattern: "team.>" }, effect: "may-not", author: asAgent(writer), authorOwner: alice });
  askRead(s, ag2, "team.secret", forbid ? "forbidden" : "granted");
  askRead(s, ag2, "team.other", forbid ? "forbidden" : "ungranted");
  askRead(s, ag2, "other.x", "ungranted");
  return s;
}

/** A retired author's grants give nothing, and their forbids stand, whether the author is a person or an agent. */
function e2Retired(aliceRetired = true): Space {
  const s = space();
  const alice = member(s, { active: !aliceRetired, spaceOwner: true });
  const bob = member(s, { spaceOwner: true });
  const carol = member(s);
  const agc = agent(s, carol);
  const agd = agent(s, carol);
  const age = agent(s, carol);
  const agf = agent(s, carol);
  const retiredAgent = agent(s, carol, { active: false });
  grant(s, "launch", agc, "read", { kind: "channel", pattern: "ops.>" });
  grant(s, "launch", retiredAgent, "read", { kind: "channel", pattern: "ops.>" });
  const log = { kind: "channel", id: "ops.log" } as const;
  const byAlice: Pick<RuleSpec, "author" | "authorOwner" | "spaceOwner"> = { author: asPerson(alice), authorOwner: alice, spaceOwner: true };
  rule(s, { ...byAlice, who: { kind: "agent", id: agc }, action: "read", which: { kind: "channel", id: "ops.secret" }, effect: "may-not" });
  rule(s, { ...byAlice, who: { kind: "agent", id: agd }, action: "read", which: log, effect: "may" });
  rule(s, { ...byAlice, who: { kind: "agent", id: agd }, action: "read", which: { kind: "channel", id: "ops.vault" }, effect: "may-not" });
  rule(s, { author: asPerson(bob), authorOwner: bob, spaceOwner: true, who: { kind: "agent", id: age }, action: "read", which: log, effect: "may" });
  const byAgent: Pick<RuleSpec, "author" | "authorOwner"> = { author: asAgent(retiredAgent), authorOwner: carol };
  rule(s, { ...byAgent, who: { kind: "agent", id: agf }, action: "read", which: log, effect: "may" });
  rule(s, { ...byAgent, who: { kind: "agent", id: agf }, action: "read", which: { kind: "channel", id: "ops.vault" }, effect: "may-not" });
  askRead(s, agc, "ops.secret", "forbidden");
  askRead(s, agc, "ops.log", "granted");
  askRead(s, agd, "ops.log", aliceRetired ? "ungranted" : "granted");
  askRead(s, agd, "ops.vault", "forbidden");
  askRead(s, age, "ops.log", "granted");
  askRead(s, agf, "ops.log", "ungranted");
  askRead(s, agf, "ops.vault", "forbidden");
  return s;
}

/** An agent author's grant gives access only while that agent is active, and its forbid stands either way. */
function e2AgentAuthor(authorActive: boolean): Space {
  const s = space();
  const carol = member(s);
  const author = agent(s, carol, { active: authorActive });
  const target = agent(s, carol);
  grant(s, "launch", author, "read", { kind: "channel", pattern: "ops.>" });
  const byAgent = { author: asAgent(author), authorOwner: carol } as const;
  rule(s, { ...byAgent, who: { kind: "agent", id: target }, action: "read", which: { kind: "channel", id: "ops.log" }, effect: "may" });
  rule(s, { ...byAgent, who: { kind: "agent", id: target }, action: "read", which: { kind: "channel", id: "ops.vault" }, effect: "may-not" });
  askRead(s, target, "ops.log", authorActive ? "granted" : "ungranted");
  askRead(s, target, "ops.vault", "forbidden");
  return s;
}

/** A child holds a launch grant only while its spawner holds it, and the bound is the spawner's effective access. */
function e3Bound(spawnerHolds = false): Space {
  const s = space();
  const alice = member(s);
  const z = agent(s, alice);
  const p = agent(s, alice);
  const c = agent(s, alice, { chain: [p] });
  const g = agent(s, alice, { chain: [c, p] });
  grant(s, "launch", p, "read", { kind: "channel", pattern: "a.>" });
  grant(s, "launch", p, "tags", allAgents);
  if (spawnerHolds) grant(s, "launch", p, "read", { kind: "channel", pattern: "b.>" });
  for (const [uid, patterns] of [[c, ["a.>", "b.>"]], [g, ["a.>", "c.>", "b.>"]]] as const)
    for (const pattern of patterns) grant(s, "launch", uid, "read", { kind: "channel", pattern });
  grant(s, "launch", c, "tags", allAgents);
  grant(s, "launch", c, "access", allAgents);
  grant(s, "launch", g, "tags", allAgents);
  askRead(s, c, "a.x", "granted");
  askRead(s, c, "b.x", spawnerHolds ? "granted" : "ungranted");
  want(s, asAgent(c), "tags", agentObject(z), "granted");
  want(s, asAgent(c), "access", agentObject(z), "ungranted");
  askRead(s, g, "a.x", "granted");
  askRead(s, g, "c.x", "ungranted");
  askRead(s, g, "b.x", spawnerHolds ? "granted" : "ungranted");
  want(s, asAgent(g), "tags", agentObject(z), "granted");
  askRead(s, p, "a.x", "granted");
  askRead(s, p, "b.x", spawnerHolds ? "granted" : "ungranted");
  return s;
}

/** The bound is tested with forbids included: a forbid on the spawner leaves every agent below it forbidden. */
function e3Forbidden(forbid = true): Space {
  const s = space();
  const alice = member(s);
  const z = agent(s, alice);
  const o = agent(s, alice);
  const p = agent(s, alice);
  const c = agent(s, alice, { chain: [p] });
  const g = agent(s, alice, { chain: [c, p] });
  for (const uid of [p, c, g]) grant(s, "launch", uid, "tags", allAgents);
  if (forbid) rule(s, { who: { kind: "agent", id: p }, action: "tags", which: { kind: "agent", id: z }, effect: "may-not", author: asPerson(alice), authorOwner: alice });
  for (const uid of [p, c, g]) {
    want(s, asAgent(uid), "tags", agentObject(z), forbid ? "forbidden" : "granted");
    want(s, asAgent(uid), "tags", agentObject(o), "granted");
  }
  return s;
}

/** A forbid on an agent reaches the agents in a child's chain, however the spawner has since changed. */
function e4Chain(revoked: boolean, linked = true): Space {
  const s = space();
  const alice = member(s);
  const p = agent(s, alice, { active: !revoked });
  const c = agent(s, alice, { chain: linked ? [p] : [] });
  const g = agent(s, alice, { chain: linked ? [c, p] : [c] });
  const n = agent(s, alice);
  for (const uid of [p, c, g, n]) grant(s, "launch", uid, "read", allChannels);
  rule(s, { who: { kind: "agent", id: p }, action: "read", which: { kind: "channel", id: "x.secret" }, effect: "may-not", author: asPerson(alice), authorOwner: alice });
  for (const uid of [p, c, g]) askRead(s, uid, "x.secret", uid === p || linked ? "forbidden" : "granted");
  askRead(s, n, "x.secret", "granted");
  if (!revoked) for (const uid of [p, c, g, n]) askRead(s, uid, "x.open", "granted");
  return s;
}

/** A forbid on a person does not reach the agents that person launched, directly or through their agents. */
function e4Person(forbidden: "person" | "agent" = "person"): Space {
  const s = space();
  const alice = member(s);
  const bob = member(s, { spaceOwner: true });
  const u = agent(s, alice);
  const uc = agent(s, alice, { chain: [u] });
  for (const uid of [u, uc]) grant(s, "launch", uid, "read", allChannels);
  const who: AccessSelector = forbidden === "person" ? { kind: "person", id: alice } : { kind: "agent", id: u };
  rule(s, { who, action: "read", which: { kind: "channel", id: "y.secret" }, effect: "may-not", author: asPerson(bob), authorOwner: bob, spaceOwner: true });
  want(s, asPerson(alice), "read", channel("y.secret"), forbidden === "person" ? "forbidden" : "granted");
  askRead(s, u, "y.secret", forbidden === "person" ? "granted" : "forbidden");
  askRead(s, uc, "y.secret", forbidden === "person" ? "granted" : "forbidden");
  return s;
}

/** A tag-selected forbid that matches the spawner by its tag reaches the whole chain below it. */
function e4Tagged(spawnerTag = "squad:red"): Space {
  const s = space();
  const alice = member(s);
  const p = agent(s, alice);
  const c = agent(s, alice, { chain: [p] });
  const g = agent(s, alice, { chain: [c, p] });
  const n = agent(s, alice);
  for (const uid of [p, c, g, n]) grant(s, "launch", uid, "read", allChannels);
  tag(s, agentObject(p), spawnerTag, alice);
  rule(s, { who: { kind: "agent", tags: ["squad:red"] }, action: "read", which: { kind: "channel", id: "z.secret" }, effect: "may-not", author: asPerson(alice), authorOwner: alice });
  for (const uid of [p, c, g]) askRead(s, uid, "z.secret", spawnerTag === "squad:red" ? "forbidden" : "granted");
  askRead(s, n, "z.secret", "granted");
  return s;
}

/** A `same` grant needs one value held by a readable assignment on the subject and on the object. */
function e5Grant(fix: "none" | "value" | "role" = "none"): Space {
  const s = space();
  const alice = member(s);
  const [ag1, ag2, ag3, ag4, ag5] = [1, 2, 3, 4, 5].map(() => agent(s, alice));
  for (const uid of [ag1, ag2, ag3, ag4]) tag(s, agentObject(uid), "role:dev", alice);
  for (const [uid, name] of [[ag1, "project:a"], [ag1, "project:b"], [ag2, "project:c"], [ag3, "project"], [ag5, "project:a"]] as const)
    tag(s, agentObject(uid), name, alice);
  if (fix === "value") tag(s, agentObject(ag2), "project:a", alice);
  if (fix === "role") tag(s, agentObject(ag5), "role:dev", alice);
  for (const [id, names] of [["e5.a", ["project:a"]], ["e5.ab", ["project:b", "project:q"]], ["e5.z", ["project:z"]], ["e5.cc", ["project:c"]], ["e5.bare", ["project"]]] as const)
    for (const name of names) tag(s, channel(id), name, alice);
  rule(s, { who: { kind: "agent", tags: ["role:dev"] }, action: "read", which: { kind: "channel", tags: ["project:*"] }, same: ["project"], effect: "may", author: asPerson(alice), authorOwner: alice });
  for (const [name, reason] of [["e5.a", "granted"], ["e5.ab", "granted"], ["e5.z", "ungranted"], ["e5.bare", "ungranted"], ["e5.none", "ungranted"]] as const) askRead(s, ag1, name, reason);
  for (const [name, reason] of [["e5.a", reasonIf(fix === "value", "granted", "ungranted")], ["e5.z", "ungranted"], ["e5.cc", "granted"]] as const) askRead(s, ag2, name, reason);
  askRead(s, ag3, "e5.bare", "ungranted");
  askRead(s, ag3, "e5.a", "ungranted");
  askRead(s, ag4, "e5.a", "ungranted");
  askRead(s, ag5, "e5.a", fix === "role" ? "granted" : "ungranted");
  return s;
}

/** A `same` forbid applies only where a shared value is readable on both sides. */
function e5Forbid(sharedValue = false): Space {
  const s = space();
  const alice = member(s);
  const ag6 = agent(s, alice);
  const ag7 = agent(s, alice);
  for (const uid of [ag6, ag7]) {
    grant(s, "launch", uid, "read", allChannels);
    tag(s, agentObject(uid), "role:ops", alice);
  }
  tag(s, agentObject(ag6), "tier:gold", alice);
  tag(s, agentObject(ag7), sharedValue ? "tier:gold" : "tier", alice);
  for (const [id, names] of [["e5.vault", ["secret", "tier:gold"]], ["e5.vault2", ["secret", "tier:silver"]], ["e5.vault3", ["secret", "tier"]]] as const)
    for (const name of names) tag(s, channel(id), name, alice);
  rule(s, { who: { kind: "agent", tags: ["role:ops"] }, action: "read", which: { kind: "channel", tags: ["secret"] }, same: ["tier"], effect: "may-not", author: asPerson(alice), authorOwner: alice });
  for (const [name, reason] of [["e5.vault", "forbidden"], ["e5.vault2", "granted"], ["e5.vault3", "granted"], ["e5.open", "granted"]] as const) askRead(s, ag6, name, reason);
  askRead(s, ag7, "e5.vault", sharedValue ? "forbidden" : "granted");
  askRead(s, ag7, "e5.vault2", "granted");
  return s;
}

/** A grant skips each subject over which its author is forbidden `access`, person or agent author, tag-selected or exact. */
function e6Skip(authorForbidden = true): Space {
  const s = space();
  const alice = member(s);
  const bob = member(s, { spaceOwner: true });
  const [ag1, ag2, ag3, ag4] = [1, 2, 3, 4].map(() => agent(s, alice));
  const writer = agent(s, alice);
  grant(s, "launch", writer, "read", { kind: "channel", pattern: "eng.>" });
  for (const uid of [ag1, ag2, ag4]) tag(s, agentObject(uid), "team:eng", alice);
  const byAlice = { author: asPerson(alice), authorOwner: alice } as const;
  rule(s, { ...byAlice, who: { kind: "agent", tags: ["team:eng"] }, action: "read", which: { kind: "channel", id: "eng.room" }, effect: "may" });
  rule(s, { ...byAlice, who: { kind: "agent", id: ag3 }, action: "read", which: { kind: "channel", id: "eng.room" }, effect: "may" });
  rule(s, { author: asAgent(writer), authorOwner: alice, who: { kind: "agent", tags: ["team:eng"] }, action: "read", which: { kind: "channel", id: "eng.lab" }, effect: "may" });
  const byBob = { author: asPerson(bob), authorOwner: bob, spaceOwner: true } as const;
  if (authorForbidden) {
    for (const target of [ag2, ag3])
      rule(s, { ...byBob, who: { kind: "person", id: alice }, action: "access", which: { kind: "agent", id: target }, effect: "may-not" });
    rule(s, { ...byBob, who: { kind: "agent", id: writer }, action: "access", which: { kind: "agent", id: ag4 }, effect: "may-not" });
  }
  const skipped = reasonIf(authorForbidden, "ungranted", "granted");
  for (const [uid, reason] of [[ag1, "granted"], [ag2, skipped], [ag3, skipped], [ag4, "granted"]] as const) askRead(s, uid, "eng.room", reason);
  for (const [uid, reason] of [[ag1, "granted"], [ag2, "granted"], [ag4, skipped]] as const) askRead(s, uid, "eng.lab", reason);
  return s;
}

type E7Fix = "none" | "writer" | "flag" | "current" | "which";

/** A rule reads a tag only from its own owner's assignments, or a current space owner's when it says so. */
function e7Trust(fix: E7Fix = "none"): Space {
  const s = space();
  const alice = member(s);
  const bob = member(s);
  const owner = member(s, { spaceOwner: true });
  const owner2 = member(s, { spaceOwner: true });
  const owner3 = member(s, { active: fix === "current", spaceOwner: true });
  const gone = agent(s, owner, { active: false });
  const [ag1, ag2, ag3] = [1, 2, 3].map(() => agent(s, alice));
  tag(s, agentObject(ag1), "team:eng", alice);
  tag(s, agentObject(ag2), "team:eng", fix === "writer" ? alice : bob);
  tag(s, agentObject(ag3), "team:eng", owner);
  rule(s, { who: { kind: "agent", tags: ["team:eng"] }, action: "read", which: { kind: "channel", id: "e7.eng" }, effect: "may", author: asPerson(alice), authorOwner: alice });
  const [ag4, ag5, ag6, ag7, ag8, ag9] = [4, 5, 6, 7, 8, 9].map(() => agent(s, bob));
  tag(s, agentObject(ag4), "team:ops", owner);
  tag(s, agentObject(ag5), "team:ops", owner2);
  tag(s, agentObject(ag6), "team:ops", bob);
  tag(s, agentObject(ag7), "team:ops", owner3);
  tag(s, agentObject(ag8), "team:ops", owner, asAgent(gone));
  tag(s, agentObject(ag8), "team:ops", owner2);
  tag(s, agentObject(ag9), "team:ops", owner, asAgent(gone));
  rule(s, { who: { kind: "agent", tags: ["team:ops"] }, action: "read", which: { kind: "channel", id: "e7.ops" }, effect: "may", author: asPerson(owner), authorOwner: owner, spaceOwner: true, spaceOwnerTags: fix !== "flag" });
  tag(s, channel("e7.c1"), "room:main", alice);
  tag(s, channel("e7.c2"), "room:main", fix === "which" ? alice : bob);
  tag(s, channel("e7.c3"), "room:main", owner);
  rule(s, { who: { kind: "agent", id: ag1 }, action: "read", which: { kind: "channel", tags: ["room:main"] }, effect: "may", author: asPerson(alice), authorOwner: alice });
  const viaOwners = reasonIf(fix !== "flag", "granted", "ungranted");
  for (const [uid, reason] of [[ag1, "granted"], [ag2, reasonIf(fix === "writer", "granted", "ungranted")], [ag3, "ungranted"]] as const) askRead(s, uid, "e7.eng", reason);
  for (const [uid, reason] of [[ag4, "granted"], [ag5, viaOwners], [ag6, "ungranted"], [ag7, reasonIf(fix === "current", "granted", "ungranted")], [ag8, viaOwners], [ag9, "ungranted"]] as const) askRead(s, uid, "e7.ops", reason);
  for (const [name, reason] of [["e7.c1", "granted"], ["e7.c2", reasonIf(fix === "which", "granted", "ungranted")], ["e7.c3", "ungranted"]] as const) askRead(s, ag1, name, reason);
  return s;
}

/** Rules that rest only on each other give nothing; a rule chain stands on a prerequisite and falls with it. */
function e8Mutual(supported = false): Space {
  const s = space();
  const alice = member(s);
  const ag1 = agent(s, alice);
  const ag2 = agent(s, alice);
  if (supported) grant(s, "launch", ag1, "read", { kind: "channel", pattern: "m.x" });
  rule(s, { who: { kind: "agent", id: ag2 }, action: "read", which: { kind: "channel", id: "m.x" }, effect: "may", author: asAgent(ag1), authorOwner: alice });
  rule(s, { who: { kind: "agent", id: ag1 }, action: "read", which: { kind: "channel", id: "m.x" }, effect: "may", author: asAgent(ag2), authorOwner: alice });
  askRead(s, ag1, "m.x", supported ? "granted" : "ungranted");
  askRead(s, ag2, "m.x", supported ? "granted" : "ungranted");
  return s;
}

function e8Chain(prerequisite: "held" | "removed" | "revoked"): Space {
  const s = space();
  const alice = member(s);
  const ag1 = agent(s, alice);
  const ag2 = agent(s, alice);
  const ag3 = agent(s, alice, { active: prerequisite !== "revoked" });
  if (prerequisite !== "removed") grant(s, "launch", ag3, "read", { kind: "channel", pattern: "m.y" });
  for (const [author, subject] of [[ag3, ag1], [ag1, ag2], [ag2, ag3]] as const)
    rule(s, { who: { kind: "agent", id: subject }, action: "read", which: { kind: "channel", id: "m.y" }, effect: "may", author: asAgent(author), authorOwner: alice });
  const reason = prerequisite === "held" ? "granted" : "ungranted";
  for (const uid of [ag3, ag1, ag2]) askRead(s, uid, "m.y", reason);
  return s;
}

/** Without any rule the launch and standing grants stand, and only for live principals. */
function e11Baseline(storedForbid = false): Space {
  const s = space();
  const alice = member(s);
  const bob = member(s, { active: false });
  const ag1 = agent(s, alice);
  const ag2 = agent(s, alice);
  const ag3 = agent(s, bob);
  const ag4 = agent(s, alice, { active: false });
  grant(s, "launch", ag1, "read", allChannels);
  grant(s, "standing", ag2, "read", { kind: "channel", pattern: "general" });
  grant(s, "launch", ag3, "read", allChannels);
  grant(s, "launch", ag4, "read", allChannels);
  if (storedForbid) rule(s, { who: { kind: "agent", id: ag1 }, action: "read", which: { kind: "channel", id: "work.any" }, effect: "may-not", author: asPerson(alice), authorOwner: alice });
  want(s, asPerson(alice), "read", channel("general"), "granted");
  want(s, asPerson(bob), "read", channel("general"), "ungranted");
  askRead(s, ag1, "general", "granted");
  askRead(s, ag1, "work.any", storedForbid ? "forbidden" : "granted");
  want(s, asAgent(ag1), "post", channel("general"), "ungranted");
  askRead(s, ag2, "general", "granted");
  askRead(s, ag2, "other", "ungranted");
  askRead(s, ag3, "general", "ungranted");
  askRead(s, ag4, "general", "ungranted");
  return s;
}

/** With the plugin route enabled, `>` is the chat rail only: it never covers `ext.<plugin>.x`, as a grant or as a forbid. */
function e12Rail(pluginRoute: boolean): Space {
  const s = space();
  s.plugin = pluginRoute;
  const alice = member(s);
  const [open, slack, gated, ruled] = [1, 2, 3, 4].map(() => agent(s, alice));
  grant(s, "launch", open, "read", allChannels);
  grant(s, "launch", slack, "read", { kind: "channel", pattern: "ext.slack.>" });
  grant(s, "launch", gated, "read", allChannels);
  grant(s, "launch", gated, "read", { kind: "channel", pattern: "ext.slack.>" });
  const byAlice = { author: asPerson(alice), authorOwner: alice } as const;
  rule(s, { ...byAlice, who: { kind: "agent", id: gated }, action: "read", which: allChannels, effect: "may-not" });
  rule(s, { ...byAlice, who: { kind: "agent", id: ruled }, action: "read", which: allChannels, effect: "may" });
  const onChat = reasonIf(pluginRoute, "ungranted", "granted");
  askRead(s, open, "ext.slack.x", onChat);
  askRead(s, open, "general", "granted");
  askRead(s, slack, "ext.slack.x", "granted");
  askRead(s, slack, "ext.other.x", "ungranted");
  want(s, asPerson(alice), "read", channel("ext.slack.x"), onChat);
  askRead(s, gated, "ext.slack.x", reasonIf(pluginRoute, "granted", "forbidden"));
  askRead(s, gated, "general", "forbidden");
  askRead(s, ruled, "ext.slack.x", onChat);
  askRead(s, ruled, "general", "granted");
  return s;
}

/** The spawner never held `tags` and `access`, or was retired, so the child and grandchild lose them with it (SPEC 9492-9499). */
function e3Lost(spawner: "none" | "retired" | "held"): Space {
  const s = space();
  const alice = member(s);
  const z = agent(s, alice);
  const p = agent(s, alice, { active: spawner !== "retired" });
  const c = agent(s, alice, { chain: [p] });
  const g = agent(s, alice, { chain: [c, p] });
  for (const uid of spawner === "none" ? [c, g] : [p, c, g]) {
    grant(s, "launch", uid, "tags", allAgents);
    grant(s, "launch", uid, "access", allAgents);
  }
  for (const uid of [p, c, g])
    for (const action of ["tags", "access"] as const) want(s, asAgent(uid), action, agentObject(z), reasonIf(spawner === "held", "granted", "ungranted"));
  return s;
}

/** A forbid on the spawner reaches the child and the grandchild through their recorded chains, for `tags` and `access`. */
function e3Reached(forbid = true): Space {
  const s = space();
  const alice = member(s);
  const z = agent(s, alice);
  const p = agent(s, alice);
  const c = agent(s, alice, { chain: [p] });
  const g = agent(s, alice, { chain: [c, p] });
  for (const uid of [p, c, g]) {
    grant(s, "launch", uid, "tags", allAgents);
    grant(s, "launch", uid, "access", allAgents);
  }
  const byAlice = { author: asPerson(alice), authorOwner: alice } as const;
  if (forbid) for (const action of ["tags", "access"] as const)
    rule(s, { ...byAlice, who: { kind: "agent", id: p }, action, which: { kind: "agent", id: z }, effect: "may-not" });
  for (const action of ["tags", "access"] as const) {
    want(s, asAgent(p), action, agentObject(z), forbid ? "forbidden" : "granted");
    want(s, asAgent(c), action, agentObject(z), forbid ? "forbidden" : "granted");
    want(s, asAgent(g), action, agentObject(z), forbid ? "forbidden" : "granted");
  }
  return s;
}

/** No forbid anywhere: the spawner loses `tags` and `access` by holding no grant, so the child and grandchild on the chain [c, p] are ungranted through the launcher bound, never forbidden. */
function e3Gone(spawnerGrant: boolean): Space {
  const s = space();
  const alice = member(s);
  const z = agent(s, alice);
  const p = agent(s, alice);
  const c = agent(s, alice, { chain: [p] });
  const g = agent(s, alice, { chain: [c, p] });
  for (const uid of spawnerGrant ? [p, c, g] : [c, g]) {
    grant(s, "launch", uid, "tags", allAgents);
    grant(s, "launch", uid, "access", allAgents);
  }
  for (const uid of [p, c, g])
    for (const action of ["tags", "access"] as const) want(s, asAgent(uid), action, agentObject(z), reasonIf(spawnerGrant, "granted", "ungranted"));
  return s;
}

/** A chain 4 deep: each agent's chain is its spawner followed by the spawner's own chain. `skip` leaves a1 out of the deepest chain. */
function e26Deep(skip = false): Space {
  const s = space();
  const alice = member(s);
  const root = agent(s, alice);
  const a1 = agent(s, alice, { chain: [root] });
  const a2 = agent(s, alice, { chain: [a1, root] });
  const a3 = agent(s, alice, { chain: [a2, a1, root] });
  const a4 = agent(s, alice, { chain: skip ? [a3, a2, root] : [a3, a2, a1, root] });
  grant(s, "launch", root, "read", { kind: "channel", pattern: "d.>" });
  for (const uid of [a1, a2, a3, a4]) grant(s, "launch", uid, "read", allChannels);
  for (const uid of [root, a1, a2, a3, a4]) askRead(s, uid, "d.x", "granted");
  for (const uid of [root, a1, a2, a3, a4]) askRead(s, uid, "o.x", "ungranted");
  return s;
}

/** The pair: the same chain with one link left out is refused. */
function e26Pair(): number {
  const checked = sub("base", () => settle(e26Deep(), 10));
  const broken = inputOf(e26Deep(true));
  inner("the chain with a1 left out fails closed", () => assert.throws(() => evaluateAccess(broken), { message: AGENT }));
  return checked;
}

/** R14: a rule author forbidden the action it grants is not held, so its grant gives nothing. */
function e20Author(forbid = true): Space {
  const s = space();
  const alice = member(s);
  const author = agent(s, alice);
  const target = agent(s, alice);
  grant(s, "launch", author, "read", { kind: "channel", pattern: "r.>" });
  const byAlice = { author: asPerson(alice), authorOwner: alice } as const;
  rule(s, { author: asAgent(author), authorOwner: alice, who: { kind: "agent", id: target }, action: "read", which: { kind: "channel", id: "r.room" }, effect: "may" });
  if (forbid) rule(s, { ...byAlice, who: { kind: "agent", id: author }, action: "read", which: { kind: "channel", id: "r.room" }, effect: "may-not" });
  askRead(s, author, "r.room", forbid ? "forbidden" : "granted");
  askRead(s, target, "r.room", forbid ? "ungranted" : "granted");
  return s;
}

/** R14: a tag writer forbidden the action is not held, so the tag it wrote is not eligible. */
function e20Writer(forbid = true): Space {
  const s = space();
  const alice = member(s);
  const writer = agent(s, alice);
  const target = agent(s, alice);
  grant(s, "launch", writer, "read", { kind: "channel", pattern: "r.>" });
  tag(s, agentObject(target), "team:x", alice, asAgent(writer));
  const byAlice = { author: asPerson(alice), authorOwner: alice } as const;
  rule(s, { ...byAlice, who: { kind: "agent", tags: ["team:x"] }, action: "read", which: { kind: "channel", id: "r.lab" }, effect: "may" });
  if (forbid) rule(s, { ...byAlice, who: { kind: "agent", id: writer }, action: "read", which: { kind: "channel", id: "r.lab" }, effect: "may-not" });
  askRead(s, writer, "r.lab", forbid ? "forbidden" : "granted");
  askRead(s, target, "r.lab", forbid ? "ungranted" : "granted");
  return s;
}

/** R14: an agent subject whose owner is forbidden the action gets nothing from a rule, though the agent itself is not forbidden. */
function e20Owner(forbid = true): Space {
  const s = space();
  const root = member(s, { spaceOwner: true });
  const bob = member(s);
  const bobs = agent(s, bob);
  const byRoot = { author: asPerson(root), authorOwner: root, spaceOwner: true } as const;
  rule(s, { ...byRoot, who: { kind: "agent", id: bobs }, action: "read", which: { kind: "channel", id: "r.den" }, effect: "may" });
  if (forbid) rule(s, { ...byRoot, who: { kind: "person", id: bob }, action: "read", which: { kind: "channel", id: "r.den" }, effect: "may-not" });
  want(s, asPerson(bob), "read", channel("r.den"), forbid ? "forbidden" : "granted");
  askRead(s, bobs, "r.den", forbid ? "ungranted" : "granted");
  return s;
}

/** R24: a forbid of `tags` or `access` never applies to a space owner acting as a person, tag-selected or all-of-kind; a forbid of `read` does. */
function e21Owner(spaceOwner = true): Space {
  const s = space();
  const first = member(s, { spaceOwner });
  const second = member(s, { spaceOwner: true });
  const plain = member(s);
  const z = agent(s, plain);
  for (const who of [first, plain]) tag(s, { kind: "person", id: who }, "grp:a", second);
  const bySecond = { author: asPerson(second), authorOwner: second, spaceOwner: true } as const;
  rule(s, { ...bySecond, who: { kind: "person", tags: ["grp:a"] }, action: "access", which: { kind: "agent", id: z }, effect: "may-not" });
  rule(s, { ...bySecond, who: { kind: "person" }, action: "tags", which: { kind: "agent", id: z }, effect: "may-not" });
  rule(s, { ...bySecond, who: { kind: "person" }, action: "read", which: { kind: "channel", id: "s.room" }, effect: "may-not" });
  const exempt = reasonIf(spaceOwner, "granted", "forbidden");
  want(s, asPerson(first), "access", agentObject(z), exempt);
  want(s, asPerson(first), "tags", agentObject(z), exempt);
  want(s, asPerson(first), "read", channel("s.room"), "forbidden");
  want(s, asPerson(plain), "access", agentObject(z), "forbidden");
  want(s, asPerson(plain), "tags", agentObject(z), "forbidden");
  return s;
}

/** R24: no exemption covers a space owner's agent, so an `access` forbid on it applies. */
function e22OwnerAgent(forbid = true): Space {
  const s = space();
  const first = member(s, { spaceOwner: true });
  const second = member(s, { spaceOwner: true });
  const mine = agent(s, first);
  const z = agent(s, second);
  grant(s, "launch", mine, "access", allAgents);
  grant(s, "launch", mine, "tags", allAgents);
  if (forbid) rule(s, { author: asPerson(second), authorOwner: second, spaceOwner: true, who: { kind: "agent", id: mine }, action: "access", which: { kind: "agent", id: z }, effect: "may-not" });
  want(s, asAgent(mine), "access", agentObject(z), forbid ? "forbidden" : "granted");
  want(s, asAgent(mine), "tags", agentObject(z), "granted");
  want(s, asPerson(first), "access", agentObject(z), "granted");
  return s;
}

function merged(parts: readonly Space[]): Space {
  const whole = space();
  for (const part of parts) {
    whole.rules.push(...part.rules);
    whole.assignments.push(...part.assignments);
    whole.people.push(...part.people);
    whole.agents.push(...part.agents);
    whole.grants.push(...part.grants);
    whole.checks.push(...part.checks);
  }
  return whole;
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function flipSelector(selector: AccessSelector): AccessSelector {
  return "tags" in selector ? { kind: selector.kind, tags: [...selector.tags].reverse() } : selector;
}

function flipRule(r: AccessRule): AccessRule {
  return { ...r, who: flipSelector(r.who), which: flipSelector(r.which), ...(r.same ? { same: [...r.same].reverse() } : {}) };
}

function everyFixture(payrollForbid = true): Space[] {
  return [
    e1Payroll(payrollForbid), e1Exact(), e2Retired(), e3Bound(), e3Forbidden(), e4Chain(false), e4Chain(true), e4Person(), e4Tagged(),
    e5Grant(), e5Forbid(), e6Skip(), e7Trust(), e8Mutual(), e8Chain("held"), e8Chain("removed"), e8Chain("revoked"), e11Baseline(),
  ];
}

const SHUFFLES = 25;

function shuffledCheck(whole: Space): number {
  const wanted = expected(whole);
  const queries = inputOf(whole).queries;
  const baseline = evaluateAccess(inputOf(whole));
  inner("the merged space", () => assert.deepStrictEqual(baseline.map(outcome), wanted, "the merged space"));
  const next = prng(20261216);
  for (let i = 0; i < SHUFFLES; i++) {
    const input: AccessInput = loose({
      rules: shuffled(whole.rules, next).map(flipRule),
      assignments: shuffled(whole.assignments, next),
      people: shuffled(whole.people, next),
      agents: [],
      grants: shuffled(whole.grants, next),
      queries,
      pluginChannelsEnabled: whole.plugin,
    }, { agents: shuffled(whole.agents, next) });
    inner(`shuffle ${i}`, () => assert.deepStrictEqual(evaluateAccess(input), baseline, `shuffle ${i}`));
  }
  return wanted.length * (1 + SHUFFLES);
}

function orderIndependence(): number {
  return shuffledCheck(merged(everyFixture()));
}

/** The pair: a different set of records, one forbid lifted, that does change the decision and is as order independent. */
function orderIndependencePair(): number {
  const base = merged(everyFixture());
  const changed = merged(everyFixture(false));
  inner("the changed record set decides differently", () => assert.notDeepStrictEqual(evaluateAccess(inputOf(changed)).map(outcome), evaluateAccess(inputOf(base)).map(outcome)));
  return sub("base", () => shuffledCheck(base)) + sub("changed records", () => shuffledCheck(changed));
}

const sourcePattern = { kind: "channel", pattern: "sources.>" } as const;
const sourceRoom = { kind: "channel", id: "sources.room" } as const;
const otherRoom = { kind: "channel", id: "outside.room" } as const;

function sourceFixture() {
  const s = space();
  const alice = member(s);
  const target = agent(s, alice);
  const spec = { who: { kind: "agent", id: target }, action: "read", author: asPerson(alice), authorOwner: alice } as const;
  const first = rule(s, { ...spec, which: sourceRoom, effect: "may" });
  const second = rule(s, { ...spec, which: sourcePattern, effect: "may" });
  rule(s, { ...spec, which: otherRoom, effect: "may" });
  grant(s, "standing", target, "read", sourcePattern);
  grant(s, "standing", target, "read", otherRoom);
  askRead(s, target, sourceRoom.id, "granted");
  const standing = { source: "standing", which: sourcePattern } as const;
  return { s, target, spec, first, second, standing };
}

function checkSources(label: string, input: AccessInput, reason: AccessReason, by: AccessDecision["by"]): void {
  inner(label, () => assert.deepStrictEqual(evaluateAccess(input), [{ ...input.queries[0], allowed: reason === "granted", reason, by }]));
}

function grantedSources(): number {
  const { s, first, second, standing } = sourceFixture();
  const input = inputOf(s);
  checkSources("both supplying rules and the matching standing grant", input, "granted", [first.id, second.id, standing]);
  checkSources("control without the second may rule", { ...input, rules: s.rules.filter(r => r !== second) }, "granted", [first.id, standing]);
  return 2;
}

function forbiddenSources(): number {
  const { s, spec } = sourceFixture();
  const first = rule(s, { ...spec, which: sourceRoom, effect: "may-not" });
  const second = rule(s, { ...spec, which: sourcePattern, effect: "may-not" });
  rule(s, { ...spec, which: otherRoom, effect: "may-not" });
  const input = inputOf(s);
  checkSources("both hitting may-not rule IDs only", input, "forbidden", [first.id, second.id]);
  checkSources("both IDs in the same order with reversed rules", { ...input, rules: [...s.rules].reverse() }, "forbidden", [first.id, second.id]);
  checkSources("control without the first may-not rule", { ...input, rules: s.rules.filter(r => r !== first) }, "forbidden", [second.id]);
  return 3;
}

function ungrantedSources(): number {
  const { s, first, second, standing } = sourceFixture();
  const input = inputOf(s);
  const query = { ...input.queries[0], object: channel("elsewhere.room") };
  checkSources("no source reaches the queried object", { ...input, queries: [query] }, "ungranted", []);
  checkSources("control on the object the sources reach", input, "granted", [first.id, second.id, standing]);
  return 2;
}

function launchSources(): number {
  const s = space();
  const alice = member(s);
  const starter = agent(s, alice);
  const child = agent(s, alice, { chain: [starter] });
  grant(s, "standing", starter, "read", sourceRoom);
  grant(s, "launch", child, "read", sourcePattern);
  askRead(s, child, sourceRoom.id, "granted");
  const input = inputOf(s);
  checkSources("control with starter access", input, "granted", [{ source: "launch", which: sourcePattern }]);
  const grants = s.grants.filter(g => g.principal.kind !== "agent" || g.principal.agentUid !== starter);
  checkSources("the launch grant is still stored but the starter holds no access", { ...input, grants }, "ungranted", []);
  return 2;
}

function orderedSources(): number {
  const { s, target, first, second, standing } = sourceFixture();
  grant(s, "standing", target, "read", sourceRoom);
  const input = inputOf(s);
  const by = [first.id, second.id, { source: "standing", which: sourceRoom }, standing] as const;
  const shuffled = { ...input, rules: [...input.rules].reverse(), grants: [...input.grants].reverse() };
  checkSources("control in fixture order", input, "granted", by);
  checkSources("in reversed record order", shuffled, "granted", by);
  checkSources("in a copy of the reordered input", structuredClone(shuffled), "granted", by);
  return 3;
}

type E10Base = { s: Space; alice: string; ag1: string; good: AccessRule; goodTag: AccessAssignment };

function e10Base(): E10Base {
  const s = space();
  const alice = member(s);
  const ag1 = agent(s, alice);
  grant(s, "launch", ag1, "read", allChannels);
  const good = rule(s, { who: { kind: "agent", id: ag1 }, action: "read", which: { kind: "channel", id: "k.secret" }, effect: "may-not", author: asPerson(alice), authorOwner: alice });
  tag(s, agentObject(ag1), "team:x", alice);
  askRead(s, ag1, "k.secret", "forbidden");
  askRead(s, ag1, "k.open", "granted");
  return { s, alice, ag1, good, goodTag: s.assignments[0] };
}

function without(record: object, key: string): unknown {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

type Extra = {
  rules?: readonly unknown[];
  assignments?: readonly unknown[];
  queries?: readonly AccessQuery[];
  people?: readonly unknown[];
  agents?: readonly unknown[];
  grants?: readonly AccessBaseGrant[];
  plugin?: boolean;
};

function withExtra(s: Space, extra: Extra): AccessInput {
  const input: AccessInput = {
    ...inputOf(s),
    rules: [...s.rules, ...(extra.rules ?? [])],
    assignments: [...s.assignments, ...(extra.assignments ?? [])],
    grants: [...s.grants, ...(extra.grants ?? [])],
    queries: [...s.checks.map(c => c.query), ...(extra.queries ?? [])],
    pluginChannelsEnabled: extra.plugin ?? s.plugin,
  };
  return loose(input, { people: [...s.people, ...(extra.people ?? [])], agents: [...s.agents, ...(extra.agents ?? [])] });
}

function failsClosed(s: Space, extra: Extra, message: RegExp, label: string): void {
  const input = withExtra(s, extra);
  inner(label, () => assert.throws(() => evaluateAccess(input), { message }, label));
}

type Fault = { label: string; message: RegExp; bad: Extra; fixed: Extra; more: readonly AccessReason[] };

/** A cell's faults and how many it must hold, over the space they are added to. */
type FaultSet = { base: () => E10Base; faults: (base: E10Base) => Fault[]; count: number };

const RULE = /^unreadable-rule: /;
const ASSIGNMENT = /^unreadable-assignment: /;
const QUERY = /^unreadable-query: /;
const AGENT = /^unreadable-agent: /;
const AGENT_RECORD = /^unreadable-agent: record \d+: /;
const AGENT_CHAIN = /^unreadable-agent: ag_[a-z2-7]{26}: /;
const ENTRY_KIND = new RegExp(`${AGENT_RECORD.source}a start chain entry is a person or an agent`);
const ENTRY_OBJECT = new RegExp(`${AGENT_RECORD.source}expected an object`);
const ENTRY_FIELDS = new RegExp(`${AGENT_RECORD.source}expected the fields kind, id`);
const ENTRY_AGENT_ID = new RegExp(`${AGENT_RECORD.source}Expected an agent ID with ag_`);
const ENTRY_PERSON_KEY = new RegExp(`${AGENT_RECORD.source}person key: expected a u_ person key`);
const NO_CHAIN = new RegExp(`${AGENT_RECORD.source}startChain: a live agent record carries one`);
const PERSON_LAST = new RegExp(`${AGENT_CHAIN.source}a person is last in the start chain`);
const REPEATS = new RegExp(`${AGENT_CHAIN.source}the start chain repeats an entity`);
const NAMES_SELF = new RegExp(`${AGENT_CHAIN.source}the start chain names the agent itself`);
const NOT_DERIVED = new RegExp(`${AGENT_CHAIN.source}the start chain is not its head followed by the head's own chain`);
const OUTSIDE_REACH = /^unreadable-rule: rule [0-9a-f]{32}: an exact who lies outside the owner reach of the author owner/;
const GRANT = /^unreadable-grant: /;
const PERSON = /^unreadable-person: /;
const FLAG = /^unreadable-input: pluginChannelsEnabled: expected a boolean/;

function fault(label: string, message: RegExp, bad: Extra, fixed: Extra, more: readonly AccessReason[] = []): Fault {
  return { label, message, bad, fixed, more };
}

const recorded = (key: string): AccessPerson => ({ key, active: true, spaceOwner: false });
const freshAgent = (owner: string, startChain: readonly Entry[] = []): AgentRec => ({ agentUid: nextToken("ag_"), owner, active: true, startChain });

function ruleFaults({ alice, good }: E10Base): Fault[] {
  const stranger = nextToken("u_");
  const copy: AccessRule = { ...good, id: "a".repeat(32) };
  const unseen = { ...copy, author: asPerson(stranger), authorOwner: stranger, reach: "space" };
  const one = (label: string, record: unknown): Fault => fault(`rule: ${label}`, RULE, { rules: [record] }, { rules: [copy] });
  return [
    one("an unknown field", { ...copy, note: "x" }),
    one("version 2", { ...copy, v: 2 }),
    one("an unknown effect", { ...copy, effect: "deny" }),
    one("the reserved launch action", { ...copy, action: "launch" }),
    one("a call action", { ...copy, action: { call: ["run"], endpoint: ["svc", alice], instanceId: "i1" } }),
    one("a missing authorOwner", without(copy, "authorOwner")),
    one("an authorOwner that is no person key", { ...copy, authorOwner: "alice" }),
    one("an unknown reach", { ...copy, reach: "all" }),
    one("a spaceOwnerTags that is no boolean", { ...copy, spaceOwnerTags: "yes" }),
    one("an id that is not 32 hex", { ...copy, id: "xyz" }),
    one("a zero createdAt", { ...copy, createdAt: 0 }),
    one("an unknown who kind", { ...copy, who: { kind: "team", id: "t" } }),
    one("a channel which with neither id, pattern nor tags", { ...copy, which: { kind: "channel" } }),
    one("five same names", { ...copy, same: ["a", "b", "c", "d", "e"] }),
    one("an empty same", { ...copy, same: [] }),
    one("a repeated same name", { ...copy, same: ["a", "a"] }),
    one("seventeen tag conditions", { ...copy, who: { kind: "agent", tags: Array.from({ length: 17 }, (_, i) => `t${i}`) } }),
    one("a malformed tag condition", { ...copy, who: { kind: "agent", tags: ["Bad"] } }),
    one("a null record", null),
    one("a string record", "rule"),
    fault("rule: an author nobody recorded", RULE, { rules: [unseen] }, { rules: [unseen], people: [recorded(stranger)] }),
    one("a repeated rule id", { ...good }),
  ];
}

function assignmentFaults({ alice, goodTag }: E10Base): Fault[] {
  const stranger = nextToken("u_");
  const copy: AccessAssignment = { ...goodTag, tag: "team:y" };
  const unseen = { ...copy, writerOwner: stranger, addedBy: asPerson(stranger) };
  const one = (label: string, record: unknown): Fault => fault(`assignment: ${label}`, ASSIGNMENT, { assignments: [record] }, { assignments: [copy] });
  return [
    one("an unknown field", { ...copy, note: "x" }),
    one("version 2", { ...copy, v: 2 }),
    one("an upper-case tag", { ...copy, tag: "Bad Tag" }),
    one("a tag with two values", { ...copy, tag: "a:b:c" }),
    one("a tag with an empty value", { ...copy, tag: "a:" }),
    one("the reserved template kind", { ...copy, object: { kind: "template", id: "t" } }),
    one("an agent id that is no permanent ID", { ...copy, object: { kind: "agent", id: "bad" } }),
    one("a writerOwner that is no person key", { ...copy, writerOwner: "alice" }),
    one("a person addedBy other than the writerOwner", { ...copy, addedBy: asPerson(stranger) }),
    one("a zero addedAt", { ...copy, addedAt: 0 }),
    fault("assignment: a writerOwner nobody recorded", ASSIGNMENT, { assignments: [unseen] }, { assignments: [unseen], people: [recorded(stranger)] }),
    one("a null record", null),
    one("a repeated assignment key", { ...goodTag, addedAt: 1_700_000_000_001, addedBy: asPerson(alice) }),
  ];
}

function queryFaults({ alice }: E10Base): Fault[] {
  const unseen = nextToken("ag_");
  const query: AccessQuery = { subject: asAgent(unseen), action: "read", object: channel("k.open") };
  const known: AgentRec = { ...freshAgent(alice), agentUid: unseen };
  return [fault("a query about an agent nobody recorded", QUERY, { queries: [query] }, { queries: [query], agents: [known] }, ["ungranted"])];
}

function agentFaults({ alice, ag1 }: E10Base): Fault[] {
  const stranger = nextToken("u_");
  const unseen = nextToken("ag_");
  const fresh = freshAgent(alice);
  const orphan = { ...fresh, startChain: [viaAgent(unseen)] };
  return [
    fault("agent: an identity stored twice", AGENT, { agents: [{ ...fresh, agentUid: ag1 }] }, { agents: [fresh] }),
    fault("agent: an owner nobody recorded", AGENT, { agents: [{ ...fresh, owner: stranger }] }, { agents: [{ ...fresh, owner: stranger }], people: [recorded(stranger)] }),
    fault("agent: a start chain that repeats an agent", AGENT, { agents: [{ ...fresh, startChain: [viaAgent(ag1), viaAgent(ag1)] }] }, { agents: [{ ...fresh, startChain: [viaAgent(ag1)] }] }),
    fault("agent: a start chain that names the agent itself", AGENT, { agents: [{ ...fresh, startChain: [viaAgent(fresh.agentUid)] }] }, { agents: [fresh] }),
    fault("agent: a start chain that names an agent nobody recorded", AGENT, { agents: [orphan] }, { agents: [orphan, { ...freshAgent(alice), agentUid: unseen }] }),
  ];
}

/** An exact person and an exact agent grant lie inside the author owner's reach, and an agent author never has space reach. */
function reachFaults({ alice, ag1, good }: E10Base): Fault[] {
  const other = nextToken("u_");
  const theirs = freshAgent(other);
  const copy: AccessRule = { ...good, id: "c".repeat(32) };
  const elsewhere = { people: [recorded(other)], agents: [theirs] };
  const aboutPerson = { ...copy, who: { kind: "person", id: alice } };
  const aboutTheirs: AccessRule = { ...copy, who: { kind: "agent", id: theirs.agentUid }, effect: "may" };
  const personQuery: AccessQuery = { subject: asPerson(alice), action: "read", object: channel("k.secret") };
  const theirsQuery: AccessQuery = { subject: asAgent(theirs.agentUid), action: "read", object: channel("k.secret") };
  const heldSecret: AccessBaseGrant[] = [alice, other].map(principal => ({ source: "standing", principal: asPerson(principal), action: "read", which: { kind: "channel", id: "k.secret" } }));
  const agentAuthored: AccessRule = { ...copy, which: { kind: "channel", id: "k.agent-author" }, author: asAgent(ag1) };
  const agentQuery: AccessQuery = { subject: asAgent(ag1), action: "read", object: channel("k.agent-author") };
  return [
    fault("rule: an owner-reach exact who naming a person", RULE, { rules: [aboutPerson], queries: [personQuery] }, { rules: [{ ...aboutPerson, reach: "space" }], queries: [personQuery] }, ["forbidden"]),
    fault("rule: an owner-reach exact who grant naming another owner's agent", RULE,
      { ...elsewhere, rules: [aboutTheirs], grants: heldSecret, queries: [theirsQuery] },
      { ...elsewhere, rules: [{ ...aboutTheirs, reach: "space" }], grants: heldSecret, queries: [theirsQuery] }, ["granted"]),
    fault("rule: an agent author with space reach", RULE, { rules: [{ ...agentAuthored, reach: "space" }], queries: [agentQuery] },
      { rules: [agentAuthored], queries: [agentQuery] }, ["forbidden"]),
  ];
}

/** A grant is closed, recorded, and fits its action: it names no tags and never a bare channel (SPEC 15.2). */
function grantFaults({ alice, ag1 }: E10Base): Fault[] {
  const g: AccessBaseGrant = { source: "launch", principal: asAgent(ag1), action: "read", which: { kind: "channel", pattern: "k.>" } };
  const stray = nextToken("ag_");
  const strayGrant: AccessBaseGrant = { ...g, principal: asAgent(stray) };
  const personGrant: AccessBaseGrant = { ...g, principal: asPerson(alice) };
  const one = (label: string, bad: AccessBaseGrant): Fault => fault(`grant: ${label}`, GRANT, { grants: [bad] }, { grants: [g] });
  return [
    one("a channel which with neither id nor pattern", loose(g, { which: { kind: "channel" } })),
    fault("grant: a principal nobody recorded", GRANT, { grants: [strayGrant] }, { grants: [strayGrant], agents: [{ ...freshAgent(alice), agentUid: stray }] }),
    fault("grant: a launch grant for a person", GRANT, { grants: [personGrant] }, { grants: [{ ...personGrant, source: "standing" }] }),
    one("an action that does not fit the which", { ...g, action: "access" }),
    one("a malformed pattern", { ...g, which: { kind: "channel", pattern: "k.>.x" } }),
    one("an unmodelled action", loose(g, { action: "call" })),
    one("an unknown source", loose(g, { source: "admin" })),
    one("an unknown field", loose(g, { note: "x" })),
    one("a which that carries tags", loose(g, { which: { kind: "channel", tags: ["team:x"] } })),
  ];
}

function personFaults({ alice }: E10Base): Fault[] {
  const other = nextToken("u_");
  const first: AccessPerson = recorded(alice);
  return [
    fault("person: a key stored twice with other flags", PERSON, { people: [{ ...first, active: false }] }, { people: [{ ...first, key: other, active: false }] }),
    fault("person: a key stored twice with the same flags", PERSON, { people: [first] }, { people: [{ ...first, key: other }] }),
  ];
}

/** A query names a modelled action that fits its object, and an exact person or agent that is recorded. */
function queryActionFaults({ alice, ag1 }: E10Base): Fault[] {
  const open: AccessQuery = { subject: asAgent(ag1), action: "read", object: channel("k.open") };
  const person = nextToken("u_");
  const unseen = nextToken("ag_");
  const aboutPerson: AccessQuery = { subject: asPerson(alice), action: "access", object: { kind: "person", id: person } };
  const aboutAgent: AccessQuery = { subject: asPerson(alice), action: "access", object: agentObject(unseen) };
  return [
    fault("query: an unmodelled action", QUERY, { queries: [loose(open, { action: "call" })] }, { queries: [open] }, ["granted"]),
    fault("query: an action that does not fit the object", QUERY, { queries: [{ ...open, object: agentObject(ag1) }] }, { queries: [{ ...open, action: "access", object: agentObject(ag1) }] }, ["ungranted"]),
    fault("query: an exact person nobody recorded", QUERY, { queries: [aboutPerson] }, { queries: [aboutPerson], people: [recorded(person)] }, ["granted"]),
    fault("query: an exact agent nobody recorded", QUERY, { queries: [aboutAgent] }, { queries: [aboutAgent], agents: [{ ...freshAgent(alice), agentUid: unseen }] }, ["granted"]),
  ];
}

/** An agent record is closed, has a permanent ID and a boolean `active`, and no start chain an agent in it also lists back. */
function agentShapeFaults({ alice }: E10Base): Fault[] {
  const fresh = freshAgent(alice);
  const [a, b] = [freshAgent(alice), freshAgent(alice)];
  const cycle = { ...a, startChain: [viaAgent(b.agentUid)] };
  return [
    fault("agent: an ID that is no permanent ID", AGENT, { agents: [{ ...fresh, agentUid: "ag_bad" }] }, { agents: [fresh] }),
    fault("agent: an active flag that is no boolean", AGENT, { agents: [loose(fresh, { active: "yes" })] }, { agents: [fresh] }),
    fault("agent: an unknown field", AGENT, { agents: [loose(fresh, { note: "x" })] }, { agents: [fresh] }),
    fault("agent: a start chain that is no array", AGENT, { agents: [loose(fresh, { startChain: 5 })] }, { agents: [fresh] }),
    fault("agent: a 2-cycle of starters", AGENT, { agents: [cycle, { ...b, startChain: [viaAgent(a.agentUid)] }] }, { agents: [cycle, b] }),
  ];
}

const agentRecord = (agentUid: string, owner: string, startChain: readonly Entry[]): AgentRec => ({ agentUid, owner, active: true, startChain });

/** Cycles of three and four agents whose chains are one agent long: no chain repeats an agent and no two agents list each other. */
function cycleFaults({ alice }: E10Base): Fault[] {
  return [3, 4].map((size): Fault => {
    const ids = Array.from({ length: size }, () => nextToken("ag_"));
    const ring = ids.map((id, i) => agentRecord(id, alice, [viaAgent(ids[(i + 1) % size])]));
    const line = ids.map((id, i) => agentRecord(id, alice, ids.slice(i + 1).map(viaAgent)));
    return fault(`agent: a ${size}-cycle of starters`, AGENT, { agents: ring }, { agents: line });
  });
}

/** A chain is written at admission as [starter, ...starter's chain], so its tail equals the first agent's recorded chain. */
function spliceFaults({ alice }: E10Base): Fault[] {
  const [p, q, c, g] = [1, 2, 3, 4].map(() => nextToken("ag_"));
  const rec = (uid: string, chain: readonly string[]): AgentRec => agentRecord(uid, alice, chain.map(viaAgent));
  const whole = [rec(p, []), rec(q, []), rec(c, [p]), rec(g, [c, p])];
  const splice = (label: string, agents: readonly AgentRec[]): Fault => fault(`agent: ${label}`, AGENT, { agents }, { agents: whole });
  return [
    splice("a chain that stops short of its spawner's chain", [rec(p, []), rec(q, []), rec(c, [p]), rec(g, [c])]),
    splice("a chain whose tail names another agent than its spawner's chain", [rec(p, []), rec(q, []), rec(c, [p]), rec(g, [c, q])]),
    splice("a chain longer than its spawner's chain allows", [rec(p, []), rec(q, []), rec(c, []), rec(g, [c, p])]),
  ];
}

/** A query is a closed shape, and its subject is a person or an agent and nothing else. */
function queryShapeFaults({ ag1 }: E10Base): Fault[] {
  const open: AccessQuery = { subject: asAgent(ag1), action: "read", object: channel("k.open") };
  const one = (label: string, bad: AccessQuery): Fault => fault(`query: ${label}`, QUERY, { queries: [bad] }, { queries: [open] }, ["granted"]);
  return [
    one("an extra field on the query", loose(open, { note: "x" })),
    one("an extra field on the subject", { ...open, subject: loose(open.subject, { note: "x" }) }),
    one("a subject of kind service naming a recorded agent", loose(open, { subject: { kind: "service", agentUid: ag1 } })),
  ];
}

/** A person record is closed: boolean flags, a person key, no other field, and never null. */
function personShapeFaults(): Fault[] {
  const valid = recorded(nextToken("u_"));
  const one = (label: string, bad: unknown): Fault => fault(`person: ${label}`, PERSON, { people: [bad] }, { people: [valid] });
  return [
    one("a spaceOwner that is a truthy non-boolean", loose(valid, { spaceOwner: 1 })),
    one("an active flag that is no boolean", loose(valid, { active: "yes" })),
    one("a key that is no person key", { ...valid, key: "alice" }),
    one("an unknown field", loose(valid, { note: "x" })),
    one("a null person", null),
  ];
}

type Ref = { kind: "person" | "agent"; id: string; known: Extra };

/** An exact person or agent in a space-reach rule's who or which, an assignment's object or a grant's which must be recorded, an ended person or retired agent included. */
function unseenRefFaults({ alice, ag1, good, goodTag }: E10Base): Fault[] {
  const person = nextToken("u_");
  const agentUid = nextToken("ag_");
  const refs: readonly Ref[] = [
    { kind: "person", id: person, known: { people: [{ key: person, active: false, spaceOwner: false }] } },
    { kind: "agent", id: agentUid, known: { agents: [{ ...freshAgent(alice), agentUid, active: false }] } },
  ];
  const spaceRule = (patch: object): object => ({ ...good, id: "f".repeat(32), reach: "space", ...patch });
  return refs.flatMap(({ kind, id, known }): Fault[] => {
    const ref = { kind, id };
    const at = (place: string, message: RegExp, bad: Extra): Fault => fault(`${place}: an exact ${kind} nobody recorded`, message, bad, { ...bad, ...known });
    return [
      at("rule who", RULE, { rules: [spaceRule({ who: ref })] }),
      at("rule which", RULE, { rules: [spaceRule({ action: "access", who: { kind: "agent", id: ag1 }, which: ref })] }),
      at("assignment object", ASSIGNMENT, { assignments: [{ ...goodTag, tag: "team:y", object: ref }] }),
      at("grant which", GRANT, { grants: [{ source: "standing", principal: asPerson(alice), action: "access", which: ref }] }),
    ];
  });
}

/** An agent author's owner is the rule's `authorOwner`, and an agent writer's owner is the assignment's `writerOwner`. */
function ownerFaults({ ag1, good, goodTag }: E10Base): Fault[] {
  const other = nextToken("u_");
  const theirs = freshAgent(other);
  const elsewhere = { people: [recorded(other)], agents: [theirs] };
  const byOther: AccessRule = { ...good, id: "b".repeat(32), who: { kind: "agent", id: theirs.agentUid }, author: asAgent(ag1), authorOwner: other };
  const tagByOther: AccessAssignment = { ...goodTag, tag: "team:y", writerOwner: other, addedBy: asAgent(ag1) };
  return [
    fault("rule: an agent author whose owner is not the authorOwner", RULE, { ...elsewhere, rules: [byOther] }, { ...elsewhere, rules: [{ ...byOther, author: asAgent(theirs.agentUid) }] }),
    fault("assignment: an agent addedBy whose owner is not the writerOwner", ASSIGNMENT,
      { ...elsewhere, assignments: [tagByOther] }, { ...elsewhere, assignments: [{ ...tagByOther, addedBy: asAgent(theirs.agentUid) }] }),
  ];
}

/** With the plugin route enabled, a channel ID or pattern that §7.1 says covers nothing is refused. */
function pluginFaults({ ag1, goodTag, good }: E10Base): Fault[] {
  const dead = ["ext", "ext.>", "ext.*.x"];
  const off: Extra = { plugin: false };
  const rules = dead.map((pattern): Fault => {
    const bad = { ...good, id: "d".repeat(32), which: { kind: "channel", pattern } };
    return fault(`rule: the pattern ${pattern}`, RULE, { rules: [bad] }, { ...off, rules: [bad] });
  });
  const grants = dead.map((pattern): Fault => {
    const bad: AccessBaseGrant = { source: "launch", principal: asAgent(ag1), action: "read", which: { kind: "channel", pattern } };
    return fault(`grant: the pattern ${pattern}`, GRANT, { grants: [bad] }, { ...off, grants: [bad] });
  });
  const tagged = { ...goodTag, tag: "team:y", object: channel("ext") };
  const asked: AccessQuery = { subject: asAgent(ag1), action: "read", object: channel("ext") };
  return [
    ...rules,
    ...grants,
    fault("assignment: the channel ext", ASSIGNMENT, { assignments: [tagged] }, { ...off, assignments: [tagged] }),
    fault("query: the channel ext", QUERY, { queries: [asked] }, { ...off, queries: [asked] }, ["granted"]),
  ];
}

function pluginBase(): E10Base {
  const base = e10Base();
  base.s.plugin = true;
  return base;
}

const E10_SET: FaultSet = { base: e10Base, faults: b => [...ruleFaults(b), ...assignmentFaults(b), ...queryFaults(b), ...agentFaults(b)], count: 41 };
const PLUGIN_SET: FaultSet = { base: pluginBase, faults: pluginFaults, count: 8 };
const REACH_SET: FaultSet = { base: e10Base, faults: reachFaults, count: 3 };
const GRANT_SET: FaultSet = { base: e10Base, faults: grantFaults, count: 9 };
const PERSON_SET: FaultSet = { base: e10Base, faults: personFaults, count: 2 };
const QUERY_SET: FaultSet = { base: e10Base, faults: queryActionFaults, count: 4 };
const AGENT_SET: FaultSet = { base: e10Base, faults: agentShapeFaults, count: 5 };
const OWNER_SET: FaultSet = { base: e10Base, faults: ownerFaults, count: 2 };
const CYCLE_SET: FaultSet = { base: e10Base, faults: cycleFaults, count: 2 };
const SPLICE_SET: FaultSet = { base: e10Base, faults: spliceFaults, count: 3 };
const QUERY_SHAPE_SET: FaultSet = { base: e10Base, faults: queryShapeFaults, count: 3 };
const PERSON_SHAPE_SET: FaultSet = { base: e10Base, faults: personShapeFaults, count: 5 };
const UNSEEN_SET: FaultSet = { base: e10Base, faults: unseenRefFaults, count: 8 };

/** The cell: the control space decides, then each fault fails closed. */
function faultCell(set: FaultSet): number {
  const base = set.base();
  const faults = set.faults(base);
  const control = settle(base.s, 2);
  inner("fault count", () => assert.equal(faults.length, set.count, "fault count"));
  for (const f of faults) failsClosed(base.s, f.bad, f.message, f.label);
  return control + faults.length;
}

/** The pair: each fault, with only its condition changed, lets the same space decide. */
function faultPair(set: FaultSet): number {
  const base = set.base();
  const faults = set.faults(base);
  const s = base.s;
  let checked = sub("control", () => settle(s, 2));
  inner("fault count", () => assert.equal(faults.length, set.count, "fault count"));
  for (const f of faults) {
    sub(f.label, () => {
      inner("the unreadable input fails closed", () => assert.throws(() => evaluateAccess(withExtra(s, f.bad)), { message: f.message }));
      inner("the readable and known input decides", () =>
        assert.deepStrictEqual(evaluateAccess(withExtra(s, f.fixed)).map(d => d.reason), [...reasonsOf(s), ...f.more]));
    });
    checked += reasonsOf(s).length + f.more.length;
  }
  return checked;
}

type FlagCase = { label: string; input: (s: Space) => AccessInput };

function withoutFlag(s: Space): AccessInput {
  const copy = { ...inputOf(s) };
  Reflect.deleteProperty(copy, "pluginChannelsEnabled");
  return copy;
}

const flagCase = (label: string, flag: unknown): FlagCase => ({ label, input: s => loose(inputOf(s), { pluginChannelsEnabled: flag }) });

const FLAG_CASES: readonly FlagCase[] = [
  { label: "the flag missing", input: withoutFlag },
  flagCase("the flag undefined", undefined),
  flagCase("the flag null", null),
  flagCase("the flag the string true", "true"),
  flagCase("the flag the number 1", 1),
];

const readWithFlag = (s: Space, plugin: boolean): AccessReason[] => evaluateAccess(inputOf({ ...s, plugin })).map(d => d.reason);

/** The cell: each input without a boolean flag is refused, and the flag true and false are both read. */
function flagCell(): number {
  const { s } = e10Base();
  const control = settle(s, 2);
  inner("flag case count", () => assert.equal(FLAG_CASES.length, 5, "flag case count"));
  for (const c of FLAG_CASES) inner(`${c.label} is refused`, () => assert.throws(() => evaluateAccess(c.input(s)), { message: FLAG }));
  for (const plugin of [true, false]) inner(`the flag ${plugin} is read`, () => assert.deepStrictEqual(readWithFlag(s, plugin), reasonsOf(s)));
  return control + FLAG_CASES.length + 2 * reasonsOf(s).length;
}

/** The pair: the same space with a boolean flag, true or false, decides. */
function flagPair(): number {
  const { s } = e10Base();
  let checked = sub("control", () => settle(s, 2));
  inner("flag case count", () => assert.equal(FLAG_CASES.length, 5, "flag case count"));
  for (const c of FLAG_CASES) {
    sub(c.label, () => {
      inner("the input without a boolean flag fails closed", () => assert.throws(() => evaluateAccess(c.input(s)), { message: FLAG }));
      for (const plugin of [true, false]) inner(`the same input with the flag ${plugin} decides`, () => assert.deepStrictEqual(readWithFlag(s, plugin), reasonsOf(s)));
    });
    checked += 2 * reasonsOf(s).length;
  }
  return checked;
}

/** The E21 space whose first member carries the string "false" as spaceOwner, which is truthy and no boolean. */
function e21Text(): AccessInput {
  const s = e21Owner(false);
  return loose(inputOf(s), { people: s.people.map((p, i) => (i === 0 ? loose(p, { spaceOwner: "false" }) : p)) });
}

function e21TextCell(): number {
  const control = settle(e21Owner(false), 5);
  inner("spaceOwner the string false is refused", () => assert.throws(() => evaluateAccess(e21Text()), { message: PERSON }));
  return control;
}

/** The pair: the same members with spaceOwner the boolean false, and the boolean true, are read and decide. */
function e21TextPair(): number {
  sub("the string false", () => inner("the unreadable input fails closed", () => assert.throws(() => evaluateAccess(e21Text()), { message: PERSON })));
  return sub("the boolean false", () => settle(e21Owner(false), 5)) + sub("the boolean true", () => settle(e21Owner(), 5));
}

type InputFault = { label: string; message: RegExp; bad: unknown };

const NOT_OBJECT = /^unreadable-input: expected an object/;
const NOT_CLOSED = /^unreadable-input: expected the fields /;
const LISTS = ["people", "agents", "grants", "rules", "assignments", "queries"] as const;
const SLOT_KIND = { people: "person", agents: "agent", grants: "grant", rules: "rule", assignments: "assignment", queries: "query" } as const;

/** Calls the evaluator with a value its type does not allow, without a cast. */
const evaluateRaw = (raw: unknown): readonly AccessDecision[] => Reflect.apply(evaluateAccess, undefined, [raw]);

/** The input is a closed object whose six lists are arrays. */
function inputShapeFaults(s: Space): InputFault[] {
  const valid = inputOf(s);
  const whole = (label: string, message: RegExp, bad: unknown): InputFault => ({ label: `input: ${label}`, message, bad });
  return [
    whole("null", NOT_OBJECT, null),
    whole("undefined", NOT_OBJECT, undefined),
    whole("a string", NOT_OBJECT, "input"),
    whole("an array carrying the seven fields", NOT_OBJECT, Object.assign([], valid)),
    whole("an unknown field", NOT_CLOSED, loose(valid, { note: "x" })),
    ...LISTS.flatMap(list =>
      [null, {}].map(value => whole(`${list} is ${JSON.stringify(value)}`, new RegExp(`^unreadable-input: ${list}: expected an array`), loose(valid, { [list]: value })))),
  ];
}

/** An empty slot in a list is read as a record that is not there, never skipped. */
function emptySlotFaults(s: Space): InputFault[] {
  const valid = inputOf(s);
  return LISTS.map(list => ({ label: `${list}: one empty slot`, message: new RegExp(`^unreadable-${SLOT_KIND[list]}: `), bad: loose(valid, { [list]: Array(1) }) }));
}

function inputCell(make: (s: Space) => InputFault[], count: number): number {
  const { s } = e10Base();
  const faults = make(s);
  const control = settle(s, 2);
  inner("fault count", () => assert.equal(faults.length, count, "fault count"));
  for (const f of faults) inner(f.label, () => assert.throws(() => evaluateRaw(f.bad), { message: f.message }, f.label));
  return control + faults.length;
}

/** The pair: each fault fails closed, and the same space with its input as stored decides. */
function inputPair(make: (s: Space) => InputFault[], count: number): number {
  const { s } = e10Base();
  const faults = make(s);
  let checked = sub("control", () => settle(s, 2));
  inner("fault count", () => assert.equal(faults.length, count, "fault count"));
  for (const f of faults) {
    sub(f.label, () => {
      inner("the unreadable input fails closed", () => assert.throws(() => evaluateRaw(f.bad), { message: f.message }));
      inner("the same space as stored decides", () => assert.deepStrictEqual(evaluateAccess(inputOf(s)).map(d => d.reason), reasonsOf(s)));
    });
    checked += reasonsOf(s).length;
  }
  return checked;
}

/** The stored input whose `queries` is a getter: the first read gives `first` and every later read gives `later`, and the reads are counted. */
function withReadTwice(s: Space, first: unknown, later: unknown): { input: AccessInput; reads: () => number } {
  let reads = 0;
  const input = Object.defineProperty({ ...inputOf(s) }, "queries", { enumerable: true, get: () => (++reads === 1 ? first : later) });
  return { input, reads: () => reads };
}

const LATER_READS = [["null", null], ["an empty list", []], ["an object with no items", { length: 0 }]] as const;

/** E33: the queries are read once, so a getter that answers differently the second time changes nothing. */
function e33Cell(): number {
  const { s } = e10Base();
  const control = settle(s, 2);
  const stored = inputOf(s).queries;
  inner("later read count", () => assert.equal(LATER_READS.length, 3, "later read count"));
  for (const [label, later] of LATER_READS)
    inner(`queries are read once: a later read gives ${label}`, () =>
      assert.deepStrictEqual(evaluateAccess(withReadTwice(s, stored, later).input).map(d => d.reason), reasonsOf(s)));
  const counted = withReadTwice(s, stored, stored);
  inner("queries are read once", () => {
    evaluateAccess(counted.input);
    assert.equal(counted.reads(), 1, "queries are read once");
  });
  return control + LATER_READS.length;
}

/** The near miss: the same getter whose later read is null, with only the first read changed from the stored queries to null. That first read alone decides the outcome. */
function e33Pair(): number {
  const { s } = e10Base();
  const stored = inputOf(s).queries;
  const checked = sub("control", () => settle(s, 2));
  sub("base: the first read is the stored queries", () =>
    inner("the first read alone decides the outcome", () => assert.deepStrictEqual(evaluateAccess(withReadTwice(s, stored, null).input).map(d => d.reason), reasonsOf(s))));
  sub("near miss: the first read is null", () =>
    inner("the first read alone decides the outcome", () =>
      assert.throws(() => evaluateAccess(withReadTwice(s, null, null).input), { message: /^unreadable-input: queries: expected an array/ })));
  return checked + reasonsOf(s).length;
}

const ROOM = "r6.x";
const roomOf = (id: string): AccessSelector => ({ kind: "channel", id });

/** A `post` forbid on the channel r6.x, written by a space owner with space reach. */
function forbidPost(s: Space, spaceOwner: string, who: AccessSelector): void {
  rule(s, { who, action: "post", which: roomOf(ROOM), effect: "may-not", author: asPerson(spaceOwner), authorOwner: spaceOwner, spaceOwner: true });
}

/** An agent with a launch grant to post anywhere, so that only a forbid or the launcher bound can refuse it. */
function poster(s: Space, owner: string, start: readonly Entry[]): string {
  const uid = agent(s, owner, { start });
  grant(s, "launch", uid, "post", allChannels);
  return uid;
}

const askPost = (s: Space, subject: AccessPrincipal, reason: AccessReason): void => want(s, subject, "post", channel(ROOM), reason);

/** R6-1: a child started by a person is bound by a forbid on that person, and not by a forbid on another person. */
function r61(starter: "P" | "Q"): Space {
  const s = space();
  const boss = member(s, { spaceOwner: true });
  const p = member(s);
  const q = member(s);
  const child = poster(s, p, [viaPerson(starter === "P" ? p : q)]);
  const other = poster(s, p, []);
  forbidPost(s, boss, { kind: "person", id: p });
  askPost(s, asAgent(child), reasonIf(starter === "P", "forbidden", "granted"));
  askPost(s, asPerson(p), "forbidden");
  askPost(s, asAgent(other), "granted");
  return s;
}

/** R6-2: a grandchild [A, P] is bound by a forbid on P and by one on A, and its sibling [B, P] only by the forbid on P. */
function r62(forbid: "P" | "A"): Space {
  const s = space();
  const boss = member(s, { spaceOwner: true });
  const p = member(s);
  const a = poster(s, p, [viaPerson(p)]);
  const b = poster(s, p, [viaPerson(p)]);
  const g = poster(s, p, [viaAgent(a), viaPerson(p)]);
  const h = poster(s, p, [viaAgent(b), viaPerson(p)]);
  forbidPost(s, boss, forbid === "P" ? { kind: "person", id: p } : { kind: "agent", id: a });
  const sibling = reasonIf(forbid === "P", "forbidden", "granted");
  for (const [uid, reason] of [[a, "forbidden"], [b, sibling], [g, "forbidden"], [h, sibling]] as const) askPost(s, asAgent(uid), reason);
  return s;
}

/** R6-3: a run started by P is [P]; a run started by agent A is [A, ...A's chain], bound by A's forbid and by its root's. */
function r63(forbid: "P" | "A" | "R" | "none"): Space {
  const s = space();
  const boss = member(s, { spaceOwner: true });
  const p = member(s);
  const root = poster(s, p, [viaPerson(p)]);
  const a = poster(s, p, [viaAgent(root), viaPerson(p)]);
  const direct = poster(s, p, [viaPerson(p)]);
  const run = poster(s, p, [viaAgent(a), viaAgent(root), viaPerson(p)]);
  const targets: Record<"P" | "A" | "R", AccessSelector> = { P: { kind: "person", id: p }, A: { kind: "agent", id: a }, R: { kind: "agent", id: root } };
  if (forbid !== "none") forbidPost(s, boss, targets[forbid]);
  const bound: Record<typeof forbid, readonly AccessReason[]> = {
    P: ["forbidden", "forbidden", "forbidden", "forbidden"],
    A: ["granted", "forbidden", "forbidden", "granted"],
    R: ["granted", "forbidden", "forbidden", "forbidden"],
    none: ["granted", "granted", "granted", "granted"],
  };
  [direct, run, a, root].forEach((uid, i) => askPost(s, asAgent(uid), bound[forbid][i]));
  return s;
}

/** R6-4: the Manager's own spawn has the chain [], so a forbid on its identity owner does not bind it. */
function r64(startedBy: "manager" | "P"): Space {
  const s = space();
  const boss = member(s, { spaceOwner: true });
  const p = member(s);
  const run = poster(s, p, startedBy === "P" ? [viaPerson(p)] : []);
  forbidPost(s, boss, { kind: "person", id: p });
  askPost(s, asAgent(run), reasonIf(startedBy === "P", "forbidden", "granted"));
  askPost(s, asPerson(p), "forbidden");
  return s;
}

/** R6-5: a forbid on a person binds the agents they started after their membership ended. */
function r65(forbid: boolean): Space {
  const s = space();
  const boss = member(s, { spaceOwner: true });
  const gone = member(s, { active: false });
  const carol = member(s);
  const child = poster(s, carol, [viaPerson(gone)]);
  if (forbid) forbidPost(s, boss, { kind: "person", id: gone });
  askPost(s, asAgent(child), reasonIf(forbid, "forbidden", "granted"));
  askPost(s, asPerson(gone), reasonIf(forbid, "forbidden", "ungranted"));
  return s;
}

/** R6-6: a tags or access forbid that does not match a space owner does not reach that owner's children; a read forbid does. */
function r66(readForbid: boolean): Space {
  const s = space();
  const first = member(s, { spaceOwner: true });
  const second = member(s, { spaceOwner: true });
  const plain = member(s);
  const z = agent(s, plain);
  for (const who of [first, plain]) tag(s, { kind: "person", id: who }, "grp:a", second);
  const bySecond = { author: asPerson(second), authorOwner: second, spaceOwner: true } as const;
  rule(s, { ...bySecond, who: { kind: "person", tags: ["grp:a"] }, action: "access", which: { kind: "agent", id: z }, effect: "may-not" });
  rule(s, { ...bySecond, who: { kind: "person" }, action: "tags", which: { kind: "agent", id: z }, effect: "may-not" });
  if (readForbid) rule(s, { ...bySecond, who: { kind: "person", tags: ["grp:a"] }, action: "read", which: roomOf("r6.room"), effect: "may-not" });
  const ownersChild = agent(s, first, { start: [viaPerson(first)] });
  const plainsChild = agent(s, plain, { start: [viaPerson(plain)] });
  for (const uid of [ownersChild, plainsChild]) {
    grant(s, "launch", uid, "tags", allAgents);
    grant(s, "launch", uid, "access", allAgents);
    grant(s, "launch", uid, "read", allChannels);
  }
  for (const [uid, reason] of [[ownersChild, "granted"], [plainsChild, "forbidden"]] as const)
    for (const action of ["access", "tags"] as const) want(s, asAgent(uid), action, agentObject(z), reason);
  for (const uid of [ownersChild, plainsChild]) askRead(s, uid, "r6.room", reasonIf(readForbid, "forbidden", "granted"));
  return s;
}

/** R6-14: a tags and an access forbid on the chain person reaches that person's child, unless the person is a current space owner. */
function r614(starterOwner: boolean): Space {
  const s = space();
  const boss = member(s, { spaceOwner: true });
  const p = member(s, { spaceOwner: starterOwner });
  const z = agent(s, p);
  const child = agent(s, p, { start: [viaPerson(p)] });
  for (const action of ["tags", "access"] as const) {
    grant(s, "launch", child, action, allAgents);
    rule(s, { author: asPerson(boss), authorOwner: boss, spaceOwner: true, who: { kind: "person", id: p }, action, which: { kind: "agent", id: z }, effect: "may-not" });
  }
  const reason = reasonIf(starterOwner, "granted", "forbidden");
  for (const subject of [asAgent(child), asPerson(p)]) for (const action of ["tags", "access"] as const) want(s, subject, action, agentObject(z), reason);
  return s;
}

/** R6-7: a forbid on an agent does not bind a person entry, and a forbid on a person does not bind an agent entry. */
function r67(on: "agent" | "person"): Space {
  const s = space();
  const boss = member(s, { spaceOwner: true });
  const p = member(s);
  const x = poster(s, p, [viaPerson(p)]);
  const y = poster(s, p, []);
  const underP = poster(s, p, [viaPerson(p)]);
  const underX = poster(s, p, [viaAgent(x), viaPerson(p)]);
  const underY = poster(s, p, [viaAgent(y)]);
  forbidPost(s, boss, on === "agent" ? { kind: "agent", id: x } : { kind: "person", id: p });
  for (const [uid, reason] of [[underP, reasonIf(on === "person", "forbidden", "granted")], [underX, "forbidden"], [x, "forbidden"], [underY, "granted"], [y, "granted"]] as const)
    askPost(s, asAgent(uid), reason);
  return s;
}

/** An entry of the wrong kind for its ID is unreadable: person keys and agent IDs never share a spelling. Each refusal is its entry parser's own. */
function kindFaults({ alice, ag1 }: E10Base): Fault[] {
  const fresh = freshAgent(alice);
  const one = (label: string, message: RegExp, bad: readonly Entry[], fixed: readonly Entry[]): Fault =>
    fault(`agent: ${label}`, message, { agents: [{ ...fresh, startChain: bad }] }, { agents: [{ ...fresh, startChain: fixed }] });
  return [
    one("an agent ID written as a person entry", ENTRY_PERSON_KEY, [{ kind: "person", id: ag1 }], [viaAgent(ag1)]),
    one("a person key written as an agent entry", ENTRY_AGENT_ID, [{ kind: "agent", id: alice }], [viaPerson(alice)]),
  ];
}

/** A start chain is a list of closed entries: a kind of person or agent, a valid ID, no repeat, the agent itself absent, a person only last. */
function entryFaults({ alice, ag1 }: E10Base): Fault[] {
  const fresh = freshAgent(alice);
  const good = [viaAgent(ag1)];
  const stranger = nextToken("u_");
  const one = (label: string, message: RegExp, bad: readonly unknown[], fixed: readonly Entry[]): Fault =>
    fault(`agent: ${label}`, message, { agents: [{ ...fresh, startChain: bad }] }, { agents: [{ ...fresh, startChain: fixed }] });
  return [
    one("an entry of another kind", ENTRY_KIND, [{ kind: "service", id: ag1 }], good),
    one("an entry with an extra field", ENTRY_FIELDS, [loose(viaAgent(ag1), { note: "x" })], good),
    one("an entry with no id", ENTRY_FIELDS, [{ kind: "agent" }], good),
    one("an entry that names its agent by agentUid", ENTRY_FIELDS, [{ kind: "agent", agentUid: ag1 }], good),
    one("an entry that is null", ENTRY_OBJECT, [null], good),
    one("an agent entry whose ID is no permanent ID", ENTRY_AGENT_ID, [viaAgent("ag_bad")], good),
    one("a person entry whose key is no person key", ENTRY_PERSON_KEY, [viaPerson("alice")], [viaPerson(alice)]),
    one("a person entry that is not last", PERSON_LAST, [viaPerson(alice), viaAgent(ag1)], [viaPerson(alice)]),
    fault("agent: a person head with a person tail", PERSON_LAST,
      { people: [recorded(stranger)], agents: [{ ...fresh, startChain: [viaPerson(alice), viaPerson(stranger)] }] },
      { people: [recorded(stranger)], agents: [{ ...fresh, startChain: [viaPerson(alice)] }] }),
    one("an entry repeated", REPEATS, [viaAgent(ag1), viaAgent(ag1)], good),
    one("the agent's own ID in its chain", NAMES_SELF, [viaAgent(fresh.agentUid)], []),
  ];
}

/** Behind an agent head a chain is [head, ...head's chain]. A person head with a tail is refused earlier, by the R6-8 entry rule. */
function deriveFaults({ alice }: E10Base): Fault[] {
  const [r, a, c] = [1, 2, 3].map(() => nextToken("ag_"));
  const q = nextToken("u_");
  const known = [agentRecord(r, alice, [viaPerson(alice)]), agentRecord(a, alice, [viaAgent(r), viaPerson(alice)])];
  const one = (label: string, bad: readonly Entry[], fixed: readonly Entry[]): Fault =>
    fault(`agent: ${label}`, NOT_DERIVED, { people: [recorded(q)], agents: [...known, agentRecord(c, alice, bad)] }, { people: [recorded(q)], agents: [...known, agentRecord(c, alice, fixed)] });
  return [
    one("a tail that names another person than its head's chain", [viaAgent(r), viaPerson(q)], [viaAgent(r), viaPerson(alice)]),
    one("a tail that stops short of its head's chain", [viaAgent(a), viaAgent(r)], [viaAgent(a), viaAgent(r), viaPerson(alice)]),
    one("a tail that leaves out the person at the root", [viaAgent(r)], [viaAgent(r), viaPerson(alice)]),
    one("a tail longer than its head's chain allows", [viaAgent(r), viaAgent(a), viaPerson(alice)], [viaAgent(r), viaPerson(alice)]),
  ];
}

/** A chain 4 deep rooted at a person, and one agent with no starter: every chain is derived, and the launcher bound holds down it. `skip` leaves a1 out of the deepest chain. */
function r69Deep(skip = false): Space {
  const s = space();
  const alice = member(s);
  const root = agent(s, alice, { start: [viaPerson(alice)] });
  const a1 = agent(s, alice, { start: [viaAgent(root), viaPerson(alice)] });
  const a2 = agent(s, alice, { start: [viaAgent(a1), viaAgent(root), viaPerson(alice)] });
  const a3 = agent(s, alice, { start: skip ? [viaAgent(a2), viaAgent(root), viaPerson(alice)] : [viaAgent(a2), viaAgent(a1), viaAgent(root), viaPerson(alice)] });
  const free = agent(s, alice);
  grant(s, "launch", root, "read", { kind: "channel", pattern: "d.>" });
  for (const uid of [a1, a2, a3, free]) grant(s, "launch", uid, "read", allChannels);
  for (const uid of [root, a1, a2, a3, free]) askRead(s, uid, "d.x", "granted");
  for (const uid of [root, a1, a2, a3, free]) askRead(s, uid, "o.x", uid === free ? "granted" : "ungranted");
  return s;
}

/** A live agent record must carry its startChain. Both sides carry the same launch grant and the same query, so only the record differs. */
function noChainFaults({ alice }: E10Base): Fault[] {
  const live = freshAgent(alice);
  const launch: AccessBaseGrant = { source: "launch", principal: asAgent(live.agentUid), action: "read", which: allChannels };
  const asked: AccessQuery = { subject: asAgent(live.agentUid), action: "read", object: channel("k.open") };
  const around = { grants: [launch], queries: [asked] };
  const bad = { ...around, agents: [without(live, "startChain")] };
  const retired = { agentUid: live.agentUid, owner: live.owner, active: false };
  return [
    fault("agent: a live record with no startChain, then the same record retired", NO_CHAIN, bad, { ...around, agents: [retired] }, ["ungranted"]),
    fault("agent: a live record with no startChain, then the same record with an empty one", NO_CHAIN, bad, { ...around, agents: [live] }, ["granted"]),
  ];
}

/** A retired record without a startChain is absent, not []: a child that names it first is derived from nothing, and from [] it would be. */
function absentFaults({ alice }: E10Base): Fault[] {
  const one = (label: string, chainBehind: (head: string) => readonly Entry[], carried: readonly Entry[]): Fault => {
    const head = nextToken("ag_");
    const retired = (startChain?: readonly Entry[]): unknown => ({ agentUid: head, owner: alice, active: false, ...(startChain === undefined ? {} : { startChain }) });
    const child = freshAgent(alice, chainBehind(head));
    return fault(`agent: ${label}`, NOT_DERIVED, { agents: [retired(), child] }, { agents: [retired(carried), child] });
  };
  return [
    one("a live child that names a retired record without a startChain as its only starter", head => [viaAgent(head)], []),
    one("a live child that names it first and a person after it", head => [viaAgent(head), viaPerson(alice)], [viaPerson(alice)]),
  ];
}

/** R6-12: a rule with owner reach never covers a person, however the who is written; the same rules with space reach do. Only `reach` differs. */
function r612(reach: "owner" | "space"): Space {
  const s = space();
  const alice = member(s);
  const carol = member(s);
  const by: Pick<RuleSpec, "author" | "authorOwner" | "spaceOwner" | "spaceOwnerTags"> =
    { author: asPerson(alice), authorOwner: alice, spaceOwner: reach === "space", spaceOwnerTags: false };
  for (const who of [alice, carol]) tag(s, { kind: "person", id: who }, "grp:a", alice);
  rule(s, { ...by, who: { kind: "person" }, action: "read", which: roomOf("r6.room"), effect: "may-not" });
  rule(s, { ...by, who: { kind: "person", tags: ["grp:a"] }, action: "read", which: roomOf("r6.lab"), effect: "may-not" });
  const covered = reasonIf(reach === "space", "forbidden", "granted");
  for (const who of [alice, carol]) for (const name of ["r6.room", "r6.lab"]) want(s, asPerson(who), "read", channel(name), covered);
  want(s, asPerson(carol), "read", channel("r6.free"), "granted");
  return s;
}

/** One extra rule naming carol by ID on r6.free. Only its `reach` differs between the two sides. */
function r612ExactRule(s: Space, reach: "owner" | "space"): Extra {
  const carol = s.people[1].key;
  return { rules: [{ ...s.rules[0], id: "e".repeat(32), who: { kind: "person", id: carol }, which: roomOf("r6.free"), reach }] };
}

/** The cell side: the exact rule with owner reach is refused on the owner-reach refusal. */
function r612Exact(): number {
  const s = r612("owner");
  failsClosed(s, r612ExactRule(s, "owner"), OUTSIDE_REACH, "an exact who naming carol: the unreadable input fails closed");
  return 1;
}

/** The pair side: the same rule with space reach is read and forbids carol on r6.free, the other four decisions as stored. */
function r612ExactPair(): number {
  const s = r612("owner");
  const decided: AccessReason[] = [...reasonsOf(s).slice(0, 4), "forbidden"];
  sub("an exact who naming carol", () => {
    inner("the unreadable input fails closed", () =>
      assert.throws(() => evaluateAccess(withExtra(s, r612ExactRule(s, "owner"))), { message: OUTSIDE_REACH }));
    inner("the readable and known input decides", () =>
      assert.deepStrictEqual(evaluateAccess(withExtra(s, r612ExactRule(s, "space"))).map(d => d.reason), decided));
  });
  return reasonsOf(s).length;
}

/** R6-13: an exact who matches its entity, and the children below it, whatever the rule's recorded reach; a tag-selected who with the same reach stays inside it. */
function r613(by: "exact" | "tag"): Space {
  const s = space();
  const alice = member(s);
  const bob = member(s);
  const xa = poster(s, alice, [viaPerson(alice)]);
  const yb = poster(s, bob, [viaPerson(bob)]);
  const cx = poster(s, bob, [viaAgent(xa), viaPerson(alice)]);
  const cy = poster(s, bob, [viaAgent(yb), viaPerson(bob)]);
  tag(s, agentObject(yb), "grp:a", alice);
  const mine = { author: asPerson(alice), authorOwner: alice } as const;
  const who: AccessSelector = by === "exact" ? { kind: "agent", id: xa } : { kind: "agent", tags: ["grp:a"] };
  rule(s, { ...mine, who, action: "post", which: roomOf(ROOM), effect: "may-not" });
  for (const [uid, reason] of [[xa, "forbidden"], [cx, "forbidden"], [yb, "granted"], [cy, "granted"]] as const)
    askPost(s, asAgent(uid), reasonIf(by === "exact", reason, "granted"));
  return s;
}

/** R6-10: a forbid on an agent binds its children after its identity record is revoked. A may rule posts for every agent of p, so without the forbid the children are granted. */
function r610(forbid: boolean): Space {
  const s = space();
  const boss = member(s, { spaceOwner: true });
  const p = member(s);
  s.grants.push({ source: "standing", principal: asPerson(p), action: "post", which: allChannels });
  const x = agent(s, p, { active: false, start: [viaPerson(p)] });
  grant(s, "launch", x, "post", allChannels);
  const c = poster(s, p, [viaAgent(x), viaPerson(p)]);
  const g = poster(s, p, [viaAgent(c), viaAgent(x), viaPerson(p)]);
  const n = poster(s, p, [viaPerson(p)]);
  rule(s, { who: { kind: "agent" }, action: "post", which: roomOf(ROOM), effect: "may", author: asPerson(p), authorOwner: p });
  if (forbid) forbidPost(s, boss, { kind: "agent", id: x });
  for (const [uid, reason] of [[x, reasonIf(forbid, "forbidden", "ungranted")], [c, reasonIf(forbid, "forbidden", "granted")], [g, reasonIf(forbid, "forbidden", "granted")], [n, "granted"]] as const)
    askPost(s, asAgent(uid), reason);
  return s;
}

/** The pair: the same chain with one link left out of the deepest chain is refused. */
function r69Pair(): number {
  const checked = sub("base", () => settle(r69Deep(), 10));
  const broken = inputOf(r69Deep(true));
  inner("the chain with a1 left out fails closed", () => assert.throws(() => evaluateAccess(broken), { message: NOT_DERIVED }));
  return checked;
}

const KIND_SET: FaultSet = { base: e10Base, faults: kindFaults, count: 2 };
const ENTRY_SET: FaultSet = { base: e10Base, faults: entryFaults, count: 11 };
const DERIVE_SET: FaultSet = { base: e10Base, faults: deriveFaults, count: 4 };
const NOCHAIN_SET: FaultSet = { base: e10Base, faults: noChainFaults, count: 2 };
const ABSENT_SET: FaultSet = { base: e10Base, faults: absentFaults, count: 2 };

let passed = 0;
let failed = 0;
const results: Array<{ id: string; ok: boolean }> = [];

function run(id: string, title: string, body: () => number): void {
  const before = innerFailed;
  scope = id;
  try {
    const checked = body();
    if (innerFailed > before) throw new Error(`${innerFailed - before} inner checks failed`);
    passed++;
    results.push({ id, ok: true });
    console.log(`  \u2713 ${title} (${checked} decisions checked)`);
  } catch (error) {
    failed++;
    results.push({ id, ok: false });
    console.log(`  \u2717 FAIL: ${title}: ${firstLine(error)}`);
  } finally {
    scope = "";
  }
}

function cell(name: string, body: () => number): void {
  run(name.split(" ")[0], name, body);
}

function pair(id: string, name: string, body: () => number): void {
  run(`${id} pair`, `${id} pair ${name}`, body);
}

cell("E1 a forbid beats a grant, an exact grant under a broader forbid, and the launch grant", () => settle(e1Payroll(), 4) + settle(e1Exact(), 3));
pair("E1a", "the same input without the forbid grants the payroll channel", () => nearMiss(e1Payroll(), e1Payroll(false), 4, [0]));
pair("E1b", "the same input without the broader forbid grants the exact channel", () => nearMiss(e1Exact(), e1Exact(false), 3, [0, 1]));
cell("E2 a retired author's grant gives nothing while their forbid stands", () => settle(e2Retired(), 7));
pair("E2a", "the same person author active gives the access", () => nearMiss(e2Retired(), e2Retired(false), 7, [2]));
pair("E2b", "the same agent author active gives the access, and its forbid stands either way", () => nearMiss(e2AgentAuthor(false), e2AgentAuthor(true), 2, [0]));
cell("E3 an agent never exceeds its spawner, tested against the spawner's effective access with forbids", () => settle(e3Bound(), 10) + settle(e3Forbidden(), 6));
pair("E3a", "the spawner holding the action lets the child hold it", () => nearMiss(e3Bound(), e3Bound(true), 10, [1, 6, 9]));
pair("E3b", "the same chain without the forbid on the spawner grants every agent below it", () => nearMiss(e3Forbidden(), e3Forbidden(false), 6, [0, 2, 4]));
cell("E4 a forbid on an agent reaches every agent in a child's chain, and not the agents a person launched", () =>
  settle(e4Chain(false), 8) + settle(e4Chain(true), 4) + settle(e4Person(), 3) + settle(e4Tagged(), 4));
pair("E4a", "a child whose chain does not name the forbidden spawner is not forbidden", () => nearMiss(e4Chain(false), e4Chain(false, false), 8, [1, 2]));
pair("E4b", "a child whose chain does not name the revoked spawner is not forbidden", () => nearMiss(e4Chain(true), e4Chain(true, false), 4, [1, 2]));
pair("E4c", "the same forbid on the launching agent, not the person, reaches the agents below it", () => nearMiss(e4Person(), e4Person("agent"), 3, [0, 1, 2]));
pair("E4d", "a spawner without the forbidden tag leaves its chain unforbidden", () => nearMiss(e4Tagged(), e4Tagged("squad:blue"), 4, [0, 1, 2]));
cell("E5 same needs one eligible record on the subject and one on the object with the same value", () => settle(e5Grant(), 12) + settle(e5Forbid(), 6));
pair("E5a", "a value shared by the subject and the object grants", () => nearMiss(e5Grant(), e5Grant("value"), 12, [5]));
pair("E5b", "the same subject holding the role tag grants", () => nearMiss(e5Grant(), e5Grant("role"), 12, [11]));
pair("E5c", "a forbid that shares its value on both sides applies", () => nearMiss(e5Forbid(), e5Forbid(true), 6, [4]));
cell("E6 a tag-selected grant skips a subject over which its author is forbidden access", () => settle(e6Skip(), 7));
pair("E6", "the same grants without the forbidden access over their subjects apply", () => nearMiss(e6Skip(), e6Skip(false), 7, [1, 2, 6]));
cell("E7 a tag is read only from the rule's authorOwner, or a current space owner when spaceOwnerTags is true", () => settle(e7Trust(), 12));
cell("persona-tags A persona tag cannot satisfy an access rule's tag selector", personaTagIsContent);
pair("E7a", "a subject tag written by the rule's authorOwner is read", () => nearMiss(e7Trust(), e7Trust("writer"), 12, [1]));
pair("E7b", "without spaceOwnerTags the space owners' tags are not read", () => nearMiss(e7Trust(), e7Trust("flag"), 12, [4, 7]));
pair("E7c", "a tag from a space owner who is still a member is read", () => nearMiss(e7Trust(), e7Trust("current"), 12, [6]));
pair("E7d", "an object tag written by the rule's authorOwner is read", () => nearMiss(e7Trust(), e7Trust("which"), 12, [10]));
cell("E8 rules that depend only on each other create no authority, and losing a prerequisite removes what it supported", () =>
  settle(e8Mutual(), 2) + settle(e8Chain("held"), 3) + settle(e8Chain("removed"), 3) + settle(e8Chain("revoked"), 3));
pair("E8a", "one independent grant under the same two rules gives both authority", () => nearMiss(e8Mutual(), e8Mutual(true), 2, [0, 1]));
pair("E8b", "the same chain with its prerequisite removed gives nothing", () => nearMiss(e8Chain("held"), e8Chain("removed"), 3, [0, 1, 2]));
pair("E8c", "the same chain with its prerequisite revoked gives nothing", () => nearMiss(e8Chain("held"), e8Chain("revoked"), 3, [0, 1, 2]));
cell("E9 the result does not depend on record order", orderIndependence);
pair("E9", "a different set of records that changes the decision is as order independent", orderIndependencePair);
cell("sources-granted a grant names every supplying rule and matching base grant", grantedSources);
cell("sources-forbidden a forbid names every hitting may-not rule", forbiddenSources);
cell("sources-ungranted an ungranted decision has no sources", ungrantedSources);
cell("sources-launch a launch grant appears only while its starter holds access", launchSources);
cell("sources-order copies and reordered records give the same sources", orderedSources);
cell("E10 an unreadable or unknown record fails closed", () => faultCell(E10_SET));
pair("E10", "each record made readable and known lets the same space decide", () => faultPair(E10_SET));
cell("E11 with no rules stored the launch and standing grants stand", () => settle(e11Baseline(), 9));
pair("E11", "one stored forbid changes a launch grant", () => nearMiss(e11Baseline(), e11Baseline(true), 9, [3]));

const ALL = [0, 1, 2, 3, 4, 5];
cell("E12 with the plugin route enabled, > is the chat rail only: it neither grants nor forbids ext.<plugin>.x", () => settle(e12Rail(true), 9) + settle(e12Rail(false), 9));
pair("E12", "the same space with the plugin route off lets > cover ext.slack.x", () => nearMiss(e12Rail(true), e12Rail(false), 9, [0, 4, 5, 7]));
cell("E13 with the plugin route enabled, a channel ID or pattern that covers nothing (ext, ext.>, ext.*.x) is refused", () => faultCell(PLUGIN_SET));
pair("E13", "the same records with the plugin route off are readable and decide", () => faultPair(PLUGIN_SET));
cell("E14 an owner-reach rule naming a person, an owner-reach grant naming another owner's agent, and an agent author with space reach are refused", () => faultCell(REACH_SET));
pair("E14", "the same rule with space reach, or the agent author with owner reach, is readable and decides", () => faultPair(REACH_SET));
cell("E15 a grant is validated: closed, recorded, fitted to its action, and never a bare channel which", () => faultCell(GRANT_SET));
pair("E15", "the same grant made valid lets the space decide", () => faultPair(GRANT_SET));
cell("E16 a person key stored twice is refused", () => faultCell(PERSON_SET));
pair("E16", "the same people with the key stored once let the space decide", () => faultPair(PERSON_SET));
cell("E17 a query names a modelled action that fits its object, and an exact person or agent that is recorded", () => faultCell(QUERY_SET));
pair("E17", "the same query made valid and recorded decides", () => faultPair(QUERY_SET));
cell("E18 an agent record is closed, with a permanent ID, a boolean active and a chain that has no 2-cycle", () => faultCell(AGENT_SET));
pair("E18", "the same agent made valid lets the space decide", () => faultPair(AGENT_SET));
cell("E19 an agent author's owner is the rule's authorOwner, and an agent writer's owner is the assignment's writerOwner", () => faultCell(OWNER_SET));
pair("E19", "the same records with the owners matching are readable and decide", () => faultPair(OWNER_SET));
cell("E3c a spawner without tags and access, or a retired one, leaves its child and grandchild without them", () => settle(e3Lost("none"), 6) + settle(e3Lost("retired"), 6));
pair("E3ca", "a spawner that holds tags and access lets the child and grandchild hold them", () => nearMiss(e3Lost("none"), e3Lost("held"), 6, ALL));
pair("E3cb", "an active spawner lets the child and grandchild hold them", () => nearMiss(e3Lost("retired"), e3Lost("held"), 6, ALL));
cell("E3d a forbid on a spawner reaches a grandchild whose chain names it, for tags and access", () => settle(e3Reached(), 6));
pair("E3d", "the same chain without the forbid on the spawner grants every agent below it", () => nearMiss(e3Reached(), e3Reached(false), 6, ALL));
cell("E20 an author, a tag writer and an agent's owner forbidden the action leave the rule's grant with nothing", () =>
  settle(e20Author(), 2) + settle(e20Writer(), 2) + settle(e20Owner(), 2));
pair("E20a", "an author that is not forbidden the action lets its rule grant", () => nearMiss(e20Author(), e20Author(false), 2, [0, 1]));
pair("E20b", "a tag writer that is not forbidden the action lets its tag count", () => nearMiss(e20Writer(), e20Writer(false), 2, [0, 1]));
pair("E20c", "an owner that is not forbidden the action lets the rule grant its agent", () => nearMiss(e20Owner(), e20Owner(false), 2, [0, 1]));
cell("E21 a forbid of tags or access never applies to a space owner acting as a person, while a read forbid does", () => settle(e21Owner(), 5));
pair("E21", "the same forbids on a member who is not a space owner apply", () => nearMiss(e21Owner(), e21Owner(false), 5, [0, 1]));
cell("E22 an access forbid on a space owner's agent still applies to that agent", () => settle(e22OwnerAgent(), 3));
pair("E22", "the same agent without the forbid holds access", () => nearMiss(e22OwnerAgent(), e22OwnerAgent(false), 3, [0]));
cell("E23 the plugin flag is a required boolean: missing or not a boolean is refused, true and false are both read", flagCell);
pair("E23", "the same input with the flag true or false is read", flagPair);
cell("E24 a cycle of starters of any length with no repeat inside one chain is refused", () => faultCell(CYCLE_SET));
pair("E24", "the same agents with each chain derived from its first agent's chain let the space decide", () => faultPair(CYCLE_SET));
cell("E25 a start chain whose tail differs from its first agent's recorded chain is refused", () => faultCell(SPLICE_SET));
pair("E25", "the same agents with the chain tails matching let the space decide", () => faultPair(SPLICE_SET));
cell("E26 a valid chain 4 deep is read, and the launcher bound holds down all five agents", () => settle(e26Deep(), 10));
pair("E26", "the same chain with one link left out of the deepest chain is refused", e26Pair);
cell("E3e a spawner without a grant and with no forbid anywhere leaves its child and grandchild ungranted through the bound, never forbidden", () => settle(e3Gone(false), 6));
pair("E3e", "the same chain with the spawner's grant present lets the child and grandchild hold tags and access", () => nearMiss(e3Gone(false), e3Gone(true), 6, ALL));

cell("E27 a query is a closed shape: an extra field on it or on its subject, and a subject that is neither person nor agent, are refused", () => faultCell(QUERY_SHAPE_SET));
pair("E27", "the same query without the extra field or with an agent subject decides", () => faultPair(QUERY_SHAPE_SET));
cell("E28 a person record is closed: boolean flags, a person key, no other field, never null", () => faultCell(PERSON_SHAPE_SET));
pair("E28", "the same person made valid lets the space decide", () => faultPair(PERSON_SHAPE_SET));
cell("E29 a spaceOwner that is the string false is refused, not read as an owner", e21TextCell);
pair("E29", "the same members with the boolean false or true are read and decide", e21TextPair);
cell("E30 an exact person or agent in a rule who or which, an assignment object or a grant which that nobody recorded is refused", () => faultCell(UNSEEN_SET));
pair("E30", "the same ref to a recorded ended person or retired agent lets the space decide", () => faultPair(UNSEEN_SET));
cell("E31 the input is a closed object whose six lists are arrays: null, a non-object, an array, an unknown field and a list that is no array are refused", () => inputCell(inputShapeFaults, 17));
pair("E31", "the same space with its input as stored decides", () => inputPair(inputShapeFaults, 17));
cell("E32 an empty slot in any of the six lists is refused, not skipped", () => inputCell(emptySlotFaults, 6));
pair("E32", "the same space with its lists as stored decides", () => inputPair(emptySlotFaults, 6));

cell("R6-1 a child whose start chain names a forbidden person is bound by that person's forbid", () => settle(r61("P"), 3));
pair("R6-1", "the same child started by another person is allowed", () => nearMiss(r61("P"), r61("Q"), 3, [0]));
cell("R6-2 a grandchild is bound by a forbid on its root person and by one on its starting agent", () => settle(r62("P"), 4) + settle(r62("A"), 4));
pair("R6-2", "a sibling under another agent is not bound by the forbid on the first agent", () => nearMiss(r62("P"), r62("A"), 4, [1, 3]));
cell("R6-3 a run started by a person is bound by that person, and one started by an agent by that agent and by its root", () =>
  settle(r63("P"), 4) + settle(r63("A"), 4) + settle(r63("R"), 4));
pair("R6-3", "the same run without the forbid on the starting agent is not bound", () => nearMiss(r63("A"), r63("none"), 4, [1, 2]));
cell("R6-4 a Manager's own spawn has an empty chain and is not bound by a forbid on its identity owner", () => settle(r64("manager"), 2));
pair("R6-4", "the same agent started by that person is bound", () => nearMiss(r64("manager"), r64("P"), 2, [0]));
cell("R6-5 a forbid on a person binds the agents they started after their membership ended", () => settle(r65(true), 2));
pair("R6-5", "the same child without the forbid is allowed", () => nearMiss(r65(true), r65(false), 2, [0, 1]));
cell("R6-6 a tags or access forbid that does not match a space owner does not reach that owner's children", () => settle(r66(false), 6));
pair("R6-6", "a read forbid whose tags match the space owner reaches those children", () => nearMiss(r66(false), r66(true), 6, [4, 5]));
cell("R6-7 a forbid matches an entry by kind and ID, and an entry of the wrong kind for its ID is refused", () =>
  settle(r67("agent"), 5) + settle(r67("person"), 5) + faultCell(KIND_SET));
pair("R6-7", "a forbid on the person binds the person entry that a forbid on the agent leaves alone", () => nearMiss(r67("agent"), r67("person"), 5, [0]) + faultPair(KIND_SET));
cell("R6-8 a start chain of closed entries: another kind, an extra field, a bad ID or key, a person not last (an agent or a person after it), a repeat and the agent itself are refused", () => faultCell(ENTRY_SET));
pair("R6-8", "the same agent with a closed start chain lets the space decide", () => faultPair(ENTRY_SET));
cell("R6-9 a chain behind an agent head is that agent's recorded chain, and a tail that differs from it is refused", () => faultCell(DERIVE_SET) + settle(r69Deep(), 10));
pair("R6-9", "the same chain with its tail matching, or one link left out of the deepest chain, is read or refused", () => faultPair(DERIVE_SET) + r69Pair());
cell("R6-10 a forbid on an agent binds its children after its identity record is revoked", () => settle(r610(true), 4));
pair("R6-10", "the same children without the forbid on the revoked agent are granted by the may rule", () => nearMiss(r610(true), r610(false), 4, [0, 1, 2]));
cell("R6-11 a live agent record without a startChain is refused", () => faultCell(NOCHAIN_SET));
pair("R6-11", "the same record retired is read and holds nothing, and carrying an empty chain it decides", () => faultPair(NOCHAIN_SET));
cell("R6-12 an owner-reach rule never covers a person: all-of-kind, tag-selected or exact", () => settle(r612("owner"), 5) + r612Exact());
pair("R6-12", "the same rules with space reach cover the person, and the exact rule with space reach is read", () => nearMiss(r612("owner"), r612("space"), 5, [0, 1, 2, 3]) + r612ExactPair());
cell("R6-13 an exact who matches its entity and its children whatever the recorded reach", () => settle(r613("exact"), 4));
pair("R6-13", "a tag-selected forbid with the same reach does not match an agent outside it", () => nearMiss(r613("exact"), r613("tag"), 4, [0, 1]));
cell("R6-14 a tags and an access forbid on a chain person who is an ordinary member reaches that person's child", () => settle(r614(false), 4));
pair("R6-14", "the same forbids on a chain person who is a current space owner do not reach the child", () => nearMiss(r614(false), r614(true), 4, [0, 1, 2, 3]));
cell("R6-15 a live child is never derived from a retired record's missing startChain", () => faultCell(ABSENT_SET));
pair("R6-15", "the same retired record carrying its chain lets the child be derived", () => faultPair(ABSENT_SET));
cell("E33 the queries are read once: a getter that answers differently the second time changes nothing", e33Cell);
pair("E33", "the same getter whose first read is no array is refused on that read", e33Pair);

type Endpoint = readonly [name: string, owner: string];

const instanceToken = (): string => nextToken("i");
const endpointObject = (id: Endpoint): AccessObject => ({ kind: "endpoint", id });
const callOf = (endpoint: Endpoint, instanceId: string, ...call: string[]): AccessCall => ({ call, endpoint, instanceId });

/** A call rule over one endpoint instance, written by `author` for the agent `who`. */
function callRule(s: Space, who: string, author: string, endpoint: Endpoint, instanceId: string, commands: readonly string[], effect: "may" | "may-not"): void {
  rule(s, { who: { kind: "agent", id: who }, action: callOf(endpoint, instanceId, ...commands), which: { kind: "endpoint", id: endpoint }, effect, author: asPerson(author), authorOwner: author });
}

function askCall(s: Space, uid: string, endpoint: Endpoint, instanceId: string, command: string, reason: AccessReason): void {
  want(s, asAgent(uid), callOf(endpoint, instanceId, command), endpointObject(endpoint), reason);
}

/** A forbid on one command of one instance, a grant over two commands of it, a grant on another instance, and an endpoint nobody registered. */
function e34Forbid(forbid = true): Space {
  const s = space();
  const bob = member(s);
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob], other: Endpoint = ["acme.other", bob];
  const f = instanceToken(), g = instanceToken(), o = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run", "list"] }, { endpoint: jobs, instanceId: g, commands: ["run"] }, { endpoint: other, instanceId: o, commands: ["run"] });
  callRule(s, ag, bob, jobs, f, ["run", "list"], "may");
  callRule(s, ag, bob, jobs, g, ["run"], "may");
  if (forbid) callRule(s, ag, bob, jobs, f, ["run"], "may-not");
  askCall(s, ag, jobs, f, "run", forbid ? "forbidden" : "granted");
  askCall(s, ag, jobs, f, "list", "granted");
  askCall(s, ag, jobs, g, "run", "granted");
  askCall(s, ag, jobs, f, "stat", "ungranted");
  askCall(s, ag, other, o, "run", "ungranted");
  return s;
}

/** A grant holds only for a registered instance whose current contract lists the command; a forbid stands for an instance nobody registered. */
function e35Registered(wide = false): Space {
  const s = space();
  const bob = member(s);
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken(), u = instanceToken(), v = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: wide ? ["run", "list"] : ["run"] });
  if (wide) s.instances.push({ endpoint: jobs, instanceId: v, commands: ["run"] });
  callRule(s, ag, bob, jobs, f, ["run", "list"], "may");
  callRule(s, ag, bob, jobs, u, ["run"], "may");
  callRule(s, ag, bob, jobs, u, ["run"], "may-not");
  callRule(s, ag, bob, jobs, v, ["run"], "may");
  askCall(s, ag, jobs, f, "run", "granted");
  askCall(s, ag, jobs, f, "list", wide ? "granted" : "ungranted");
  askCall(s, ag, jobs, u, "run", "forbidden");
  askCall(s, ag, jobs, v, "run", wide ? "granted" : "ungranted");
  return s;
}

/** The same rules with no registered instance at all: no grant holds, and the forbid still stands. */
function e35Absent(): Space {
  const s = space();
  const bob = member(s);
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken(), u = instanceToken();
  callRule(s, ag, bob, jobs, f, ["run"], "may");
  callRule(s, ag, bob, jobs, u, ["run"], "may-not");
  askCall(s, ag, jobs, f, "run", "ungranted");
  askCall(s, ag, jobs, u, "run", "forbidden");
  return s;
}

/** A standing grant of calls on one instance: the access a holder has without owning the service. */
function holdCall(s: Space, who: AccessPrincipal, endpoint: Endpoint, instanceId: string, ...commands: string[]): void {
  s.grants.push({ source: "standing", principal: who, action: callOf(endpoint, instanceId, ...commands), which: { kind: "endpoint", id: endpoint } });
}

/**
 * SPEC 15.3: "For a `call` grant on the author's own service, proved ownership of the service instance counts as holding the concrete call access,
 * so the author needs no separate caller grant, and the requirement on the person the subject acts for does not apply." Only the proved owner
 * has that: SPEC 15.2 says "Ownership of the calling agent, membership, space ownership, and possession of a callable command do not supply service
 * owner authority." Carol holds the command on both instances and still supplies nothing; a forbid needs no ownership. `carolOwns` makes the
 * fourth rule's endpoint hers, the control where her own grant supplies.
 */
function e36Owner(carolOwns = false): Space {
  const s = space();
  const bob = member(s), carol = member(s);
  const agB = agent(s, bob), agC = agent(s, carol), agD = agent(s, carol);
  const jobs: Endpoint = ["acme.jobs", bob], mine: Endpoint = ["acme.mine", carolOwns ? carol : bob];
  const f = instanceToken(), m = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run"] }, { endpoint: mine, instanceId: m, commands: ["run"] });
  holdCall(s, asPerson(carol), jobs, f, "run");
  holdCall(s, asPerson(carol), mine, m, "run");
  callRule(s, agB, bob, jobs, f, ["run"], "may");
  callRule(s, agC, carol, jobs, f, ["run"], "may");
  callRule(s, agD, carol, jobs, f, ["run"], "may-not");
  callRule(s, agC, carol, mine, m, ["run"], "may");
  askCall(s, agB, jobs, f, "run", "granted");
  askCall(s, agC, jobs, f, "run", "ungranted");
  askCall(s, agD, jobs, f, "run", "forbidden");
  askCall(s, agC, mine, m, "run", carolOwns ? "granted" : "ungranted");
  return s;
}

/** An agent author under the service owner is no proved owner: it supplies a call grant only as a holder of the access, as any other author does. */
function e36Agent(holds = false): Space {
  const s = space();
  const bob = member(s);
  const author = agent(s, bob), target = agent(s, bob), other = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run"] });
  if (holds) {
    holdCall(s, asPerson(bob), jobs, f, "run");
    holdCall(s, asAgent(author), jobs, f, "run");
  }
  rule(s, { who: { kind: "agent", id: target }, action: callOf(jobs, f, "run"), which: { kind: "endpoint", id: jobs }, effect: "may", author: asAgent(author), authorOwner: bob });
  callRule(s, other, bob, jobs, f, ["run"], "may");
  askCall(s, target, jobs, f, "run", holds ? "granted" : "ungranted");
  askCall(s, other, jobs, f, "run", "granted");
  return s;
}

/** One endpoint's tag-selected `who`, tag-selected `which` and `same` grants, with every tag written by `by` (the owner himself when it is absent). */
function e37Side(s: Space, bob: string, name: string, by: AccessPrincipal | undefined, reason: AccessReason): void {
  const ep: Endpoint = [name, bob];
  const t1 = agent(s, bob), t2 = agent(s, bob), t3 = agent(s, bob);
  const f = instanceToken(), g = instanceToken(), h = instanceToken();
  s.instances.push({ endpoint: ep, instanceId: f, commands: ["run"] }, { endpoint: ep, instanceId: g, commands: ["run"] }, { endpoint: ep, instanceId: h, commands: ["run"] });
  tag(s, agentObject(t1), "role:worker", bob, by);
  tag(s, endpointObject(ep), "tier:prod", bob, by);
  tag(s, agentObject(t3), "project:red", bob, by);
  tag(s, endpointObject(ep), "project:red", bob, by);
  const base = { effect: "may", author: asPerson(bob), authorOwner: bob } as const;
  rule(s, { ...base, who: { kind: "agent", tags: ["role:worker"] }, action: callOf(ep, f, "run"), which: { kind: "endpoint", id: ep } });
  rule(s, { ...base, who: { kind: "agent", id: t2 }, action: callOf(ep, g, "run"), which: { kind: "endpoint", tags: ["tier:prod"] } });
  rule(s, { ...base, who: { kind: "agent", id: t3 }, action: callOf(ep, h, "run"), which: { kind: "endpoint", id: ep }, same: ["project"] });
  askCall(s, t1, ep, f, "run", reason);
  askCall(s, t2, ep, g, "run", reason);
  askCall(s, t3, ep, h, "run", reason);
}

/** SPEC 15.3: the tags a call grant reads must be written by someone who holds the access, and the owner's own assignments count. His agent holds nothing, so what it wrote does not. */
function e37Tags(): Space {
  const s = space();
  const bob = member(s);
  const scribe = agent(s, bob);
  e37Side(s, bob, "acme.jobs", undefined, "granted");
  e37Side(s, bob, "acme.jobx", asAgent(scribe), "ungranted");
  return s;
}

/** SPEC 15.1: "A retired author holds no access and its grants supply none." The owner's agent holds the grant only while its owner is a member. */
function e38Retired(retired = true): Space {
  const s = space();
  const bob = member(s, { active: !retired });
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run"] });
  callRule(s, ag, bob, jobs, f, ["run"], "may");
  askCall(s, ag, jobs, f, "run", retired ? "ungranted" : "granted");
  return s;
}

/** An agent author that holds the access supplies its grant only while its identity record is live. */
function e38RetiredAgent(retired = true): Space {
  const s = space();
  const bob = member(s);
  const author = agent(s, bob, { active: !retired }), target = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run"] });
  holdCall(s, asPerson(bob), jobs, f, "run");
  holdCall(s, asAgent(author), jobs, f, "run");
  rule(s, { who: { kind: "agent", id: target }, action: callOf(jobs, f, "run"), which: { kind: "endpoint", id: jobs }, effect: "may", author: asAgent(author), authorOwner: bob });
  askCall(s, target, jobs, f, "run", retired ? "ungranted" : "granted");
  return s;
}

/** SPEC 15.3 caps a call grant against the same effective access, forbids included: an owner forbidden `run` supplies none. A forbid on another command leaves him whole. */
function e38Forbidden(forbid = true): Space {
  const s = space();
  const alice = member(s, { spaceOwner: true }), bob = member(s);
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run", "list"] });
  callRule(s, ag, bob, jobs, f, ["run", "list"], "may");
  rule(s, { who: { kind: "person", id: bob }, action: callOf(jobs, f, forbid ? "run" : "stat"), which: { kind: "endpoint", id: jobs }, effect: "may-not", author: asPerson(alice), authorOwner: alice, spaceOwner: true, spaceOwnerTags: false });
  askCall(s, ag, jobs, f, "run", forbid ? "ungranted" : "granted");
  askCall(s, ag, jobs, f, "list", "granted");
  return s;
}

/** SPEC 15.1: `spaceOwnerTags` is always false on a call grant, and a space owner may write a call forbid that reads co-owners' tags. Dora, a co-owner, tags the agent; the forbid sees it only when the flag is true. */
function e39Forbid(flag = true): Space {
  const s = space();
  const alice = member(s, { spaceOwner: true }), dora = member(s, { spaceOwner: true }), bob = member(s);
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run"] });
  callRule(s, ag, bob, jobs, f, ["run"], "may");
  tag(s, agentObject(ag), "quarantined", dora);
  rule(s, { who: { kind: "agent", tags: ["quarantined"] }, action: callOf(jobs, f, "run"), which: { kind: "endpoint", id: jobs }, effect: "may-not", author: asPerson(alice), authorOwner: alice, spaceOwner: true, spaceOwnerTags: flag });
  askCall(s, ag, jobs, f, "run", flag ? "forbidden" : "granted");
  return s;
}

function e39Refused(): number {
  const s = e39Forbid(true);
  const asGrant = { ...s.rules[1], id: "b".repeat(32), effect: "may" };
  failsClosed(s, { rules: [asGrant] }, /^unreadable-rule: record \d+: a call grant carries no space owner tags$/, "a call grant carrying spaceOwnerTags true is refused beside the forbid that carries it");
  return 0;
}

type Both = { readonly s: Space; readonly both: AccessQuery };

/** SPEC 15.1: "Each command is evaluated as its own decision", so a query names one and a list is unreadable. A forbid on one command and two grants of one each decide per command. */
function e40(split: boolean): Both {
  const s = space();
  const bob = member(s);
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run", "list"] });
  if (split) {
    callRule(s, ag, bob, jobs, f, ["run"], "may");
    callRule(s, ag, bob, jobs, f, ["list"], "may");
  } else {
    callRule(s, ag, bob, jobs, f, ["run", "list"], "may");
    callRule(s, ag, bob, jobs, f, ["run"], "may-not");
  }
  askCall(s, ag, jobs, f, "run", split ? "granted" : "forbidden");
  askCall(s, ag, jobs, f, "list", "granted");
  return { s, both: { subject: asAgent(ag), action: callOf(jobs, f, "run", "list"), object: endpointObject(jobs) } };
}

function e40Cell(): number {
  return [false, true].reduce((checked, split) => {
    const { s, both } = e40(split);
    const counted = sub(split ? "split grants" : "a forbid on one command", () => settle(s, 2));
    failsClosed(s, { queries: [both] }, /^unreadable-query: a call query names one command$/, `${split ? "split grants" : "a forbid on one command"}: a query naming both commands is refused`);
    return checked + counted;
  }, 0);
}

/** One contract is registered for each endpoint instance. Two rows of one are refused, never merged into the union of their commands. */
function e41Instances(twice: boolean): Space {
  const s = space();
  const bob = member(s);
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken(), g = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run"] }, { endpoint: jobs, instanceId: twice ? f : g, commands: ["list"] });
  callRule(s, ag, bob, jobs, f, ["run", "list"], "may");
  askCall(s, ag, jobs, f, "run", "granted");
  askCall(s, ag, jobs, f, "list", "ungranted");
  return s;
}

/** A call grant names the endpoint it calls, as a call rule does. */
function e41Grant(): { s: Space; wrong: AccessBaseGrant } {
  const s = space();
  const bob = member(s);
  const ag = agent(s, bob);
  const jobs: Endpoint = ["acme.jobs", bob];
  const f = instanceToken();
  s.instances.push({ endpoint: jobs, instanceId: f, commands: ["run"] });
  const good: AccessBaseGrant = { source: "standing", principal: asAgent(ag), action: callOf(jobs, f, "run"), which: { kind: "endpoint", id: jobs } };
  s.grants.push(good);
  askCall(s, ag, jobs, f, "run", "granted");
  return { s, wrong: { ...good, which: { kind: "endpoint", id: ["acme.other", bob] } } };
}

function e41Cell(): number {
  const checked = sub("distinct instances", () => settle(e41Instances(false), 2));
  inner("two rows of one instance are refused as a failed precondition", () =>
    assert.throws(() => evaluateAccess(inputOf(e41Instances(true))), { name: "EpEnvelopeError", code: "failed-precondition", message: /^unreadable-instance: the instance i[a-z2-7]{26} of acme\.jobs is registered twice$/ }));
  const { s, wrong } = e41Grant();
  const grants = sub("a grant on its own endpoint", () => settle(s, 1));
  failsClosed(s, { grants: [wrong] }, /^unreadable-grant: record \d+: which: a call grant names the endpoint it calls$/, "a grant whose which names another endpoint is refused");
  return checked + grants;
}

cell("E34 a call forbid refuses its command on its instance and nothing else", () => settle(e34Forbid(), 5));
pair("E34a", "the same input without the forbid grants the command", () => nearMiss(e34Forbid(), e34Forbid(false), 5, [0]));
cell("E35 a call grant needs a registered instance whose contract lists the command, and a forbid does not", () => settle(e35Registered(), 4) + settle(e35Absent(), 2));
pair("E35a", "the instances registered with the command listed grant it", () => nearMiss(e35Registered(), e35Registered(true), 4, [1, 3]));
cell("E36 a call grant needs the proved service owner as its writer: holding the command or owning the calling agent supplies none, and a forbid needs no ownership", () => settle(e36Owner(), 4) + settle(e36Agent(), 2));
pair("E36a", "the same grant on a service its writer owns holds, and an agent author that holds the access supplies it", () => nearMiss(e36Owner(), e36Owner(true), 4, [3]) + nearMiss(e36Agent(), e36Agent(true), 2, [0]));
cell("E37 a call grant reads the tags the service owner wrote himself, and none written by a writer that holds nothing", () => settle(e37Tags(), 6));
cell("E38 a retired author, a retired agent author and an owner forbidden the command supply no call grant, and a live unforbidden owner does", () =>
  nearMiss(e38Retired(), e38Retired(false), 1, [0]) + nearMiss(e38RetiredAgent(), e38RetiredAgent(false), 1, [0]) + nearMiss(e38Forbidden(), e38Forbidden(false), 2, [0]));
cell("E39 a space owner's call forbid may carry spaceOwnerTags and reads a co-owner's tag, and a call grant carrying it is refused", () => nearMiss(e39Forbid(), e39Forbid(false), 1, [0]) + e39Refused());
cell("E40 a call query names one command: a list is refused, and each command decides on its own", e40Cell);
cell("E41 one contract for each endpoint instance, and a call grant names the endpoint it calls", e41Cell);

const CELLS = 135;
const PER_LINE = 4;
const MAX_LINE = 300;

/** The queue keeps only the end of this log, so every cell and pair prints its result here, four to a line, each line under the receipt's cut. */
function resultLines(): string[] {
  const lines: string[] = [];
  for (let i = 0; i < results.length; i += PER_LINE)
    lines.push(results.slice(i, i + PER_LINE).map(r => `result ${r.ok ? "PASS" : "FAIL"} ${r.id}`).join("; "));
  return lines;
}

const lines = resultLines();
const printed = lines.reduce((sum, line) => sum + line.split("; ").length, 0);
const idsOk = printed === results.length && printed === CELLS;
if (!idsOk) {
  failed++;
  console.log(`  \u2717 FAIL: result ids: printed ${printed}, ran ${results.length}, expected ${CELLS}`);
}
if (lines.some(line => line.length > MAX_LINE)) {
  failed++;
  console.log(`  \u2717 FAIL: a result line is longer than ${MAX_LINE} characters`);
}
console.log(`result ${idsOk ? "PASS" : "FAIL"} ids printed: ${printed}`);
for (const line of lines) console.log(line);
console.log(`access-evaluator: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
