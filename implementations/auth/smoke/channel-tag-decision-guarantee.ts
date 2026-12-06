import assert from "node:assert/strict";
import { encodeUser } from "@nats-io/jwt";
import { createAccount, createUser } from "@nats-io/nkeys";
import type { TagProfile } from "../src/channel-tag-profiles.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { alice, bob, child, worker, exercise, fact, grant, rule } from "./channel-tag-decision-effects.js";

const ownerRead = fact(alice), bobRead = fact(bob), workerRead = fact(worker), childRead = fact(child);
const subject = "fixture.read.build", fixed = "fixture.fixed";
const block = (subject: string) => JSON.stringify({ pub: { allow: [fixed] }, sub: { allow: [subject] } });
export const native = (id: string, principal: typeof worker | typeof child, placement = id, row = subject): TagProfile => ({
  id, principal, state: "current", lineage: `${id}-lineage`, placements: [placement], ceiling: [fact(principal)], accepted: [],
  controlled: true, acceptedBlock: null, paths: [{ placement, generation: "g1", kind: "native", controlled: true, downstream: true,
    rows: [{ fact: fact(principal), subject: row }] }],
});

const common = { grants: [grant("owner", ownerRead)], rules: [rule("01")], nowBefore: [ownerRead], nowAfter: [ownerRead, workerRead] };
export const memberSchedule = (limit = 2) => JSON.stringify({ v: 1, kind: "member", member: alice.id, revision: "1", anchor: 0, duration: 2, limit });
const window = { revision: "1", start: 0, end: 2, spent: 0, carry: 0, unresolved: false };
const service = (units: number) => ({ outstanding: [{ lineage: "old-owed", due: 0 }],
  windows: [{ at: 2, units, spent: 0, reserved: 0 }], offline: [] });

// STAND-IN: the bounded exact credential and a full private transport frame, produced without release.
export async function nativeProof(profile: TagProfile, limits = { signed: 16384, transport: 16384, outside: 2048 }) {
  const account = createAccount(), user = createUser();
  const signed = await encodeUser("bounded-profile", user, account, { pub: { allow: [fixed] }, sub: { allow: profile.paths![0]!.rows.map(({ subject }) => subject) } });
  return { profile: profile.id, placement: profile.placements[0], generation: "g1", limits,
    reserve: { fixedJwtJson: 350, signatureAndSeparators: 90, frameOverhead: 128, fixedSubjects: { pub: [fixed], denyPub: [], denySub: [] } },
    replacement: { due: 2, candidate: { issuer: account.getPublicKey(), holder: user.getPublicKey(), signed,
      frames: [JSON.stringify({ jwt: signed })] } } };
}

const noNative = { kind: "assured", native: [], window: null, outsideWindow: null, principalUnits: 0, outsideUnits: 0 };

async function finalMediated(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const ready = { guarantee: (cut: Parameters<NonNullable<Parameters<typeof exercise>[2]["guarantee"]>>[0]) => ({
    position: cut.snapshot.revision, native: [], window: null, service: null,
  }), assurance: noNative };
  await exercise(broker, account, { ...common, ...ready });
  await exercise(broker, account, { ...common, ...ready, missingWorld: "paths", stop: "K" });
  await exercise(broker, account, { ...common, ...ready, tag: "team:eng-ui", rules: [rule("01", { tags: [{ kind: "value-prefix", category: "team", prefix: "eng-" }] })] });
  await exercise(broker, account, { ...common, ...ready, rules: [rule("01", { tags: ["team:eng", "team:ops"] })],
    nowAfter: [ownerRead], replacementOnly: true });
  await exercise(broker, account, { ...common, ...ready, rules: [rule("02", { who: child, author: worker, tags: [] }), rule("01")],
    childOwner: alice.id, nowAfter: [ownerRead, workerRead, childRead] });
  const ownerPost = fact(alice, "post"), workerPost = fact(worker, "post");
  await exercise(broker, account, { ...common, ...ready, rules: [rule("01"), rule("02", { action: "post" })],
    grants: [...common.grants, grant("owner-post", ownerPost), grant("worker-post", workerPost)],
    nowBefore: [ownerRead, ownerPost, workerPost], nowAfter: [ownerRead, ownerPost, workerRead, workerPost] });
}

