import type { TagProfile } from "../src/channel-tag-profiles.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { alice, bob, worker, child, fact, rule, grant, exercise } from "./channel-tag-decision-effects.js";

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
    accepted: [], controlled: true };
  const obtainable: TagProfile = { ...offline, id: "future", state: "obtainable", lineage: null, accepted: [] };
  const fixed: TagProfile = { ...offline, id: "fixed", lineage: "old-2", ceiling: [] };
  const other: TagProfile = { ...offline, id: "current", state: "current", lineage: "old-3", ceiling: [] };
  const inventory = [offline, obtainable, fixed, other];
  await exercise(broker, account, { ...common, profiles: inventory, profileEffects: [
    { ...offline, before: [], after: [reader], gained: [reader], lost: [], held: [], affected: true },
    { ...obtainable, before: [], after: [reader], gained: [reader], lost: [], held: [], affected: true },
    { ...fixed, before: [], after: [], gained: [], lost: [], held: [], affected: false },
    { ...other, before: [], after: [], gained: [], lost: [], held: [], affected: false },
  ] });
  for (const invalid of [null, [{ ...offline, placements: null } as unknown as TagProfile], [{ ...offline, lineage: null }], [{ ...offline, accepted: null }]]) {
    await exercise(broker, account, { ...common, profiles: invalid, stop: "K" });
  }
}

export const g4Cells = [
  ["19 Support: common lawful transitions and shared prerequisites", support],
  ["20 Profiles: individual offline, obtainable and accepted ceilings", profiles],
  ["21 Withdrawal: support loss, entitlement loss and mixed holds", withdrawal],
] as const;
