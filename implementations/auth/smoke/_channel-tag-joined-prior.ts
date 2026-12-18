import assert from "node:assert/strict";
import type { ChannelTagTerminal } from "../src/channel-tag-terminal.js";
import { decide, fixture, person, pin, policyModule, reply, revision } from "./_channel-tag-decision-fixture.js";
import { retained } from "./_channel-tag-saved-request.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

const previousRevision = "9007199254740992";

// The terminal is written by a second store binding of the same space through the shipped prepared-terminal append, before this decision
// reads its first cut, so the decision selects it as an earlier result (prior) and appends nothing itself.
async function priorTerminal(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  assert(policyModule);
  const original = await f.register(person, previousRevision);
  const basis = await pin(f);
  const before = await f.read();
  const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
  const snapshot = await other.read();
  assert(snapshot && snapshot.head.now !== null);
  const terminal: ChannelTagTerminal = { kind: "stop", reason: "S", phase: "projected", revision, ceiling: "cap-2",
    at: snapshot.head.now, predecessor: snapshot.revision };
  const row = snapshot.head.registrations[original.key]!;
  assert.equal(await other.append(snapshot, { ...snapshot.head, lastTime: snapshot.head.now,
    registrations: { ...snapshot.head.registrations, [original.key]: { ...row, terminal } } }), "landed");
  const stored = { position: before.position + 2, head: { ...before.head, lastTime: before.head.now, registrations: {
    [original.key]: { ...before.head.registrations[original.key], terminal: { ...terminal, predecessor: before.position + 1 } },
  } } };
  assert.deepEqual(await f.read(), stored, "read from the broker: the other holder's terminal is retained");
  return { f, original, basis, stored };
}

async function priorStands(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f, original, basis, stored } = await priorTerminal(broker, account);
  try {
    const result = await decide(f, original, basis);
    const held = stored.head.registrations[original.key]!.terminal;
    assert.deepEqual(result, { kind: "prior", terminal: held, application: reply(original.transportId, "S") },
      `observed: ${JSON.stringify(result)}`);
    assert.equal(f.terminalSends(), 0, "this operation sent no terminal");
    assert.deepEqual(f.relinquished, [], "no relinquishment: the release read proved the terminal");
    assert.deepEqual(await f.read(), stored, "read from the broker: the other holder's terminal is unchanged");
    assert.deepEqual(await retained(f, stored.position + 1), [], "read from the broker: no message follows the terminal");
  } finally { await f.close(); }
}

// STAND-IN: the witness becomes unreadable between the first cut and the release read.
async function priorNeedsReleaseRead(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f, original, basis, stored } = await priorTerminal(broker, account);
  try {
    f.beforeHandoff(() => { f.placementAuthority.witness.refuseReads = true; });
    const result = await decide(f, original, basis);
    f.placementAuthority.witness.refuseReads = false;
    assert.deepEqual(result, { kind: "unresolved", application: { kind: "silent" } },
      "without this operation's release read the earlier terminal and its reason are not returned as definite");
    assert.deepEqual(f.relinquished, [original.attempt], "one relinquishment for this attempt");
    assert.deepEqual(f.abandoned, [{ key: original.key, attempt: original.attempt, basis: stored.position }],
      "one ticket for this key, attempt and the revision of the first cut");
    assert.deepEqual(await f.read(), stored, "read from the broker: the other holder's terminal is unchanged");
    assert.deepEqual(await retained(f, stored.position + 1), [], "read from the broker: no message follows the terminal");
    assert.equal(f.terminalSends(), 0, "this operation sent no terminal");
    await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
    assert.deepEqual(f.relinquished, [original.attempt], "the second decide relinquishes nothing more");
  } finally { await f.close(); }
}

export const joinedPriorCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["R10 control: a prior result stands when this operation's release read proves the exact terminal", () => priorStands(broker, account)],
  ["R12 a prior result is not definite without this operation's release read", () => priorNeedsReleaseRead(broker, account)],
] as const;
