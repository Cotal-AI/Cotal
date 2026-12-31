import assert from "node:assert/strict";
import type { DecisionCut } from "../src/channel-tag-gates.js";
import type { ChannelTagAppendResult } from "../src/channel-tag-store.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { decide, pin, policyModule, type FixtureHead } from "./_channel-tag-decision-fixture.js";
import { alice, effectFixture } from "./channel-tag-decision-effects.js";
import { emptyGuarantee, mixedInventory, pathAuthority } from "./channel-tag-decision-staging.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";
import { assertReadRefused, observeUnsettled, refusedOutsideRecord } from "./_channel-tag-decision-legacy.js";

type Mode = "same-content" | "lost-ack" | "external" | "late-rival";

// The mode `external` places an outside typed terminal through the fixture just before this operation's own append, and the log reader
// must refuse it. Read from the broker and the store: the record is the stream's last message with an outside header, every read of the
// store rejects, and no message follows it. Counted on the stand-in: no cleanup, and the controls stay installed. What this operation's own
// append and its answer are is observed and printed, and only a settling result is excluded. The mode `same-content` is the legitimate
// second store binding: its own prepared terminal lands first, the loser retires nothing and keeps its controls installed, and what
// the loser answers is printed, not asserted.
// Every mode runs the staged decision that stops with K because one installed hold cannot be read back, as the
// partial-install cell does. Its cleanup retires the two readable controls, so one retire entry is one cleanup action.
async function race(broker: HostedAuthFixture, account: HostedAuthAccount, mode: Mode) {
  const { controls, profile, rules, grants } = mixedInventory();
  const trace: Parameters<typeof pathAuthority>[0] = [];
  const paths = pathAuthority(trace, { profiles: [profile], hidden: "mediated" });
  const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id,
    guarantee: emptyGuarantee, extraEvidence: { gate6: paths } });
  try {
    assert(policyModule);
    const original = await f.register(alice, "7");
    const basis = await pin(f), before = await f.read();
    const rival = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const stale = await rival.read();
    const results: { own?: ChannelTagAppendResult; rival?: ChannelTagAppendResult } = {};
    const { store } = f.authority, append = store.append;
    const stop = (head: FixtureHead, predecessor: number) => ({ kind: "stop", phase: "projected", reason: "K", ceiling: "cap-2",
      at: head.now!, revision: "7", predecessor } as const);
    const external = (head: FixtureHead, position: number): FixtureHead => ({ ...head, fence: head.fence + 1, lastTime: head.now!,
      registrations: { [original.key]: { ...head.registrations[original.key]!, terminal: stop(head, position) } } });
    store.append = async (snapshot, head) => {
      if (mode === "same-content") results.rival = await rival.append(await rival.read() ?? snapshot, structuredClone(head));
      if (mode === "external") await refusedOutsideRecord(() => f.editHere(external), "outside typed terminal");
      results.own = await append(snapshot, head);
      if (mode === "late-rival") results.rival = await rival.append(stale!, structuredClone(head));
      return results.own;
    };
    const nc = f.writer.nc, request = nc.request;
    let lost = 0;
    if (mode === "lost-ack") {
      nc.request = async function(subject, data, options) {
        const ack = await request.call(this, subject, data, options);
        if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("terminal:")) {
          lost++;
          throw new Error("fixture withheld the actual terminal acknowledgement");
        }
        return ack;
      };
    }
    let seen, thrown: { error: unknown } | undefined;
    try { seen = await decide(f, original, basis); }
    catch (error) { if (mode !== "external") throw error; thrown = { error }; }
    finally { nc.request = request; store.append = append; }
    const cleanups = trace.filter(([step]) => step === "retire").length;
    const after = await f.read();
    if (mode === "external") observeUnsettled("external-mode", thrown ?? { value: seen }, original.transportId, `; own append: ${String(results.own)}`);
    const kinds = (await retained(f, before.position + 1)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
    assert.notEqual(results.own, mode === "late-rival" ? "unknown" : "landed", "the append that reached the broker decides what this operation's append reported");
    if (mode === "external") {
      assert.deepEqual(after, { position: before.position + 1, head: external(before.head, before.position) });
      assert.deepEqual({ kinds, cleanups }, { kinds: ["external"], cleanups: 0 }, "the refused record is the only message and runs no cleanup");
      await assertReadRefused(f, "external-mode: every read of the store refuses the record");
    } else {
      const terminal = stop(before.head, before.position + 1);
      assert.deepEqual(after, { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1,
        registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } } } }, "one terminal is stored");
      assert.deepEqual(kinds, ["prepare", "terminal"], "exactly one marker and terminal pair is retained");
    }
    if (mode === "same-content") {
      assert.equal(results.rival, "landed");
      console.log(`OBSERVED same-content: answer ${seen?.kind}; relinquished ${JSON.stringify(f.relinquished)}; own append: ${String(results.own)}`);
    }
    if (mode === "late-rival") assert.notEqual(results.rival, "landed");
    if (mode === "lost-ack") assert.equal(lost, 1);
    const own = mode === "lost-ack" || mode === "late-rival";
    assert.equal(cleanups, own ? 2 : 0, own ? "the operation that wrote the terminal retires its own two controls once"
      : "an operation that did not write the stored terminal retires nothing");
    if (!own) {
      const cut = { snapshot: { head: after.head } } as unknown as DecisionCut;
      const operation = { space: before.head.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: before.head.fence };
      const acquired = trace.flatMap(([step, intent]) => step === "acquire" ? [intent!] : []);
      assert.equal(acquired.length, controls.length);
      for (const control of acquired.slice(0, 2)) assert.deepEqual(paths.inspect(cut, control).owner, operation, "the owed control is still installed");
    }
  } finally { await f.close(); }
}

export const cleanupOwnerCells = [
  ["G6 cleanup: a same-content terminal that another writer landed is not this operation's, so the loser retires nothing and keeps its controls owed",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => race(broker, account, "same-content")],
  ["G6 cleanup: a lost acknowledgement of this operation's own prepared terminal ends in its one cleanup and no second mutation",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => race(broker, account, "lost-ack")],
  ["G6 cleanup: a well-formed external terminal without this operation's preparation runs no cleanup",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => race(broker, account, "external")],
  ["G6 cleanup: the operation whose prepared terminal committed retires its own controls once and a later same-content rival adds nothing",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => race(broker, account, "late-rival")],
] as const;
