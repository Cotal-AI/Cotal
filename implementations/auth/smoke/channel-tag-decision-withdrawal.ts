import type { TagProfile } from "../src/channel-tag-profiles.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { alice, bob, worker, child, fact, rule, grant, exercise, assignment } from "./channel-tag-decision-effects.js";

// STAND-IN: the finite inventory attests which other sources are removable, and
// which concrete authority facts must survive in both worlds for each removal.
async function support(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker);
  const stable = [owner, reader];
  const grants = [grant("owner", owner), grant("other", reader)];
  await exercise(broker, account, { rules: [rule("01")], grants, removable: ["other"], nowBefore: stable, nowAfter: stable,
    classification: { kind: "support-addition", gains: [], losses: [], addedSupport: [reader], lostSupport: [], mixedHold: false } });
  await exercise(broker, account, { rules: [rule("01")], grants: [grant("owner", owner), grant("other", reader, [owner])],
    removable: ["owner"], nowBefore: stable, nowAfter: stable,
    classification: { kind: "neutral", gains: [], losses: [], addedSupport: [], lostSupport: [], mixedHold: false } });
  await exercise(broker, account, { rules: [rule("01")], grants, removals: [{ source: "other", member: bob.id, requires: [reader] }],
    nowBefore: stable, nowAfter: stable,
    classification: { kind: "support-addition", gains: [], losses: [], addedSupport: [reader], lostSupport: [], mixedHold: false } });
  const newRead = fact(child);
  await exercise(broker, account, { rules: [rule("01", { who: child })], childOwner: alice.id, grants,
    removals: [{ source: "other", member: bob.id, requires: [newRead] }], nowBefore: stable, nowAfter: [...stable, newRead],
    classification: { kind: "gain", gains: [newRead], losses: [], addedSupport: [], lostSupport: [], mixedHold: false } });
}

async function withdrawal(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker), newRead = fact(child);
  const seeds = [grant("owner", owner), grant("other", reader)];
  const exception = rule("01", { tags: [], except: ["team:eng"] });
  await exercise(broker, account, { rules: [exception], grants: seeds, removable: ["other"], nowBefore: [owner, reader], nowAfter: [owner, reader],
    classification: { kind: "withdrawal-only", gains: [], losses: [], addedSupport: [], lostSupport: [reader], mixedHold: false } });
  await exercise(broker, account, { rules: [exception, rule("02", { who: child })], childOwner: alice.id, grants: seeds, removable: ["other"],
    nowBefore: [owner, reader], nowAfter: [owner, reader, newRead],
    classification: { kind: "gain", gains: [newRead], losses: [], addedSupport: [], lostSupport: [reader], mixedHold: false } });
  await exercise(broker, account, { rules: [exception, rule("02", { who: child })], childOwner: alice.id, grants: [seeds[0]!],
    nowBefore: [owner, reader], nowAfter: [owner, newRead],
    classification: { kind: "mixed", gains: [newRead], losses: [reader], addedSupport: [], lostSupport: [], mixedHold: true } });
}

// STAND-IN: complete profile and placement census, including accepted rows and
// ceilings for the individual binding, independently of current sockets.
async function profiles(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker);
  const common = { rules: [rule("01")], grants: [grant("owner", owner)], nowBefore: [owner], nowAfter: [owner, reader] };
  const offline: TagProfile = { id: "offline", principal: worker, state: "offline", lineage: "old-1", placements: ["native"], ceiling: [reader],
    accepted: [], controlled: true, acceptedBlock: null, paths: [{ placement: "native", kind: "native", generation: "g1",
      controlled: true, downstream: true, rows: [{ fact: reader, subject: "fixture.read.build" }] }] };
  const obtainable: TagProfile = { ...offline, id: "future", state: "obtainable", lineage: null, accepted: [] };
  const fixed: TagProfile = { ...offline, id: "fixed", lineage: "old-2", ceiling: [], paths: [{ ...offline.paths![0]!, rows: [] }] };
  const other: TagProfile = { ...fixed, id: "current", state: "current", lineage: "old-3" };
  const inventory = [offline, obtainable, fixed, other];
  await exercise(broker, account, { ...common, profiles: inventory, profileEffects: [
    { ...offline, before: [], after: [reader], gained: [reader], lost: [], held: [], affected: true, outsideBefore: [], outsideAfter: [], compiledGains: [reader], compiledLosses: [], deferredNative: [] },
    { ...obtainable, before: [], after: [reader], gained: [reader], lost: [], held: [], affected: true, outsideBefore: [], outsideAfter: [], compiledGains: [reader], compiledLosses: [], deferredNative: [] },
    { ...fixed, before: [], after: [], gained: [], lost: [], held: [], affected: false, outsideBefore: [], outsideAfter: [], compiledGains: [], compiledLosses: [], deferredNative: [] },
    { ...other, before: [], after: [], gained: [], lost: [], held: [], affected: false, outsideBefore: [], outsideAfter: [], compiledGains: [], compiledLosses: [], deferredNative: [] },
  ] });
  for (const invalid of [null, [{ ...offline, placements: null } as unknown as TagProfile], [{ ...offline, lineage: null }], [{ ...offline, accepted: null }]]) {
    await exercise(broker, account, { ...common, profiles: invalid, stop: "K" });
  }
}

