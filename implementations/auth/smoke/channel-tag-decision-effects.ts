import assert from "node:assert/strict";
import type { TagProfile } from "../src/channel-tag-profiles.js";
import type { TagEffectDomain, TagFact } from "../src/channel-tag-effect-domain.js";
import type { ChannelTagDecisionEvidence } from "../src/channel-tag-gates.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { agentLink, assertRefusedClause, decide, fixture, person, pin, refusedDetail, reply, silent, type Fixture } from "./_channel-tag-decision-fixture.js";

export const alice = person;
export const bob = { kind: "person", id: "u_bbbbbbbbbbbbbbbbbbbbbbbbbb" } as const;
export const worker = { kind: "agent", id: agentLink.id } as const;
export const child = { kind: "agent", id: `ag_${"b".repeat(26)}` } as const;
type Actor = typeof alice | typeof bob | typeof worker | typeof child;
type Action = "read" | "post" | "access";
type Fact = TagFact;
export const fact = (principal: Actor, action: Action | "discover" | "tags" = "read", channel = "build"): Fact => ({ principal, channel, action });
const build = { kind: "channel", id: "build" } as const;
const readPredicate = (tags: unknown[], extra: Record<string, unknown> = {}) => ({ tags, ...extra });
const any = { kind: "category-any", category: "team" } as const;
const prefix = { kind: "value-prefix", category: "team", prefix: "eng-" } as const;
const join = { kind: "value-join", category: "project" } as const;
const unneededRead = (tag: string) => rule("02", readPredicate([tag, "missing"]));

export function rule(id: string, extra: Record<string, unknown> = {}) {
  return { id, record: JSON.stringify({ v: 1, incarnation: `rule-${id}`, action: "read", side: "subject", reach: "all-eligible",
    target: "build", tags: ["team:eng"], except: [], trustedOwners: [alice.id], author: alice, who: worker, ...extra }) };
}

export function grant(id: string, row: Fact, requires: Fact[] = []) {
  return JSON.stringify({ v: 1, id, ...row, requires });
}

const stranger = { kind: "person", id: "u_cccccccccccccccccccccccccc" } as const;
const linear = { kind: "endpoint", id: ["linear", alice.id] } as const;

export function assignment(object: typeof build | typeof worker | typeof bob | typeof stranger | typeof linear, tag: string, addedBy: Actor, writerOwner: TagEffectDomain["spaceOwner"] = alice.id, addedAt = 850,
  legacy = false,
) {
  return { object, owner: writerOwner, tag, record: JSON.stringify({ v: 1, object, tag,
    ...(legacy ? {} : { writerOwner }), addedBy, addedAt }, null, 2) };
}

type Scenario = {
  privateSave?: true;
  tag?: string;
  rules: readonly ReturnType<typeof rule>[];
  assignments?: ReturnType<typeof assignment>[];
  grants?: string[];
  removable?: string[] | null;
  removals?: { source: string; kind?: "grant" | "rule" | "assignment"; member: TagEffectDomain["spaceOwner"]; requires: Fact[];
    restriction?: "whole" | "narrowing-unproved" }[];
  classification?: unknown;
  sourceOwners?: Record<string, TagEffectDomain["spaceOwner"]>;
  profiles?: readonly TagProfile[] | null;
  profileEffects?: unknown;
  retirement?: boolean;
  refuseRule?: string;
  replacementOnly?: boolean;
  workerOwner?: TagEffectDomain["spaceOwner"];
  childOwner?: TagEffectDomain["spaceOwner"];
  choice6?: boolean | "unproved";
  previous?: ReturnType<typeof assignment>;
  nowBefore?: Fact[];
  nowAfter?: Fact[];
  stop?: "K" | "B" | "Q" | "Zs" | "Zt" | "W" | "S";
  consulted?: readonly string[];
  windowEnd?: number;
  guarantee?: NonNullable<ChannelTagDecisionEvidence["tagGuarantee"]>;
  assurance?: unknown;
  expectedRevision?: string;
  beforeRegistration?: (fixture: Fixture) => Promise<void>;
  beforeDecision?: (fixture: Fixture) => Promise<void>;
  schedules?: string[];
  missingWorld?: "policy" | "paths" | "withdrawals" | "nativeScope";
  extraEvidence?: Partial<ChannelTagDecisionEvidence>;
};

