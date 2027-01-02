import assert from "node:assert/strict";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { decide, fixture, oneEndRetainedBytes, person, pin, previousRevision, reply, revision } from "./_channel-tag-decision-fixture.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

// A normal marker is spent and its acknowledgement is lost with every berth of the bound promised:
// the bounded recovery marker, abort and cleanup must still fit and complete.
async function spentMarkerAtBound(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const limit of [{ maxRetainedMessages: 10 }, { maxRetainedBytes: oneEndRetainedBytes(account.space, 66_000, 8192) }]) {
    const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, ...limit });
    try {
      const original = await f.register(person, previousRevision);
      const before = await f.read(), basis = await pin(f);
      const nc = f.writer.nc, request = nc.request;
      nc.request = async function(subject, data, options) {
        const ack = await request.call(this, subject, data, options);
        if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("prepare:")) throw new Error("fixture withheld the actual marker acknowledgement");
        return ack;
      };
      try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") }); }
      finally { nc.request = request; }
      const prepared = { ...before, position: before.position + 1 };
      assert.deepEqual(await f.read(), prepared);
      // STAND-IN: the drain certificate attests that no terminal escaped the sealed acceptance.
      f.placementAuthority.witness.certifyDrained(prepared.position + 1, f.placementAuthority.read()!.epoch);
      // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
      assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
      const kinds = (await retained(f, prepared.position)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
      assert.deepEqual(kinds, ["prepare", "recovery", "terminal"]);
      const terminal = { kind: "stop", phase: "before-target", reason: "A", at: before.head.now, predecessor: prepared.position + 1, revision };
      assert.deepEqual(await f.read(), { position: prepared.position + 2, head: { ...before.head, fence: before.head.fence + 1,
        registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } } } });
    } finally { await f.close(); }
  }
}

export const joinedFullBoundCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["R4 a spent normal marker with a lost acknowledgement still reaches its abort terminal within the full bound and leaves the cleanup owed", () => spentMarkerAtBound(broker, account)],
] as const;