// STAND-IN: direct sources attest their recorded owner; rule and assignment owners
// are already part of the broker snapshot. Attribution uses only accepted held rows.
async function attribution(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), outsideOwner = fact(bob), reader = fact(worker);
  const profile: TagProfile = { id: "held", principal: worker, state: "current", lineage: "held-1", placements: ["native"],
    ceiling: [reader], accepted: [reader], controlled: true, paths: [{ placement: "native", kind: "native", generation: "g1", controlled: true,
      downstream: true, rows: [{ fact: reader, subject: "fixture.read.build" }] }],
    acceptedBlock: { lineage: "held-1", profile: "held", bytes: JSON.stringify({ sub: { allow: ["fixture.read.build"] }, pub: { allow: ["fixture.fixed"] } }) } };
  await exercise(broker, account, { workerOwner: bob.id, rules: [rule("01", { tags: [], except: ["team:eng"] })],
    grants: [grant("owner", owner), grant("outside-owner", outsideOwner), grant("outside", reader)],
    removable: ["outside"], sourceOwners: { "outside": bob.id },
    nowBefore: [owner, outsideOwner, reader], nowAfter: [owner, outsideOwner, reader], profiles: [profile],
    classification: { kind: "withdrawal-only", gains: [], losses: [], addedSupport: [], lostSupport: [reader], mixedHold: false },
    profileEffects: [{ ...profile, before: [reader], after: [reader], gained: [], lost: [], held: [reader], affected: true,
      outsideBefore: [], outsideAfter: [reader], compiledGains: [], compiledLosses: [], deferredNative: [] }] });
}

// STAND-IN: complete restriction inventory over retained source coordinates and
// concrete authority facts for each alternative current actor, at the decision cut.
async function sourceRestrictions(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker), stable = [owner, reader];
  const common = { grants: [grant("owner", owner)], nowBefore: stable, nowAfter: stable,
    classification: { kind: "support-addition", gains: [], losses: [], addedSupport: [reader], lostSupport: [], mixedHold: false } };
  await exercise(broker, account, { ...common, rules: [rule("01"), rule("02", { tags: [] })],
    removals: [{ source: "02", kind: "rule", member: alice.id, requires: [owner] }] });
  await exercise(broker, account, { ...common, rules: [rule("01"), rule("02", { tags: ["team:ops"] })],
    assignments: [assignment({ kind: "channel", id: "build" }, "team:ops", alice)],
    removals: [{ source: JSON.stringify(["channel", "build", "team:ops", alice.id]), kind: "assignment", member: alice.id, requires: [owner] }] });
  await exercise(broker, account, { ...common, rules: [rule("01"), rule("02", { tags: [] })],
    removals: [{ source: "02", kind: "rule", member: bob.id, requires: [fact(bob)] },
      { source: "02", kind: "rule", member: alice.id, requires: [owner] }] });
  await exercise(broker, account, { ...common, rules: [rule("01")], stop: "K",
    removals: [{ source: JSON.stringify(["channel", "build", "team:eng", alice.id]), kind: "assignment", member: alice.id, requires: [owner] }] });
}