// STAND-IN: complete bounded policy domain, standing identities, ceilings, launch lineage and common
// non-read removal inventory at the exact ordered cut. Broker-seeded rules and grants supply the inputs, not verdicts.
export function effectFixtureEvidence(scenario: Scenario) {
  const { rules, grants = [], assignments = [] } = scenario;
  const principals = [{ actor: alice, owner: alice.id, live: true, parent: null }, { actor: bob, owner: bob.id, live: true, parent: null },
    { actor: worker, owner: scenario.workerOwner ?? alice.id, live: true, parent: null },
    { actor: child, owner: scenario.childOwner ?? bob.id, live: !scenario.retirement, parent: scenario.choice6 ? worker : null }];
  const actions = ["read", "post", "access", "tags", "discover"] as const;
  const channels = ["build", "other"];
  const ceilings = [alice, bob, worker, child].flatMap((actor) => channels.flatMap((channel) =>
    actions.map((action) => fact(actor, action, channel))));
  const visibility = ceilings.filter((row) => row.action === "discover");
  const visibleGrants = visibility.map((row, i) => grant(`visibility-${i}`, row));
  const withVisibility = (expected: Fact[]) => ceilings.filter((row) => row.action === "discover"
    || expected.some((proof) => proof.principal === row.principal && proof.channel === row.channel && proof.action === row.action));
  const checked: string[] = [];
  let domainReads = 0;
  const effectDomain: NonNullable<ChannelTagDecisionEvidence["effectDomain"]> = (cut): TagEffectDomain => {
    domainReads++;
    const profiles = scenario.profiles === undefined ? [] : scenario.profiles;
    // STAND-IN: the fixture creates no other profiles, release paths, authorities or source restrictions.
    const world: TagEffectDomain["world"] = { position: cut.snapshot.revision, policy: "all-retained-inputs", withdrawals: "whole-only-complete",
      profiles: profiles?.map(({ id, state, paths }) => ({ id, state, paths: paths?.map(({ placement, generation, kind }) => ({ placement, generation, kind })) ?? [] })) ?? [],
      nativeScope: "complete-concrete", policyReadPath: { generation: "policy-reader-1", controlled: true },
    };
    if (scenario.missingWorld) Reflect.deleteProperty(world, scenario.missingWorld === "paths" ? "profiles" : scenario.missingWorld);
    return { position: cut.snapshot.revision, spaceOwner: alice.id, principals, ceilings, channels,
      actions, sourceOwners: Object.fromEntries([...visibleGrants, ...grants].map((raw) => {
        const id = (JSON.parse(raw) as { id: string }).id;
        return [id, scenario.sourceOwners?.[id] ?? alice.id];
      })), profiles, mode: scenario.choice6 === true ? "OWNER CHOICE 6" : scenario.choice6 || "subject-only",
      removals: scenario.removals ?? (scenario.removable === null ? null : (scenario.removable ?? []).map((source) => ({ source, member: bob.id }))),
      world };
  };
  const evidence = { effectDomain, tagGuarantee: scenario.guarantee, retirement: () => scenario.retirement ?? false, delegationFacts: (row: { id: string }) => {
    checked.push(row.id);
    return { recordedSideAuthority: row.id !== scenario.refuseRule, entireReachAuthority: true, eligibleFutureReachAuthority: true };
  }, ...scenario.extraEvidence };
  const seed = { privateSave: scenario.privateSave, evidence, policy: { revision: "7", rules: [...rules], directGrants: [...visibleGrants, ...grants], assignments,
    ...(scenario.schedules ? { schedules: scenario.schedules } : {}) },
    base: scenario.replacementOnly ? { prohibited: "replacement" as const } : {} };
  return { seed, withVisibility, checked, domainReads: () => domainReads };
}

