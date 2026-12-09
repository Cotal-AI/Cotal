import assert from "node:assert/strict";
import type { DecisionCut } from "../src/channel-tag-gates.js";
import { decide, decisionModule, pin, reply } from "./_channel-tag-decision-fixture.js";
import { alice, effectFixture } from "./channel-tag-decision-effects.js";
import { emptyGuarantee, mixedInventory, pathAuthority } from "./channel-tag-decision-staging.js";
import { eventHeader } from "./_channel-tag-saved-request.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

// The registration expires while its controls are installed and the close append's acknowledgement is lost:
// the staged caller hands the attempt to recovery, which must still retire the controls it owns.
async function expiredWithHolds(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { controls, profile, rules, grants } = mixedInventory();
  const trace: Parameters<typeof pathAuthority>[0] = [];
  const paths = pathAuthority(trace, { profiles: [profile] });
  const gate6 = { ...paths, beforeRevalidate: async () => {
    await f.editHere(head => ({ ...head, now: 1100, lastTime: 1100 }));
  } };
  const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
    extraEvidence: { gate6 } });
  try {
    const original = await f.register(alice, "7");
    const basis = await pin(f), before = await f.read();
    const operation = { space: before.head.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: before.head.fence };
    const nc = f.writer.nc, request = nc.request;
    let lost = 0;
    nc.request = async function(subject, data, options) {
      const ack = await request.call(this, subject, data, options);
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("control:")) {
        lost++;
        throw new Error("fixture withheld the actual close acknowledgement");
      }
      return ack;
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") }); }
    finally { nc.request = request; }
    assert.equal(lost, 1, "the close reached the broker and its acknowledgement was lost");
    assert.deepEqual(f.relinquished, [original.attempt]);
    const owners = async () => {
      const cut = { snapshot: { head: (await f.read()).head } } as unknown as DecisionCut;
      return trace.flatMap(([step, intent]) => step === "acquire" ? [paths.inspect(cut, intent!).owner] : []);
    };
    assert.equal((await owners()).length, controls.length);
    assert.deepEqual(await owners(), controls.map(() => operation), "stand-in: the installed controls belong to this operation");
    const recover = decisionModule?.recoverStagedChannelTagWrite;
    assert(recover);
    const outcome = await recover(basis!, f.abandoned[0]!);
    assert.equal(outcome, "reconciled", `recovery of the expired attempt answered ${outcome}`);
    assert.deepEqual(await owners(), controls.map(() => "absent"), "stand-in: no control of the expired attempt stays installed");
  } finally { await f.close(); }
}

export const joinedExpiredCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["R3 an expired registration that owns installed controls reaches their retirement through recovery", () => expiredWithHolds(broker, account)],
] as const;