export const gainProfileEffect = (profile: TagProfile, reader = workerRead) => ({ ...profile, before: [], after: [reader], gained: [reader], lost: [],
  held: [], affected: true, outsideBefore: [], outsideAfter: [], compiledGains: [reader], compiledLosses: [], deferredNative: [] });

export function nativeAssurance(proof: Awaited<ReturnType<typeof nativeProof>>, subject: string) {
  const { candidate } = proof.replacement;
  const encoded = Buffer.byteLength(JSON.stringify(subject)) + 1 + Buffer.byteLength(JSON.stringify(fixed)) + 1;
  const signed = Math.ceil(4 * (350 + encoded) / 3) + 90;
  const bound = { signed, transport: signed + 128, outside: Math.ceil(4 * Buffer.byteLength(JSON.stringify(subject)) / 3) };
  return { kind: "assured", native: [{ profile: proof.profile, placement: proof.placement, fit: {
    signed: Buffer.byteLength(candidate.signed), transports: candidate.frames.map((frame) => Buffer.byteLength(frame)), rows: [subject],
  }, outside: 0, priorShare: 0, bound }], window: { revision: "1", start: 0, end: 2, limit: 2, spent: 0, carry: 0 },
  outsideWindow: null, principalUnits: 1, outsideUnits: 0 };
}

async function futureGuaranteeVariants(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker);
  const proof = await nativeProof(profile);
  const seed = { ...common, profiles: [profile], schedules: [memberSchedule()], profileEffects: [gainProfileEffect(profile)] };
  for (const units of [1, 2]) {
    await exercise(broker, account, { ...seed, guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window,
      service: { ...service(units), windows: [{ at: 1, units: 1, spent: 1, reserved: 0 }, ...service(units).windows] } }),
      ...(units === 1 ? { stop: "K" } : { assurance: nativeAssurance(proof, subject) }) });
  }
  await exercise(broker, account, { ...seed, profiles: [{ ...profile, state: "offline" }], stop: "K", guarantee: (cut) => ({
    position: cut.snapshot.revision, native: [{ ...proof, replacement: { ...proof.replacement, due: "connect" } }], window,
    service: { outstanding: [], windows: [], offline: [] },
  }) });
  // The issuer's future credential may not silently change a fixed restriction in a held block.
  const heldRead = fact(worker, "read", "other"), heldSubject = "fixture.other";
  const held = { ...profile, ceiling: [workerRead, heldRead], accepted: [heldRead], paths: [{ ...profile.paths![0]!,
    rows: [...profile.paths![0]!.rows, { fact: heldRead, subject: heldSubject }] }],
    acceptedBlock: { profile: profile.id, lineage: profile.lineage!, bytes: JSON.stringify({
      pub: { allow: [fixed], deny: ["fixture.restricted"] }, sub: { allow: [heldSubject] },
    }) } };
  const heldProof = await nativeProof(held);
  await exercise(broker, account, { ...seed, profiles: [held], grants: [...seed.grants, grant("held-other", heldRead)], stop: "K",
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [heldProof], window, service: service(2),
  }) });
}

