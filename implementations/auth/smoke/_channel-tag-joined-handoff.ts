import assert from "node:assert/strict";
import { decide, fixture, person, pin, revision } from "./_channel-tag-decision-fixture.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

const previousRevision = "9007199254740992";

async function setup(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  const original = await f.register(person, previousRevision);
  const before = await f.read(), basis = await pin(f);
  const terminal = { kind: "stop", phase: "projected", reason: "S", revision, ceiling: "cap-2", at: before.head.now, predecessor: before.position + 1 };
  const stored = { position: before.position + 2, head: { ...before.head, registrations: {
    [original.key]: { ...before.head.registrations[original.key], terminal },
  } } };
  return { f, original, basis, stored };
}

// STAND-IN: the witness becomes unreadable between the acknowledged Stop and the release read; the Stop itself is in the broker.
async function witnessLostAtRelease(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f, original, basis, stored } = await setup(broker, account);
  try {
    f.beforeHandoff(() => { f.placementAuthority.witness.refuseReads = true; });
    const result = await decide(f, original, basis);
    f.placementAuthority.witness.refuseReads = false;
    assert.deepEqual(await f.read(), stored, "read from the broker: the acknowledged Stop is retained");
    assert.deepEqual(result, { kind: "unresolved", application: { kind: "silent" } },
      "without the independent continuity proof at release no definite private result is returned");
  } finally { await f.close(); }
}

export const joinedHandoffCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["R1 a non-Save Stop whose witness is unreadable at release is unresolved, not a definite private result", () => witnessLostAtRelease(broker, account)],
] as const;