export async function effectFixture(broker: HostedAuthFixture, account: HostedAuthAccount, scenario: Scenario,
  limits?: Pick<NonNullable<Parameters<typeof fixture>[2]>, "maxHeadBytes" | "maxRetainedBytes" | "maxRetainedMessages" | "capacity" | "duplicateWindow">,
) {
  const { seed, ...evidence } = effectFixtureEvidence(scenario);
  return { f: await fixture(broker, account, { ...seed, ...limits }), ...evidence };
}

export async function exercise(broker: HostedAuthFixture, account: HostedAuthAccount, scenario: Scenario) {
  const { tag = "team:eng", expectedRevision = "7" } = scenario;
  const { f, withVisibility, checked, domainReads } = await effectFixture(broker, account, scenario);
  try {
    await scenario.beforeRegistration?.(f);
    const seed = await f.read();
    const original = await f.register(person, expectedRevision, tag);
    const basis = await pin(f);
    assert.deepEqual((await f.read()).head.policy, seed.head.policy, "registration preserves policy");
    await scenario.beforeDecision?.(f);
    const before = await f.read();
    const streamBefore = (await f.manager.streams.info(f.stream)).state;
    const seen = await decide(f, original, basis).catch((error: unknown) => error);
    if (scenario.stop) {
      const blocking = scenario.stop === "B" ? { id: scenario.refuseRule!, incarnation: `rule-${scenario.refuseRule}` } : undefined;
      const application = blocking ? { kind: "reply", reply: { v: 1, id: original.transportId, ok: false, error: {
        code: "permission-denied", message: `tag edit blocked by rule ${blocking.id}`, outcome: "not-executed",
        details: [refusedDetail("15.2"), { kind: "ai.cotal.access.tag-edit-rule", ruleId: blocking.id }],
      } } } : reply(original.transportId, scenario.stop === "B" ? "K" : scenario.stop, scenario.windowEnd);
      const terminal = { kind: "stop", reason: scenario.stop, phase: "projected", revision: (before.head.policy as {revision: string}).revision, ceiling: "cap-2",
        at: before.head.now, predecessor: before.position + 1, ...(blocking ? { blocker: blocking } : {}),
        ...(scenario.windowEnd === undefined ? {} : { windowEnd: scenario.windowEnd }) };
      assert.deepEqual(seen, { kind: "stopped", reason: scenario.stop, terminal, application });
      if (!blocking) assertRefusedClause((seen as { application: unknown }).application, scenario.stop);
      assert.equal(f.releases(), 1);
      assert.equal(f.terminalSends(), 1);
      assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, lastTime: before.head.now, registrations: {
        [original.key]: { ...before.head.registrations[original.key], terminal },
      } } });
      if (blocking) {
        assert.deepEqual(checked, [blocking.id]);
        assert.equal(domainReads(), 0, "G2 runs without peer or effect evidence");
      }
    } else {
      const boundary = scenario.guarantee ? /ChannelTagGate6Unavailable/ : /ChannelTagGate4Unavailable/;
      assert(seen instanceof Error && boundary.test(seen.message),
        `expected ${boundary} for ${tag}, received ${seen instanceof Error ? seen.message : JSON.stringify(seen)}`);
      if (scenario.guarantee) assert.equal(seen.message, "ChannelTagGate6Unavailable: controlled closes and final revalidation are required");
      const analysis = { overlay: { before: scenario.previous ?? null, after: { v: 1, object: build, tag,
        writerOwner: alice.id, addedBy: alice, addedAt: scenario.previous ? 850 : null } },
        profiles: scenario.profileEffects ?? [], before: withVisibility(scenario.nowBefore!), after: withVisibility(scenario.nowAfter!), classification: scenario.classification ?? {
          kind: scenario.nowAfter!.some((row) => !scenario.nowBefore!.some((before) => JSON.stringify(before) === JSON.stringify(row))) ? "gain" : "neutral",
          gains: withVisibility(scenario.nowAfter!).filter((row) => row.action === "read" && !withVisibility(scenario.nowBefore!).includes(row)),
          losses: [], addedSupport: [], lostSupport: [], mixedHold: false,
        } };
      assert.deepEqual(seen.cause, scenario.guarantee ? { kind: "ready", key: original.key, attempt: original.attempt,
        at: before.head.now, predecessor: before.position, revision: expectedRevision, ceiling: "cap-2", analysis,
        assurance: scenario.assurance, application: silent } : analysis, "whole private preparation");
      assert.equal(f.releases(), 0, "the incomplete decision has no original application reply");
      assert.equal(f.terminalSends(), 0);
      assert.deepEqual(await f.read(), before);
      assert.deepEqual(await f.call(person, "observe", "pending-check", undefined, expectedRevision, "build", tag), reply("pending-check", "U"));
      assert.deepEqual(await f.read(), before);
      assert.equal(domainReads(), 1);
    }
    const after = await f.read();
    if (scenario.consulted) assert.deepEqual(checked, scenario.consulted);
    assert.deepEqual(after.head.policy, before.head.policy, "no assignment, rule, revision, grant, or effect edit");
    assert.deepEqual(f.relinquished, []);
    assert.equal(after.position - before.position, scenario.stop ? 2 : 0, "only the optional Stop and its marker append after gate preparation");
    const streamAfter = (await f.manager.streams.info(f.stream)).state;
    assert.equal(streamAfter.messages, streamBefore.messages + (scenario.stop ? 2 : 0), "no extra audit, charge or effect records");
    assert.deepEqual((await f.manager.streams.list().next()).map((entry) => entry.config.name), [f.auditStream, f.stream].sort());
  } finally { await f.close(); }
}