async function wholeFitVariants(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const a = native("a", worker), b = native("b", child, "b", "fixture.child.build");
  const fitA = await nativeProof(a, { signed: 16384, transport: 1000, outside: 2048 });
  const oversizedA = { ...fitA, replacement: { ...fitA.replacement, candidate: { ...fitA.replacement.candidate,
    frames: [JSON.stringify({ jwt: fitA.replacement.candidate.signed, framing: "x".repeat(1500) })] } } };
  const fitB = await nativeProof(b, { signed: 800, transport: 4096, outside: 2048 });
  const user = createUser(), signer = createAccount();
  const oversizedJwt = await encodeUser("x".repeat(1000), user, signer, { pub: { allow: [fixed] }, sub: { allow: ["fixture.child.build"] } });
  const oversizedB = { ...fitB, replacement: { ...fitB.replacement, candidate: { issuer: signer.getPublicKey(), holder: user.getPublicKey(),
    signed: oversizedJwt, frames: [JSON.stringify({ jwt: oversizedJwt })] } } };
  for (const profiles of [[a, b], [b, a]]) {
    await exercise(broker, account, { ...common, profiles, childOwner: alice.id, rules: [rule("01"), rule("02", { who: child })],
      schedules: [memberSchedule()], stop: "Zs", guarantee: (cut) => ({ position: cut.snapshot.revision, native: [oversizedA, oversizedB], window,
        service: { ...service(2), outstanding: [] } }) });
  }
  await exercise(broker, account, { ...common, profiles: [a, b], childOwner: alice.id, rules: [rule("01"), rule("02", { who: child })],
    schedules: [memberSchedule()], stop: "K", guarantee: (cut) => ({ position: cut.snapshot.revision,
      native: [{ ...oversizedA, replacement: { ...oversizedA.replacement, candidate: { ...oversizedA.replacement.candidate, frames: [] } } }, oversizedB],
      window, service: { ...service(2), outstanding: [] } }) });
  const unusable = { ...a, paths: [{ ...a.paths![0]!, rows: [{ fact: workerRead, subject: "fixture.required.build" }] }] };
  await exercise(broker, account, { ...common, profiles: [unusable, b], childOwner: alice.id, rules: [rule("01"), rule("02", { who: child })],
    schedules: [memberSchedule()], stop: "K", guarantee: (cut) => ({ position: cut.snapshot.revision,
      native: [oversizedA, oversizedB], window, service: { ...service(2), outstanding: [] } }) });
  const seed = { ...common, profiles: [a, b], childOwner: alice.id, rules: [rule("01"), rule("02", { who: child })],
    schedules: [memberSchedule()], nowAfter: [ownerRead, workerRead, childRead], profileEffects: [gainProfileEffect(a), gainProfileEffect(b, childRead)] };
  await exercise(broker, account, { ...seed, stop: "Zt", guarantee: (cut) => ({ position: cut.snapshot.revision,
    native: [oversizedA, fitB], window, service: { ...service(2), outstanding: [] } }) });
  const first = nativeAssurance(fitA, subject), second = nativeAssurance(fitB, "fixture.child.build");
  await exercise(broker, account, { ...seed, guarantee: (cut) => ({ position: cut.snapshot.revision,
    native: [fitA, fitB], window, service: { ...service(2), outstanding: [] } }),
    assurance: { ...first, native: [...first.native, ...second.native], principalUnits: 2 } });
}

