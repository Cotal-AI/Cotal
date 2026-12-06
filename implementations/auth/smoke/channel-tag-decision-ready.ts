import type { ChannelTagDecisionEvidence } from "../src/channel-tag-gates.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { alice, assignment, bob, child, exercise, fact, grant, rule, worker } from "./channel-tag-decision-effects.js";

const ownerRead = fact(alice), workerRead = fact(worker), childRead = fact(child);
const noNative = { kind: "assured", native: [], window: null, outsideWindow: null, principalUnits: 0, outsideUnits: 0 };
// STAND-IN: the decided slot has no native profiles, candidate, measured ledger or dispatch demand.
const mediatedGuarantee: NonNullable<ChannelTagDecisionEvidence["tagGuarantee"]> = (cut) => ({
  position: cut.snapshot.revision, native: [], window: null, service: null,
});
const mediated = { guarantee: mediatedGuarantee, assurance: noNative, grants: [grant("owner", ownerRead)], nowBefore: [ownerRead] };
const G4Only: typeof mediatedGuarantee = () => { throw new Error("unproved effect reached the guarantee"); };

async function values(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const any = { kind: "category-any", category: "team" };
  const prefix = { kind: "value-prefix", category: "team", prefix: "eng-" };
  for (const [term, positive, negative] of [
    ["team:eng", "team:eng", "team:eng-ui"], [any, "team:eng", "team"], [prefix, "team:eng-ui", "team:ui-eng-ui"],
  ] as const) {
    for (const [tag, matches] of [[positive, true], [negative, false]] as const) {
      await exercise(broker, account, { ...mediated, tag,
        rules: [rule("01", { tags: [term] }), rule("02", { tags: [tag, "missing"] })],
        consulted: matches ? ["01", "02"] : ["02"], nowAfter: matches ? [ownerRead, workerRead] : [ownerRead] });
    }
  }
}

const join = { kind: "value-join", category: "project" };
const project = "project:checkout";

async function sameOwnerJoin(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const peer of [project, "project:other", null]) {
    await exercise(broker, account, { ...mediated, tag: project, rules: [rule("01", { tags: [join] })], consulted: ["01"],
      assignments: peer ? [assignment(worker, peer, alice)] : [], nowAfter: peer === project ? [ownerRead, workerRead] : [ownerRead] });
  }
}

async function crossOwnerJoin(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const bobRead = fact(bob);
  for (const [peer, writer, trustedOwners, matches] of [
    [project, bob, [alice.id, bob.id], true], ["project:other", bob, [alice.id, bob.id], false],
    [project, bob, [alice.id], false], [project, child, [alice.id, bob.id], false],
  ] as const) {
    await exercise(broker, account, { ...mediated, tag: project, grants: [...mediated.grants, grant("peer-cap", bobRead)],
      workerOwner: bob.id, assignments: [assignment(worker, peer, writer, bob.id)],
      rules: [rule("01", { tags: [join], author: bob, trustedOwners })], consulted: ["01"],
      nowBefore: [ownerRead, bobRead], nowAfter: matches ? [ownerRead, bobRead, workerRead] : [ownerRead, bobRead] });
  }
}

async function readExceptions(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const peer of [project, "project:other"]) {
    const matches = peer === project;
    await exercise(broker, account, { ...mediated, tag: project, rules: [rule("01", { tags: [], whoExcept: [join] })],
      assignments: [assignment(worker, peer, alice)], consulted: ["01"], nowBefore: [ownerRead, workerRead],
      nowAfter: matches ? [ownerRead] : [ownerRead, workerRead], ...(matches ? {
        classification: { kind: "withdrawal-only", gains: [], losses: [workerRead], addedSupport: [], lostSupport: [], mixedHold: false },
        assurance: { kind: "assured", native: [], window: null, outsideWindow: null },
      } : {}) });
  }
  await exercise(broker, account, { ...mediated, rules: [rule("01", { tags: [], except: ["team:eng"] })],
    consulted: ["01"], nowBefore: [ownerRead, workerRead], nowAfter: [ownerRead],
    classification: { kind: "withdrawal-only", gains: [], losses: [workerRead], addedSupport: [], lostSupport: [], mixedHold: false },
    assurance: { kind: "assured", native: [], window: null, outsideWindow: null } });
}

async function neutralWithdrawal(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const seed = { ...mediated, rules: [rule("01", { tags: ["team:eng", "team:ops"] })], nowAfter: [ownerRead], replacementOnly: true };
  const source = { source: "owner", member: alice.id, requires: [] };
  await exercise(broker, account, { ...seed, removals: [{ ...source, restriction: "whole" }] });
  await exercise(broker, account, { ...seed, removals: [{ ...source, restriction: "narrowing-unproved" }], guarantee: G4Only, stop: "K" });
}