async function tagConditions(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const base = { grants: [grant("seed", fact(alice))], nowBefore: [fact(alice)] };
  for (const [terms, tag, matches] of [
    [["team:eng"], "team:eng", true], [["team:eng"], "team:eng-ui", false],
    [[any], "team:eng", true], [[any], "team", false],
    [[prefix], "team:eng-ui", true], [[prefix], "team:ui-eng-ui", false],
  ] as const) {
    await exercise(broker, account, { ...base, tag, rules: [rule("01", readPredicate([...terms])), unneededRead(tag)],
      nowAfter: matches ? [fact(alice), fact(worker)] : [fact(alice)] });
  }
  for (const [value, writer, trusted, matches] of [
    ["checkout", alice, [alice.id], true], ["other", alice, [alice.id], false],
    ["checkout", bob, [alice.id, bob.id], true], ["checkout", bob, [alice.id], false],
    ["checkout", child, [alice.id, bob.id], false],
  ] as const) {
    const tag = "project:checkout";
    const bobCap = writer === bob || writer === child ? [fact(bob)] : [];
    await exercise(broker, account, { ...base, tag, grants: [...base.grants, ...bobCap.map((row) => grant("peer-cap", row))],
      workerOwner: trusted.length > 1 ? bob.id : alice.id,
      assignments: [assignment(worker, `project:${value}`, writer, writer === alice ? alice.id : bob.id)],
      rules: [rule("01", readPredicate([join], { trustedOwners: trusted, author: trusted.length > 1 ? bob : alice })), unneededRead(tag)],
      nowBefore: [...base.nowBefore, ...bobCap], nowAfter: [...base.nowBefore, ...bobCap, ...(matches ? [fact(worker)] : [])] });
  }
  await exercise(broker, account, { tag: "project:checkout", rules: [rule("01", readPredicate([join]))], stop: "B", refuseRule: "01" });
  for (const term of ["*:eng", { ...prefix, prefix: "" }, { ...any, unknown: true }]) {
    await exercise(broker, account, { rules: [rule("01", readPredicate([term]))], stop: "K" });
  }
}