async function heldOnlyVariants(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const row = `fixture.${"a".repeat(65)}`;
  assert.equal(Buffer.byteLength(JSON.stringify(row)), 75);
  const base = native("held", worker, "held", row);
  const profile = { ...base, accepted: [workerRead], acceptedBlock: { profile: "held", lineage: "held-lineage", bytes: block(row) } };
  const draft = await nativeProof(profile);
  const proof = { ...draft, replacement: null, limits: { ...draft.limits, outside: 100 } };
  const grants = [grant("owner", ownerRead), grant("outside-owner", bobRead), grant("retained", workerRead)];
  const retained = [ownerRead, bobRead, workerRead];
  const seed = { ...common, workerOwner: bob.id, grants, sourceOwners: { retained: bob.id }, removable: ["retained"],
    nowBefore: retained, nowAfter: retained, classification: { kind: "support-addition", gains: [], losses: [],
      addedSupport: [workerRead], lostSupport: [], mixedHold: false } };
  const heldEffect = { ...profile, before: [workerRead], after: [workerRead], gained: [], lost: [], held: [workerRead], affected: true,
    outsideBefore: [workerRead], outsideAfter: [], compiledGains: [], compiledLosses: [], deferredNative: [] };
  const noIssue = { outstanding: [], windows: [], offline: [] };
  for (const outside of [99, 100]) {
    const signed = Math.ceil(4 * (350 + 76 + 16) / 3) + 90;
    await exercise(broker, account, { ...seed, profiles: [profile], profileEffects: [heldEffect], guarantee: (cut) => ({
      position: cut.snapshot.revision, native: [{ ...proof, limits: { ...proof.limits, outside } }], window: null, service: noIssue,
    }), ...(outside === 99 ? { stop: "K" } : { assurance: { ...noNative, native: [{ profile: "held", placement: "held", fit: null,
      outside: 0, priorShare: 100, bound: { signed, transport: signed + 128, outside: 100 } }] } }) });
  }
  const wider = `${row}ab`;
  const excessive = { ...profile, paths: [{ ...profile.paths![0]!, rows: [{ fact: workerRead, subject: wider }] }],
    acceptedBlock: { ...profile.acceptedBlock, bytes: block(wider) } };
  await exercise(broker, account, { ...seed, profiles: [excessive], stop: "K", guarantee: (cut) => ({
    position: cut.snapshot.revision, native: [proof], window: null, service: noIssue,
  }) });
  await exercise(broker, account, { ...seed, profiles: [{ ...profile, acceptedBlock: undefined }], stop: "K",
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window: null, service: noIssue }) });
  const extraAccepted = { ...profile, acceptedBlock: { ...profile.acceptedBlock,
    bytes: JSON.stringify({ pub: { allow: [fixed] }, sub: { allow: [row, "fixture.unclassified"] } }) } };
  await exercise(broker, account, { ...seed, profiles: [extraAccepted], stop: "K",
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window: null, service: noIssue }) });
  const denied = "fixture.unclassified";
  const deniedExtra = { ...profile, acceptedBlock: { ...profile.acceptedBlock,
    bytes: JSON.stringify({ pub: { allow: [fixed] }, sub: { allow: [row, denied], deny: [denied] } }) } };
  const deniedSigned = Math.ceil(4 * (350 + 76 + 16 + Buffer.byteLength(JSON.stringify(denied)) + 1) / 3) + 90;
  await exercise(broker, account, { ...seed, profiles: [deniedExtra], profileEffects: [{ ...heldEffect, ...deniedExtra }],
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [{ ...proof,
      reserve: { ...proof.reserve, fixedSubjects: { ...proof.reserve.fixedSubjects, denySub: [denied] } } }], window: null, service: noIssue }),
    assurance: { ...noNative, native: [{ profile: "held", placement: "held", fit: null, outside: 0, priorShare: 100,
      bound: { signed: deniedSigned, transport: deniedSigned + 128, outside: 100 } }] } });
  const empty = { ...profile, accepted: [], acceptedBlock: null };
  const signed = Math.ceil(4 * (350 + 16) / 3) + 90;
  await exercise(broker, account, { ...seed, profiles: [empty], profileEffects: [{ ...heldEffect, ...empty, held: [], outsideBefore: [], outsideAfter: [] }],
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window: null, service: noIssue }), assurance: { ...noNative,
      native: [{ profile: "held", placement: "held", fit: null, outside: 0, priorShare: 0, bound: { signed, transport: signed + 128, outside: 0 } }] } });
}

async function outsideHeldOnly(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const grants = [grant("owner", ownerRead), grant("outside-owner", bobRead), grant("retained", workerRead)];
  const retained = [ownerRead, bobRead, workerRead];
  const seed = { ...common, rules: [rule("01", { author: bob })], workerOwner: bob.id, grants,
    sourceOwners: { retained: bob.id }, removable: ["retained"], nowBefore: retained, nowAfter: retained,
    classification: { kind: "support-addition", gains: [], losses: [], addedSupport: [workerRead], lostSupport: [], mixedHold: false },
    schedules: [memberSchedule(0), JSON.stringify({ v: 1, kind: "outside", revision: "1", anchor: 0, duration: 2, limit: 0 })] };
  const capacity = { outstanding: [], windows: [], offline: [] };
  for (const [extra, service, stop] of [["", capacity, undefined], ["a", capacity, "K"], ["", null, "K"]] as const) {
    const row = `fixture.${"a".repeat(65)}${extra}`;
    assert.equal(Math.ceil(Buffer.byteLength(JSON.stringify(row)) * 4 / 3), extra ? 102 : 100);
    const profile = { ...native("held", worker, "held", row), accepted: [workerRead],
      acceptedBlock: { profile: "held", lineage: "held-lineage", bytes: block(row) } };
    const draft = await nativeProof(profile);
    const proof = { ...draft, replacement: null, limits: { ...draft.limits, outside: 100 } };
    const signed = Math.ceil(4 * (350 + 76 + 16) / 3) + 90;
    await exercise(broker, account, { ...seed, profiles: [profile], stop, guarantee: (cut) => ({
      position: cut.snapshot.revision, native: [proof], window: { ...window, spent: 1 }, service,
      outsideWindow: { ...window, spent: 1 },
    }), profileEffects: [{ ...profile, before: [workerRead], after: [workerRead], gained: [], lost: [], held: [workerRead], affected: true,
      outsideBefore: [workerRead], outsideAfter: [workerRead], compiledGains: [], compiledLosses: [], deferredNative: [] }],
      assurance: { ...noNative, native: [{ profile: "held", placement: "held", fit: null, outside: 100, priorShare: 100,
        bound: { signed, transport: signed + 128, outside: 100 } }] } });
  }
}

