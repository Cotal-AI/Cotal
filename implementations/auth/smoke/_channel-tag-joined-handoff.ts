import assert from "node:assert/strict";
import { decide, fixture, person, pin, reply, revision, type Creator, type Fixture } from "./_channel-tag-decision-fixture.js";
import { assignment } from "./channel-tag-decision-effects.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";

const previousRevision = "9007199254740992";

async function setup(broker: HostedAuthFixture, account: HostedAuthAccount, unchanged = false) {
  const f = unchanged
    ? await fixture(broker, account, { capacity: 1, policy: { assignments: [assignment({ kind: "channel", id: "build" }, "team:eng", person)] } })
    : await fixture(broker, account);
  const original = await f.register(person, unchanged ? revision : previousRevision);
  const before = await f.read(), basis = await pin(f);
  const terminal = { kind: unchanged ? "unchanged" : "stop", ...(unchanged ? {} : { reason: "S" }), phase: "projected", revision, ceiling: "cap-2",
    at: before.head.now, predecessor: before.position + 1 };
  const stored = { position: before.position + 2, head: { ...before.head, registrations: {
    [original.key]: { ...before.head.registrations[original.key], terminal },
  } } };
  return { f, original, basis, before, stored };
}

// The ticket basis is the revision of the first cut the decision read, which is the registration's position.
async function releasedOnce(f: Fixture, original: Creator, basis: Awaited<ReturnType<typeof pin>>, before: { position: number }, position: number) {
  assert.deepEqual(f.relinquished, [original.attempt], "one relinquishment for this attempt");
  assert.deepEqual(f.abandoned, [{ key: original.key, attempt: original.attempt, basis: before.position }],
    "one ticket for this key, attempt and basis");
  await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
  assert.deepEqual(f.relinquished, [original.attempt], "the second decide relinquishes nothing more");
  assert.deepEqual(await retained(f, position + 1), [], "read from the broker: no message follows the Stop, so nothing was appended twice");
}

// STAND-IN: the witness becomes unreadable between the acknowledged terminal and the release read; the terminal itself is in the broker.
async function witnessLostAtRelease(broker: HostedAuthFixture, account: HostedAuthAccount, unchanged = false) {
  const { f, original, basis, before, stored } = await setup(broker, account, unchanged);
  try {
    f.beforeHandoff(() => { f.placementAuthority.witness.refuseReads = true; });
    const result = await decide(f, original, basis);
    f.placementAuthority.witness.refuseReads = false;
    assert.deepEqual(await f.read(), stored, "read from the broker: the acknowledged terminal is retained");
    assert.deepEqual(result, { kind: "unresolved", application: { kind: "silent" } },
      "without the independent continuity proof at release no definite private result is returned");
    await releasedOnce(f, original, basis, before, stored.position);
  } finally { await f.close(); }
}

// STAND-IN: the epoch moves after the release read, inside the target projection that precedes the reply.
async function epochLostInReply(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f, original, basis, before, stored } = await setup(broker, account);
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
    assert.deepEqual(result, { kind: "unresolved", application: { kind: "silent" } },
      "a lost epoch discards the built reply and substitutes none");
    await releasedOnce(f, original, basis, before, stored.position);
  } finally { await f.close(); }
}

// STAND-IN: the fixture withdraws its history proof when the terminal acknowledgement is lost (the terminal itself lands). The witness stays
// readable and the route stays safe, so the release read finds the requester's standing continuous but cannot verify a terminal.
async function safeHandoffWithoutTerminal(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f, original, basis, before, stored } = await setup(broker, account);
  try {
    f.loseTerminalAck(false);
    const result = await decide(f, original, basis);
    assert.deepEqual(result, { kind: "unresolved", application: reply(original.transportId, "U") },
      "a safe, continuous handoff that verified no terminal answers unavailable and returns no terminal");
    assert.equal(f.terminalSends(), 1, "the terminal was sent once");
    assert.deepEqual(await f.read(), stored, "read from the broker: the acknowledged terminal is retained");
    const kinds = (await retained(f, before.position + 1)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
    assert.deepEqual(kinds, ["prepare", "terminal"], "read from the broker: the marker and the terminal only");
    await releasedOnce(f, original, basis, before, stored.position);
  } finally { await f.close(); }
}

export const joinedHandoffCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["R1 a non-Save Stop whose witness is unreadable at release is unresolved, not a definite private result", () => witnessLostAtRelease(broker, account)],
  ["R2 an epoch lost after the release read releases no terminal-bearing reply", () => epochLostInReply(broker, account)],
  ["R8 a non-Save Unchanged whose witness is unreadable at release is unresolved, not a definite private result",
    () => witnessLostAtRelease(broker, account, true)],
  ["R9 a safe continuous handoff that verified no terminal answers unavailable with one ticket", () => safeHandoffWithoutTerminal(broker, account)],
] as const;