const forbidPeople = (id: string, extra: Record<string, unknown>) => rule(id, { forbid: true, who: { kind: "all-people" }, ...extra });
const peopleSeeds = [grant("seed-a", fact(alice)), grant("seed-b", fact(bob))];
const checkout = "project:checkout";
const onBob = [assignment(bob, checkout, alice)];
const bobLoss = { kind: "withdrawal-only", gains: [], losses: [fact(bob)], addedSupport: [], lostSupport: [], mixedHold: false };

async function personJoinForbid(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await exercise(broker, account, { grants: peopleSeeds, tag: checkout, assignments: onBob,
    rules: [forbidPeople("01", { tags: [join], whoTags: [join] })], nowBefore: [fact(alice), fact(bob)], nowAfter: [fact(alice)], classification: bobLoss });
}

async function personJoinForbidPost(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await exercise(broker, account, { grants: [...peopleSeeds, grant("seed-c", fact(bob, "post"))], tag: checkout, assignments: onBob,
    rules: [rule("01", readPredicate([join])), forbidPeople("02", { action: "post", tags: [join], whoTags: [join] })], stop: "K" });
}

async function personSameValueForbid(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await exercise(broker, account, { grants: peopleSeeds, tag: checkout, assignments: onBob,
    rules: [rule("01", { forbid: true, who: bob, tags: [join] })], nowBefore: [fact(alice), fact(bob)], nowAfter: [fact(alice)], classification: bobLoss });
}

async function personWhoExceptForbid(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await exercise(broker, account, { grants: peopleSeeds, tag: checkout, assignments: onBob,
    rules: [rule("01", { forbid: true, who: bob, tags: [], whoExcept: [join] })], nowBefore: [fact(alice)], nowAfter: [fact(alice), fact(bob)] });
}

async function personObjectWithoutPrincipal(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await exercise(broker, account, { grants: [grant("seed", fact(alice))], assignments: [assignment(stranger, "team:eng", alice)],
    rules: [rule("01")], stop: "K" });
}

async function endpointObjectIsUnevaluated(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await exercise(broker, account, { grants: [grant("seed", fact(alice))], assignments: [assignment(linear, "team:eng", alice)],
    rules: [rule("01")], stop: "K" });
}

async function neutralEdit(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const stable = [fact(alice)];
  await exercise(broker, account, { rules: [rule("01", readPredicate(["team:eng", "team:ops"]))], grants: [grant("seed", stable[0]!)],
    nowBefore: stable, nowAfter: stable, replacementOnly: true });
  const previous = assignment(build, "team:eng", child, alice.id, 850, true);
  await exercise(broker, account, { rules: [rule("01", readPredicate(["team:eng"], { who: worker }))], grants: [grant("seed", stable[0]!)],
    previous, assignments: [previous], retirement: true, childOwner: alice.id, nowBefore: stable, nowAfter: [...stable, fact(worker)] });
}

async function fixedPoint(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const stable = [fact(alice), fact(alice, "read", "other"), fact(bob)];
  const first = rule("01");
  const second = rule("02", { who: child, author: worker, tags: [] });
  const seed = stable.map((row, i) => grant(`seed-${i}`, row));
  for (const rules of [[first, second], [second, first]]) {
    await exercise(broker, account, { rules, grants: seed, childOwner: alice.id, nowBefore: stable, nowAfter: [...stable, fact(worker), fact(child)] });
  }
  await exercise(broker, account, { rules: [rule("01", { author: child }), second], grants: seed,
    childOwner: alice.id, nowBefore: stable, nowAfter: stable });
  await exercise(broker, account, { rules: [first, second, rule("03", { forbid: true, tags: [] })],
    grants: [...seed, grant("direct", fact(worker)), grant("launch", fact(worker), [fact(alice)])],
    childOwner: alice.id, nowBefore: stable, nowAfter: stable });
}