async function fixedPointOrders(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const unrelated = fact(bob, "read", "other");
  const stable = [ownerRead, unrelated];
  const grants = [...mediated.grants, grant("unrelated", unrelated)];
  const derived = rule("02", { who: child, author: worker, tags: [] });
  const seeded = rule("01"), cycle = rule("01", { author: child });
  for (const reverse of [false, true]) {
    const rows = (first: typeof seeded) => reverse ? [derived, first] : [first, derived];
    const seed = { ...mediated, childOwner: alice.id, grants, nowBefore: stable };
    await exercise(broker, account, { ...seed, rules: rows(seeded), nowAfter: [...stable, workerRead, childRead] });
    await exercise(broker, account, { ...seed, rules: rows(cycle), nowAfter: stable });
    await exercise(broker, account, { ...seed, rules: rows(cycle), grants: [...grants, grant("cycle-cap", childRead)],
      nowBefore: [...stable, childRead], nowAfter: [...stable, workerRead, childRead] });
  }
}

async function forbidWins(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const allow = rule("01"), derived = rule("02", { who: child, author: worker, tags: [] });
  const forbid = rule("03", { forbid: true, tags: [] });
  const grants = [...mediated.grants, grant("direct", workerRead), grant("launch", workerRead, [ownerRead])];
  const seed = { ...mediated, grants, childOwner: alice.id };
  for (const rules of [[allow, derived, forbid], [forbid, derived, allow]]) {
    await exercise(broker, account, { ...seed, rules, nowAfter: [ownerRead] });
  }
  const permitted = [ownerRead, workerRead, childRead];
  await exercise(broker, account, { ...seed, rules: [allow, derived], nowBefore: permitted, nowAfter: permitted });
}

async function chosenForbids(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const controller = fact(alice, "access");
  const admission = rule("01", { side: "object", who: child });
  const seed = { ...mediated, grants: [grant("controller", controller)], nowBefore: [controller], choice6: true as const };
  await exercise(broker, account, { ...seed, rules: [admission], nowAfter: [controller, childRead] });
  for (const deny of [rule("02", { author: bob, who: child, forbid: true, tags: [] }), rule("02", { who: worker, forbid: true, tags: [] })]) {
    await exercise(broker, account, { ...seed, rules: [admission, deny], nowAfter: [controller] });
  }
  await exercise(broker, account, { ...seed, rules: [admission], choice6: "unproved", guarantee: G4Only, stop: "K" });
}

async function nonReadSupport(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const ownerPost = fact(alice, "post"), workerPost = fact(worker, "post"), bobPost = fact(bob, "post");
  const seed = { ...mediated, rules: [rule("01"), rule("02", { action: "post" })], consulted: ["01", "02"],
    grants: [...mediated.grants, grant("owner-post", ownerPost), grant("retained-post", workerPost), grant("dependent", bobPost, [ownerPost])],
    removable: ["owner-post"], nowBefore: [ownerRead, ownerPost, workerPost, bobPost], nowAfter: [ownerRead, ownerPost, workerRead, workerPost, bobPost] };
  await exercise(broker, account, seed);
  await exercise(broker, account, { ...seed, missingWorld: "withdrawals", guarantee: G4Only, stop: "K" });
  await exercise(broker, account, { ...seed, removable: ["retained-post"], guarantee: G4Only, stop: "K" });
}

async function ownerQuota(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const channel = { kind: "channel", id: "build" } as const;
  const assigned = Array.from({ length: 64 }, (_, idx) => `seed:${idx}`);
  const otherOwner = assigned.map((tag) => assignment(channel, tag, bob, bob.id));
  const own = assigned.map((tag) => assignment(channel, tag, alice));
  const seed = { ...mediated, rules: [rule("01")], nowAfter: [ownerRead, workerRead] };
  await exercise(broker, account, { ...seed, assignments: [...otherOwner, ...own.slice(1)] });
  await exercise(broker, account, { ...seed, assignments: [...otherOwner, ...own], stop: "Q", guarantee: G4Only });
}

export const finalReadyCells = [
  ["13 final exact, category-any and prefix", values],
  ["13 final equal, unequal and absent peer values", sameOwnerJoin],
  ["13 final cross-owner join trust and eligibility (OWNER CHOICE 4)", crossOwnerJoin],
  ["13 final read exceptions and subject join", readExceptions],
  ["16 final neutral with whole-removal proof and narrowing control", neutralWithdrawal],
  ["17 final least fixed point and unseeded cycle in both orders", fixedPointOrders],
  ["17 final forbid defeats direct and launch grants in both orders", forbidWins],
  ["17 final controller admission and inherited forbids (OWNER CHOICE 6)", chosenForbids],
  ["18(c) final consulting non-read with lawful support controls", nonReadSupport],
  ["R22 final ready at 63 in the owner slice, quota at 64", ownerQuota],
] as const;