async function guaranteeBeforeFit(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker);
  const proof = await nativeProof(profile, { signed: 100, transport: 100, outside: 100 });
  await exercise(broker, account, { ...common, profiles: [profile], schedules: [memberSchedule()], stop: "K",
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window, service: service(1) }) });
}

async function serviceBeforeFit(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker);
  const proof = await nativeProof(profile, { signed: 16384, transport: 1000, outside: 2048 });
  const replacement = { ...proof.replacement, candidate: { ...proof.replacement.candidate,
    frames: [JSON.stringify({ jwt: proof.replacement.candidate.signed, framing: "x".repeat(1500) })] } };
  for (const [capacity, stop] of [[null, "K"], [service(1), "K"], [service(2), "Zt"]] as const) {
    await exercise(broker, account, { ...common, profiles: [profile], schedules: [memberSchedule()], stop,
      guarantee: (cut) => ({ position: cut.snapshot.revision, native: [{ ...proof, replacement }], window, service: capacity }) });
  }
}

async function prospectiveBound(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const row = `fixture.${"a".repeat(65)}`;
  assert.equal(Buffer.byteLength(JSON.stringify(row)), 75);
  const profile = native("worker", worker, "native", row);
  const proof = await nativeProof(profile);
  for (const outside of [99, 100]) {
    await exercise(broker, account, { ...common, profiles: [profile], schedules: [memberSchedule()],
      profileEffects: [gainProfileEffect(profile)], guarantee: (cut) => ({ position: cut.snapshot.revision,
        native: [{ ...proof, limits: { ...proof.limits, outside } }], window, service: service(2) }),
      ...(outside === 99 ? { stop: "K" } : { assurance: nativeAssurance(proof, row) }) });
  }
}

async function offlineCapacity(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = { ...native("offline", worker), state: "offline" } as const;
  const proof = await nativeProof(profile);
  const replacement = { ...proof.replacement, due: "connect" } as const;
  const seed = { ...common, profiles: [profile], schedules: [memberSchedule()], profileEffects: [gainProfileEffect(profile)],
    assurance: nativeAssurance(proof, subject) };
  for (const units of [0, 1]) {
    await exercise(broker, account, { ...seed, guarantee: (cut) => ({ position: cut.snapshot.revision, native: [{ ...proof, replacement }], window,
      service: { outstanding: [], windows: [], offline: [{ placement: "offline", eligibleLineages: ["offline-lineage"], maxConcurrent: 1, units }] },
    }), ...(units ? {} : { stop: "K" }) });
  }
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

async function windowVariants(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker), proof = await nativeProof(profile);
  const rollover = { ...common, profiles: [profile], schedules: [memberSchedule()], profileEffects: [gainProfileEffect(profile)],
    beforeDecision: (f: Parameters<NonNullable<Parameters<typeof exercise>[2]["beforeDecision"]>>[0]) =>
      f.editFixtureHead((head) => ({ ...head, now: 2100, horizon: 2000 })) };
  const later = { ...proof, replacement: { ...proof.replacement, due: 4 } };
  const current = { ...window, start: 2, end: 4 };
  const capacity = { outstanding: [], windows: [{ at: 3, units: 1, spent: 0, reserved: 0 }], offline: [] };
  const assurance = nativeAssurance(proof, subject);
  await exercise(broker, account, { ...rollover, guarantee: (cut) => ({ position: cut.snapshot.revision, native: [later], window: current, service: capacity }),
    assurance: { ...assurance, window: { ...assurance.window, start: 2, end: 4 } } });
  await exercise(broker, account, { ...rollover, stop: "K", guarantee: (cut) => ({ position: cut.snapshot.revision, native: [later], window: null, service: capacity }) });
  const edited = JSON.stringify({ ...JSON.parse(memberSchedule()), revision: "2", anchor: 1, duration: 3,
    changedAt: 1, previousRevision: "1", previousAnchor: 0, previousDuration: 2 });
  await exercise(broker, account, { ...rollover, schedules: [edited], stop: "W", windowEnd: 4,
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [later], service: capacity,
      window: { ...window, revision: "2", start: 1, end: 4, spent: 0, activeBeforeEdit: { revision: "1", start: 0, end: 2, spent: 1, carry: 1 } } }) });
  await exercise(broker, account, { ...common, profiles: [profile], schedules: [memberSchedule()], stop: "S",
    beforeDecision: (f) => f.editFixtureHead((head) => ({ ...head, policy: { ...head.policy as object, revision: "8", schedules: [memberSchedule(1)] } })),
    guarantee: () => { throw new Error("stale must precede guarantee"); } });
  await exercise(broker, account, { ...common, profiles: [profile], schedules: [memberSchedule(1)], stop: "W", windowEnd: 2,
    guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window: { ...window, spent: 1 }, service: service(2) }) });
}

