import assert from "node:assert/strict";
import type { DecisionCut } from "../src/channel-tag-gates.js";
import { decide, decisionModule, pin, reply } from "./_channel-tag-decision-fixture.js";
import { alice, effectFixture } from "./channel-tag-decision-effects.js";
import { emptyGuarantee, mixedInventory, pathAuthority } from "./channel-tag-decision-staging.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

// The log's cleanup record lands before the staged caller retires its controls; a retire that fails must leave the debt recoverable.
async function retireFailsOnce(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { controls, profile, rules, grants } = mixedInventory();
  const trace: Parameters<typeof pathAuthority>[0] = [];
  let failed = 0;
  const paths = pathAuthority(trace, { profiles: [profile], beforeRetire: async () => {
    if (!failed++) throw new Error("fixture retire failure");
  } });
  const gate6 = { ...paths, beforeRevalidate: async () => { f.loseOwner(); } };
  const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
    extraEvidence: { gate6 } });
  try {
    const original = await f.register(alice, "7");
    const basis = await pin(f), before = await f.read();
    assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
    const recover = decisionModule?.recoverStagedChannelTagWrite;
    assert(recover);
    const ticket = f.abandoned[0]!;
    await assert.rejects(() => recover(basis!, ticket), /fixture retire failure/);
    const kinds = async () => (await retained(f, before.position + 1)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
    assert.deepEqual(await kinds(), ["recovery", "terminal", "cleanup"], "read from the broker: the log's cleanup record landed before the failed retire");
    const owners = async () => {
      const cut = { snapshot: { head: (await f.read()).head } } as unknown as DecisionCut;
      return trace.flatMap(([step, intent]) => step === "acquire" ? [paths.inspect(cut, intent!).owner] : []);
    };
    assert.equal((await owners()).filter(owner => owner !== "absent").length, controls.length, "stand-in: no control was retired yet");
    assert.equal(await recover(basis!, ticket), "reconciled");
    assert.deepEqual(await owners(), controls.map(() => "absent"), "stand-in: the second recovery retires every control the log had already settled");
    assert.deepEqual(await kinds(), ["recovery", "terminal", "cleanup"], "the second recovery appends nothing");
  } finally { await f.close(); }
}

export const joinedCleanupCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["R5 a failed retire after the log's cleanup record stays recoverable by the staged caller", () => retireFailsOnce(broker, account)],
] as const;
