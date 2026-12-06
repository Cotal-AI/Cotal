import assert from "node:assert/strict";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { decide, pin, reply, silent } from "./_channel-tag-decision-fixture.js";
import { alice, effectFixture, rule } from "./channel-tag-decision-effects.js";

async function neutral(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const denied of [false, true]) {
    const trace: string[] = [];
    // STAND-IN: stable, ordered prerequisite generations. No path is affected in R23.
    const effects = {
      generations: () => { trace.push("generations"); return { authority: "a1", sources: "s1", effect: "e1" }; },
    };
    const extraEvidence = { gate6: effects, effectiveTags: () => !denied };
    const guarantee = (cut: Parameters<NonNullable<Parameters<typeof effectFixture>[2]["guarantee"]>>[0]) => ({
      position: cut.snapshot.revision, native: [], service: null, window: null,
    });
    const { f, withVisibility } = await effectFixture(broker, account, {
      rules: [rule("01", { tags: ["team:eng", "missing"] })], guarantee, extraEvidence,
    });
    try {
      const original = await f.register(alice, "7");
      const basis = await pin(f), before = await f.read();
      const seen = await decide(f, original, basis).catch((error: unknown) => error);
      if (denied) {
        const terminal = { kind: "stop", reason: "P", phase: "projected", ceiling: "cap-2", revision: "7",
          at: before.head.now, predecessor: before.position };
        assert.deepEqual(seen, { kind: "stopped", reason: "P", terminal, application: reply(original.transportId, "P") });
        assert.deepEqual(await f.read(), { position: before.position + 1, head: { ...before.head, registrations: {
          [original.key]: { ...before.head.registrations[original.key], terminal },
        } } });
        assert.deepEqual(trace, [], "an earlier gate runs before G6");
      } else {
        assert(seen instanceof Error);
        assert.equal(seen.message, "ChannelTagSaveUnavailable: installed and revalidated registration requires Save");
        assert.deepEqual(seen.cause, { kind: "may-save", key: original.key, attempt: original.attempt, fence: before.head.fence,
          at: before.head.now, predecessor: before.position, revision: "7", ceiling: "cap-2",
          analysis: { overlay: { before: null, after: { v: 1, object: { kind: "channel", id: "build" }, tag: "team:eng",
            writerOwner: alice.id, addedBy: alice, addedAt: null } }, profiles: [], before: withVisibility([]), after: withVisibility([]),
          classification: { kind: "neutral", gains: [], losses: [], addedSupport: [], lostSupport: [], mixedHold: false } },
          assurance: { kind: "assured", native: [], window: null, outsideWindow: null, principalUnits: 0, outsideUnits: 0 },
          controls: [], application: silent });
        assert.deepEqual(await f.read(), before);
        assert.deepEqual(trace, ["generations", "generations"]);
        assert.equal(f.releases(), 0);
        assert.deepEqual(await f.call(alice, "observe", "pending", undefined, "7"), reply("pending", "U"));
        assert.deepEqual(await f.read(), before);
      }
      const after = await f.read();
      assert.deepEqual(after.head.policy, before.head.policy, "no policy, tag or revision change");
      assert.equal((await f.manager.streams.info(f.stream)).state.messages, before.position + Number(denied), "no audit or charge");
      assert.deepEqual((await f.manager.streams.list().next()).map((entry) => entry.config.name), [f.stream]);
    } finally { await f.close(); }
  }
}

export const stagingCells = [
  ["G6 neutral reaches the private Save seam", neutral],
] as const;
