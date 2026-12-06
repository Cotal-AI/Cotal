import { encodeUser } from "@nats-io/jwt";
import { createAccount, createUser } from "@nats-io/nkeys";
import type { TagProfile } from "../src/channel-tag-profiles.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { alice, bob, child, worker, exercise, fact, grant, rule } from "./channel-tag-decision-effects.js";

const ownerRead = fact(alice), bobRead = fact(bob), workerRead = fact(worker);
const subject = "fixture.read.build", fixed = "fixture.fixed";
const block = (subject: string) => JSON.stringify({ pub: { allow: [fixed] }, sub: { allow: [subject] } });
const native = (id: string, principal: typeof worker | typeof child, placement = id, row = subject): TagProfile => ({
  id, principal, state: "current", lineage: `${id}-lineage`, placements: [placement], ceiling: [fact(principal)], accepted: [],
  controlled: true, acceptedBlock: null, paths: [{ placement, generation: "g1", kind: "native", controlled: true, downstream: true,
    rows: [{ fact: fact(principal), subject: row }] }],
});

const common = { grants: [grant("owner", ownerRead)], rules: [rule("01")], nowBefore: [ownerRead], nowAfter: [ownerRead, workerRead] };
const memberSchedule = (limit = 2) => JSON.stringify({ v: 1, kind: "member", member: alice.id, revision: "1", anchor: 0, duration: 2, limit });
const window = { revision: "1", start: 0, end: 2, spent: 0, carry: 0, unresolved: false };
const service = (units: number) => ({ outstanding: [{ lineage: "old-owed", due: 0 }],
  windows: [{ at: 2, units, spent: 0, reserved: 0 }], offline: [] });

// STAND-IN: the bounded exact credential and a full private transport frame, produced without release.
async function nativeProof(profile: TagProfile, limits = { signed: 16384, transport: 16384, outside: 2048 }) {
  const account = createAccount(), user = createUser();
  const signed = await encodeUser("bounded-profile", user, account, { pub: { allow: [fixed] }, sub: { allow: [profile.paths![0]!.rows[0]!.subject] } });
  return { profile: profile.id, placement: profile.placements[0], generation: "g1", limits,
    reserve: { fixedJwtJson: 350, signatureAndSeparators: 90, frameOverhead: 128, fixedSubjects: { pub: [fixed], denyPub: [], denySub: [] } },
    replacement: { due: 2, candidate: { issuer: account.getPublicKey(), holder: user.getPublicKey(), signed,
      frames: [JSON.stringify({ jwt: signed })] } } };
}

async function guaranteeBeforeFit(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker);
  const proof = await nativeProof(profile, { signed: 100, transport: 100, outside: 100 });
  await exercise(broker, account, { ...common, profiles: [profile], schedules: [memberSchedule()], stop: "K",
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window, service: service(1) }) });
}

async function fitBeforeBalance(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker);
  const proof = await nativeProof(profile, { signed: 16384, transport: 16384, outside: 2048 });
  const original = proof.replacement.candidate;
  const large = { ...proof, replacement: { ...proof.replacement, candidate: { ...original,
    frames: [JSON.stringify({ jwt: original.signed, framing: "x".repeat(20000) })] } } };
  await exercise(broker, account, { ...common, profiles: [profile], schedules: [memberSchedule()], stop: "Zt",
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [large], window: { ...window, spent: 2 }, service: service(2) }) });
}

async function measuredWindow(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker);
  const proof = await nativeProof(profile);
  await exercise(broker, account, { ...common, profiles: [profile], schedules: [memberSchedule()], stop: "W", windowEnd: 4,
    beforeDecision: (f) => f.editFixtureHead((head) => ({ ...head, now: 2100, horizon: 2000 })),
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [{ ...proof, replacement: { ...proof.replacement, due: 4 } }], window: { ...window, start: 2, end: 4, spent: 2 }, service: {
      outstanding: [], windows: [{ at: 3, units: 1, spent: 0, reserved: 0 }], offline: [],
    } }) });
}

async function heldOnlyBytes(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = { ...native("held", worker), accepted: [workerRead], acceptedBlock: { profile: "held", lineage: "held-lineage", bytes: block(subject) } };
  const grants = [grant("owner", ownerRead), grant("outside-owner", bobRead), grant("retained", workerRead)];
  await exercise(broker, account, { ...common, profiles: [profile], workerOwner: bob.id, rules: [rule("01")], grants,
    sourceOwners: { retained: bob.id }, removable: ["retained"], nowBefore: [ownerRead, bobRead, workerRead], nowAfter: [ownerRead, bobRead, workerRead],
    stop: "K", guarantee: (cut) => ({ position: cut.snapshot.revision, native: [], window: null, service: null }) });
}

export const guaranteeCells = [
  ["22 FutureGuarantee: required reservation precedes fit", guaranteeBeforeFit],
  ["23 WholeFit: transport refusal precedes measured balance", fitBeforeBalance],
  ["24 HeldOnly: exact bytes require a bound", heldOnlyBytes],
  ["25 DecisionWindow: actual ordered slot (OWNER CHOICE 3)", measuredWindow],
] as const;