async function chosenModes(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const stable = [fact(alice, "access")];
  const admission = rule("01", { side: "object", who: child });
  const grants = [grant("controller", stable[0]!)];
  await exercise(broker, account, { rules: [admission], grants, choice6: true, nowBefore: stable, nowAfter: [...stable, fact(child)] });
  for (const forbid of [rule("02", { author: bob, who: child, forbid: true, tags: [] }), rule("02", { who: worker, forbid: true, tags: [] })]) {
    await exercise(broker, account, { rules: [admission, forbid], grants, choice6: true, nowBefore: stable, nowAfter: stable });
  }
  await exercise(broker, account, { rules: [admission], grants, choice6: "unproved", stop: "K" });
}

async function nonRead(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const stable = [fact(alice), fact(alice, "post")];
  const seeds = stable.map((row, index) => grant(`seed-${index}`, row));
  const post = rule("02", { action: "post" });
  await exercise(broker, account, { rules: [rule("01"), post], grants: seeds, stop: "K" });
  await exercise(broker, account, { rules: [rule("01")], grants: [...seeds, grant("post-path", fact(worker, "post"), [fact(worker)])], stop: "K" });
  const withdrawal = rule("03", { who: child, tags: [], except: ["team:eng"] });
  await exercise(broker, account, { rules: [rule("01"), post, withdrawal], childOwner: alice.id, grants: seeds, stop: "K" });
  const redundant = [...seeds, grant("other-source", fact(worker, "post"))];
  await exercise(broker, account, { rules: [rule("01"), post], grants: redundant, removable: ["other-source"], stop: "K" });
  const exceptPost = rule("02", { action: "post", tags: [], except: ["team:eng"] });
  await exercise(broker, account, { rules: [rule("01"), exceptPost], grants: redundant, removable: ["other-source"], stop: "K" });
  await exercise(broker, account, { rules: [rule("01"), post], grants: redundant, removable: null, stop: "K" });
  await exercise(broker, account, { rules: [rule("01"), rule("02", { action: "discover", forbid: true })], grants: seeds, stop: "K" });
  await exercise(broker, account, { rules: [rule("01"), post], grants: redundant,
    nowBefore: [...stable, fact(worker, "post")], nowAfter: [...stable, fact(worker), fact(worker, "post")] });
  await exercise(broker, account, { rules: [rule("01"), post], grants: [...redundant, grant("unrelated", fact(bob, "post"), [fact(alice, "post")])],
    removable: ["seed-1"], nowBefore: [...stable, fact(bob, "post"), fact(worker, "post")],
    nowAfter: [...stable, fact(bob, "post"), fact(worker), fact(worker, "post")] });
}

export const g3Cells = [
  ["13 TagConditions (cross-owner join: OWNER CHOICE 4)", tagConditions],
  ["13a TagConditions on people: a forbid joined by whoTags on a person object withdraws that person's read", personJoinForbid],
  ["13b TagConditions on people: the same forbid on post stops K", personJoinForbidPost],
  ["13c TagConditions on people: a same-value join in tags on a forbid that names the person withdraws that person's read", personSameValueForbid],
  ["13d TagConditions on people: whoExcept on a person object exempts that person from a forbid", personWhoExceptForbid],
  ["13e TagConditions on people: a person object that is no principal of the domain stops K", personObjectWithoutPrincipal],
  ["13f TagConditions guard: an endpoint object the effect step does not evaluate stops K", endpointObjectIsUnevaluated],
  ["16 NeutralEdit and prospective takeover", neutralEdit],
  ["17 FixedPoint", fixedPoint],
  ["17 FixedPoint: private admission and launcher inheritance (OWNER CHOICE 6)", chosenModes],
  ["18 NonRead", nonRead],
] as const;