// STAND-IN: exact accepted native block, finite placement paths and generation evidence.
async function nativePaths(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker);
  const common = { rules: [rule("01", { tags: [], except: ["team:eng"] })], grants: [grant("owner", owner)],
    nowBefore: [owner, reader], nowAfter: [owner] };
  const profile = { id: "native", principal: worker, state: "current", lineage: "native-1", placements: ["native"],
    ceiling: [reader], accepted: [reader], controlled: true, paths: [{ placement: "native", kind: "native", generation: "g1", controlled: true,
      downstream: null, rows: [{ fact: reader, subject: "fixture.read.build" }] }],
    acceptedBlock: { lineage: "native-1", profile: "native", bytes: JSON.stringify({ sub: { allow: ["fixture.read.build"] }, pub: { allow: ["fixture.fixed"] } }) } } as const;
  const classification = { kind: "withdrawal-only", gains: [], losses: [reader], addedSupport: [], lostSupport: [], mixedHold: false };
  await exercise(broker, account, { ...common, classification, profiles: [profile], profileEffects: [{ ...profile,
    before: [reader], after: [], gained: [], lost: [reader], held: [], affected: true, outsideBefore: [], outsideAfter: [],
    compiledGains: [], compiledLosses: [reader], deferredNative: ["native"] }] });
  const unknownBlock = { ...profile, acceptedBlock: undefined };
  await exercise(broker, account, { ...common, classification, profiles: [unknownBlock], guarantee: (cut) => ({
    position: cut.snapshot.revision, native: [], window: null, service: null,
  }), assurance: { kind: "assured", native: [], window: null, outsideWindow: null }, profileEffects: [{ ...unknownBlock,
    before: [reader], after: [], gained: [], lost: [reader], held: [], affected: true, outsideBefore: [], outsideAfter: [],
    compiledGains: [], compiledLosses: [reader], deferredNative: ["native"] }] });
  await exercise(broker, account, { ...common, profiles: [{ ...profile, paths: [{ ...profile.paths[0], controlled: null }] }], stop: "K" });
  await exercise(broker, account, { ...common, profiles: [{ ...profile, paths: [] }], stop: "K" });
  await exercise(broker, account, { ...common, profiles: [{ ...profile, paths: undefined, acceptedBlock: undefined }], stop: "K" });
  await exercise(broker, account, { ...common, profiles: [{ ...profile, acceptedBlock: { ...profile.acceptedBlock, lineage: "wrong" } }], stop: "K" });
  await exercise(broker, account, { ...common, profiles: [{ ...profile, paths: [{ ...profile.paths[0], kind: "mediated", controlled: null }] }], stop: "K" });
}

async function unsupportedNarrowing(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker);
  await exercise(broker, account, { rules: [rule("01")], grants: [grant("owner", owner), grant("outside", reader)],
    removals: [{ source: "outside", member: bob.id, requires: [], restriction: "narrowing-unproved" }], stop: "K" });
}

async function unsupportedPath(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker);
  const path = { placement: "native", kind: "native", generation: "g1", controlled: true, downstream: true,
    rows: [{ fact: reader, subject: "fixture.read.build" }] } as const;
  const profile = { id: "native", principal: worker, state: "current", lineage: "native-1", placements: ["native"], ceiling: [reader],
    accepted: [reader], controlled: true, paths: [path], acceptedBlock: { lineage: "native-1", profile: "native",
      bytes: JSON.stringify({ sub: { allow: ["fixture.read.>"] }, pub: { allow: ["fixture.fixed"] } }) } } as const;
  await exercise(broker, account, { rules: [rule("01")], grants: [grant("owner", owner)], profiles: [profile], stop: "K" });
}

async function unsupportedMixedBytes(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker), gain = fact(child);
  const path = { placement: "native", kind: "native", generation: "g1", controlled: true, downstream: true } as const;
  const lossProfile = { id: "native", principal: worker, state: "current", lineage: "native-1", placements: ["native"], ceiling: [reader],
    accepted: [reader], controlled: true, paths: [{ ...path, rows: [{ fact: reader, subject: "fixture.read.build" }] }],
    acceptedBlock: { lineage: "native-1", profile: "native", bytes: '{"sub":{"allow":["fixture.read.build"]},"sub":{"allow":["fixture.read.build"]}}' } } as const;
  const gainProfile = { id: "new", principal: child, state: "obtainable", lineage: null, placements: ["native"], ceiling: [gain],
    accepted: [], controlled: true, paths: [{ ...path, rows: [{ fact: gain, subject: "fixture.new.build" }] }], acceptedBlock: null } as const;
  await exercise(broker, account, { rules: [rule("01", { tags: [], except: ["team:eng"] }), rule("02", { who: child })],
    childOwner: alice.id, grants: [grant("owner", owner)], profiles: [lossProfile, gainProfile], stop: "K" });
}

async function incompleteWorld(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker);
  const common = { rules: [rule("01")], grants: [grant("owner", owner)], nowBefore: [owner], nowAfter: [owner, reader] };
  await exercise(broker, account, common);
  for (const missingWorld of ["policy", "paths", "withdrawals", "nativeScope"] as const) {
    await exercise(broker, account, { ...common, missingWorld, stop: "K" });
  }
}

export const g4Cells = [
  ["G5 B: finite shape without completeness proof", incompleteWorld],
  ["G5 A: omitted narrowing equivalence", unsupportedNarrowing],
  ["G5 A: unproved pattern path partition", unsupportedPath],
  ["G5 A: mixed ambiguous exact accepted rows", unsupportedMixedBytes],
  ["20–21 Native block and controlled versus downstream paths", nativePaths],
  ["19 Support: rule and assignment restrictions and alternative actors", sourceRestrictions],
  ["19 Support: common lawful transitions and shared prerequisites", support],
  ["19 Support: outside attribution on unchanged accepted rows", attribution],
  ["20 Profiles: individual offline, obtainable and accepted ceilings", profiles],
  ["21 Withdrawal: support loss, entitlement loss and mixed holds", withdrawal],
] as const;
