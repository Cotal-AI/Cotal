import assert from "node:assert/strict";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { decide, fixture, policyModule, person, pin, reply, revision } from "./_channel-tag-decision-fixture.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

const previousRevision = "9007199254740992";

// A valid other append becomes the immediate successor of the acknowledged marker, so the native terminal CAS loses.
async function terminalLosesToControl(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    assert(policyModule);
    const original = await f.register(person, previousRevision);
    const before = await f.read(), basis = await pin(f);
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    let marker: Awaited<ReturnType<typeof other.read>>;
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "terminal") marker = await other.read(); };
    const nc = f.writer.nc, request = nc.request;
    let terminalSends = 0;
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("terminal:")) {
        terminalSends++;
        assert(marker);
        assert.equal(await other.append(marker, { ...marker.head, fence: marker.head.fence + 1 }), "landed");
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") }); }
    finally { nc.request = request; f.placementAuthority.beforeAccept = undefined; }
    assert.equal(terminalSends, 1);
    const after = { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1 } };
    assert.deepEqual(await f.read(), after, "read from the broker: the marker and the other append only; the terminal did not land");
    assert.equal(after.head.registrations[original.key]?.terminal, undefined);
    f.restoreHistory();
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
    const kinds = (await retained(f, before.position + 1)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
    assert.deepEqual(kinds, ["prepare", "control", "recovery", "terminal"]);
    const terminal = { kind: "stop", phase: "before-target", reason: "A", at: before.head.now, predecessor: before.position + 3, revision };
    assert.deepEqual(await f.read(), { position: before.position + 4, head: { ...after.head, fence: after.head.fence + 1,
      registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } } } });
  } finally { await f.close(); }
}

// The terminal dispatch is cut before the broker sees it: the attempt is a possible suffix until the independent drain proof.
async function terminalNeverSeen(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register(person, previousRevision);
    const before = await f.read(), basis = await pin(f);
    const nc = f.writer.nc, request = nc.request;
    let attempts = 0;
    nc.request = function(subject, data, options) {
      if (subject !== f.subject || !options?.headers?.get(eventHeader)?.startsWith("terminal:")) return request.call(this, subject, data, options);
      attempts++;
      throw new Error("transport could not prove dispatch");
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; }
    assert.equal(attempts, 1);
    const prepared = { ...before, position: before.position + 1 };
    assert.deepEqual(await f.read(), prepared, "read from the broker: the marker only");
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed", "no abort without the independent proof that the terminal cannot land");
    assert.deepEqual(await f.read(), prepared);
    // STAND-IN: the drain certificate attests that the unseen terminal cannot arrive.
    f.placementAuthority.witness.certifyDrained(prepared.position + 1, f.placementAuthority.read()!.epoch);
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
    const kinds = (await retained(f, prepared.position)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
    assert.deepEqual(kinds, ["prepare", "recovery", "terminal"]);
  } finally { await f.close(); }
}

export const joinedScopedCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["R6 a terminal that loses the native CAS to another valid append is unresolved, writes nothing, and recovery aborts it once", () => terminalLosesToControl(broker, account)],
  ["R7 a possible terminal send with no successor is owed until the drain proof, then aborted once", () => terminalNeverSeen(broker, account)],
] as const;
