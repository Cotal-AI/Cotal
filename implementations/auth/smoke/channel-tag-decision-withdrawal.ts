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

export const g4Cells = [
  ["19 Support: common lawful transitions and shared prerequisites", support],
  ["21 Withdrawal: support loss, entitlement loss and mixed holds", withdrawal],
] as const;
