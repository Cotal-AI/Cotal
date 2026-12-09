import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { decide, fixture, person, pin, reply, revision } from "./_channel-tag-decision-fixture.js";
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

// STAND-IN: the epoch moves after the release read, inside the target projection that precedes the reply.
async function epochLostInReply(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f, original, basis, stored } = await setup(broker, account);
  try {
    const { project } = f.authority;
    let moved = false;
    f.authority.project = (...args) => {
      if (!moved) { moved = true; f.placementAuthority.advanceEpoch(); }
      return project(...args);
    };
    let result;
    try { result = await decide(f, original, basis); } finally { f.authority.project = project; }
    assert(moved, "the epoch moved after the release read");
    assert.deepEqual(await f.read(), stored, "read from the broker: the Stop is retained");
    assert.equal(result.kind, "unresolved");
    const allowed = [{ kind: "silent" }, reply(original.transportId, "U")];
    assert(allowed.some(application => isDeepStrictEqual(result.application, application)),
      `an unresolved decision releases no terminal-bearing reply: ${JSON.stringify(result.application)}`);
  } finally { await f.close(); }
}

export const joinedHandoffCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["R1 a non-Save Stop whose witness is unreadable at release is unresolved, not a definite private result", () => witnessLostAtRelease(broker, account)],
  ["R2 an epoch lost after the release read releases no terminal-bearing reply", () => epochLostInReply(broker, account)],
] as const;
