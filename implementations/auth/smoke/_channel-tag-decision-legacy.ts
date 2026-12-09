import assert from "node:assert/strict";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { decide, fixture, pin, reply, silent, type Creator, type Fixture } from "./_channel-tag-decision-fixture.js";

type Legacy = { stop: "P"; phase: "before-target" } | { stop: "K"; phase: "continuity" };

// Each cell seeds a legacy row with no outstanding work: this call acquires no controls and the decision record is read under proved history.
// So no ticket, no relinquishment, and no write: the row and the position read from the store afterwards are the ones read before the call.
async function legacyCase(broker: HostedAuthFixture, account: HostedAuthAccount, legacy: Legacy,
  expected: (original: Creator) => unknown, beforeRelease?: (f: Fixture) => void,
) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register();
    const staged = await pin(f);
    // STAND-IN: the legacy row (a stop with a decision record and no terminal) is seeded by a fixture head edit.
    await f.editFixtureHead((head, position) => {
      const row = head.registrations[original.key];
      assert(row && head.now !== null);
      return { ...head, registrations: { ...head.registrations, [original.key]: {
        ...row, stop: legacy.stop, decision: { phase: legacy.phase, at: head.now, predecessor: position },
      } } };
    });
    const before = await f.read();
    assert.equal(before.head.registrations[original.key]?.stop, legacy.stop);
    assert.equal(before.head.registrations[original.key]?.terminal, undefined);
    if (beforeRelease) beforeRelease(f);
    assert.deepEqual(await decide(f, original, staged), expected(original));
    assert.deepEqual(f.relinquished, []);
    assert.deepEqual(f.abandoned, []);
    assert.deepEqual(await f.read(), before, "the stored row and the position are unchanged");
  } finally { await f.close(); }
}

export const legacyCells = [
  ["L1 control: a legacy prior stands when the release read itself observes the same refusal",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => legacyCase(broker, account, { stop: "P", phase: "before-target" },
      (original) => ({ kind: "prior", reason: "P", application: reply(original.transportId, "P") }))],
  ["L2 a legacy prior is not definite when the release read observes nothing",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => legacyCase(broker, account, { stop: "P", phase: "before-target" },
      () => ({ kind: "unresolved", application: silent }),
      // STAND-IN: the witness refuses reads at the release handoff.
      (f) => f.beforeHandoff(() => { f.placementAuthority.witness.refuseReads = true; }))],
  ["L3 a legacy K result has no release read and is withheld",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => legacyCase(broker, account, { stop: "K", phase: "continuity" },
      () => ({ kind: "unresolved", application: silent }))],
] as const;