async function limitOnlyRevision(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker), proof = await nativeProof(profile);
  const oldSchedule = memberSchedule(4);
  const newSchedule = JSON.stringify({ ...JSON.parse(memberSchedule(1)), revision: "2" });
  const edit = (f: Parameters<NonNullable<Parameters<typeof exercise>[2]["beforeDecision"]>>[0]) =>
    f.editPolicy({ revision: "8", schedules: [newSchedule] });
  const seed = { ...common, profiles: [profile], schedules: [oldSchedule], profileEffects: [gainProfileEffect(profile)] };
  await exercise(broker, account, { ...seed, beforeDecision: edit, stop: "S",
    guarantee: () => { throw new Error("stale must precede the new schedule check"); } });
  for (const spent of [0, 1]) {
    const assurance = nativeAssurance(proof, subject);
    await exercise(broker, account, { ...seed, beforeRegistration: edit, expectedRevision: "8",
      guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window: { ...window, revision: "2", spent }, service: service(2) }),
      ...(spent ? { stop: "W", windowEnd: 2 } : { assurance: { ...assurance, window: { ...assurance.window, revision: "2", limit: 1 } } }) });
  }
}

async function durationEditLedger(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker), proof = await nativeProof(profile);
  const schedule = JSON.stringify({ ...JSON.parse(memberSchedule(4)), revision: "2", anchor: 1, duration: 3,
    changedAt: 1, previousRevision: "1", previousAnchor: 0, previousDuration: 2 });
  const seed = { ...common, profiles: [profile], schedules: [schedule], profileEffects: [gainProfileEffect(profile)] };
  const assurance = nativeAssurance(proof, subject);
  const active = { ...window, revision: "2", start: 1, end: 4, spent: 1,
    activeBeforeEdit: { revision: "1", start: 0, end: 2, spent: 1, carry: 1 } };
  await exercise(broker, account, { ...seed, guarantee: (cut) => ({ position: cut.snapshot.revision,
    native: [proof], window: active, service: service(2),
  }), assurance: { ...assurance, window: { revision: "2", start: 1, end: 4, limit: 4, spent: 2, carry: 1 } } });
  const later = { ...seed, beforeDecision: (f: Parameters<NonNullable<Parameters<typeof exercise>[2]["beforeDecision"]>>[0]) =>
    f.editFixtureHead((head) => ({ ...head, now: 4100, horizon: 4000 })) };
  const current = { ...window, revision: "2", start: 4, end: 7 };
  const capacity = { outstanding: [], windows: [{ at: 5, units: 1, spent: 0, reserved: 0 }], offline: [] };
  for (const activeBeforeEdit of [undefined, active.activeBeforeEdit]) {
    await exercise(broker, account, { ...later, guarantee: (cut) => ({ position: cut.snapshot.revision,
      native: [{ ...proof, replacement: { ...proof.replacement, due: 6 } }], window: { ...current, activeBeforeEdit }, service: capacity,
    }), ...(activeBeforeEdit ? { stop: "K" } : { assurance: { ...assurance,
      window: { revision: "2", start: 4, end: 7, limit: 4, spent: 0, carry: 0 } } }) });
  }
}

async function outsideRate(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile = native("worker", worker), proof = await nativeProof(profile);
  const outsideSchedule = JSON.stringify({ v: 1, kind: "outside", revision: "1", anchor: 0, duration: 2, limit: 1 });
  const seed = { ...common, profiles: [profile], workerOwner: bob.id, rules: [rule("01", { author: bob })],
    grants: [...common.grants, grant("outside-owner", bobRead)], nowBefore: [ownerRead, bobRead], nowAfter: [ownerRead, bobRead, workerRead],
    schedules: [memberSchedule(), outsideSchedule], profileEffects: [gainProfileEffect(profile)] };
  const assurance = nativeAssurance(proof, subject);
  for (const ledger of [window, { ...window, spent: 1 }, { ...window, carry: 1 }]) {
    await exercise(broker, account, { ...seed, guarantee: (cut) => ({ position: cut.snapshot.revision, native: [proof], window,
      outsideWindow: ledger, service: service(2),
    }), ...(ledger.carry ? { stop: "K" } : ledger.spent ? { stop: "W", windowEnd: 2 } : {
      assurance: { ...assurance, native: assurance.native.map((row) => ({ ...row, outside: row.bound.outside })), outsideUnits: 1,
        outsideWindow: { ...assurance.window, limit: 1 } },
    }) });
  }
}

async function unprovedOptionalCoverage(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const other = fact(worker, "read", "other");
  const optionalSubject = "fixture.read.other";
  const base = native("worker", worker);
  const profile = { ...base, ceiling: [workerRead, other],
    paths: [{ ...base.paths![0]!, rows: [...base.paths![0]!.rows, { fact: other, subject: optionalSubject }] }] };
  const outsideSchedule = JSON.stringify({ v: 1, kind: "outside", revision: "1", anchor: 0, duration: 2, limit: 1 });
  const exact = await nativeProof(base), optional = await nativeProof(profile);
  const exactAssurance = nativeAssurance(exact, subject);
  const cap = exactAssurance.native[0]!.bound.outside;
  const seed = { ...common, profiles: [profile], workerOwner: bob.id, rules: [rule("01", { author: bob })],
    grants: [...common.grants, grant("outside-owner", bobRead), grant("optional-read", other)],
    sourceOwners: { "optional-read": bob.id }, nowBefore: [ownerRead, bobRead, other], nowAfter: [ownerRead, bobRead, workerRead, other],
    schedules: [memberSchedule(), outsideSchedule], profileEffects: [{ ...gainProfileEffect(profile), before: [other], after: [workerRead, other] }] };
  for (const [proof, stop] of [[exact, undefined], [optional, "K"]] as const) {
    await exercise(broker, account, { ...seed, stop, guarantee: (cut) => ({ position: cut.snapshot.revision,
      native: [{ ...proof, limits: { ...proof.limits, outside: cap } }], window, outsideWindow: window, service: service(2),
    }), assurance: { ...exactAssurance, native: exactAssurance.native.map((row) => ({ ...row, outside: cap })), outsideUnits: 1,
      outsideWindow: { ...exactAssurance.window, limit: 1 } } });
  }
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
  ["25 DecisionWindow: rollover, duration edit and stale schedule (OWNER CHOICE 3)", windowVariants],
  ["25 DecisionWindow: fresh revision sees ordered limit edit", limitOnlyRevision],
  ["25 DecisionWindow: preserve active spend once (OWNER CHOICE 3)", durationEditLedger],
  ["25 DecisionWindow: outside rate is separate and carries nothing (OWNER CHOICE 3)", outsideRate],
  ["R13 share: no unproved optional outside rows in the actual candidate", unprovedOptionalCoverage],
  ["22 FutureGuarantee: deadline prefix, full batch and offline proof", futureGuaranteeVariants],
  ["22 FutureGuarantee: service evidence before known transport excess", serviceBeforeFit],
  ["22 FutureGuarantee: prospective protected bytes before acceptance", prospectiveBound],
  ["22 FutureGuarantee: bounded next-connect service", offlineCapacity],
  ["23 WholeFit: signed before transport, evidence before both", wholeFitVariants],
  ["24 HeldOnly: unchanged accepted block and proved empty binding", heldOnlyVariants],
  ["24 HeldOnly: new outside support, exact byte cap and service evidence", outsideHeldOnly],
  ["13, 16, 17, 18(c): final private ready and one missing path census", finalMediated],
] as const;
