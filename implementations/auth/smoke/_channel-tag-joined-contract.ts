import assert from "node:assert/strict";
import { decide, person, pin } from "./_channel-tag-decision-fixture.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";

const silentUnresolved = { kind: "unresolved", application: { kind: "silent" } } as const;
const kind = (message: { header?: { get(name: string): string | null } | undefined } | undefined) => message?.header?.get(eventHeader)?.split(":", 1)[0];

// STAND-IN: the fixture's visibility switch withdraws the channel after the Save landed, so the release read refuses to disclose it.
async function disclosureRefused(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    f.beforeHandoff(() => f.setVisibility("absent"));
    // STAND-IN: a counter on the writer's request counts the Save publishes this operation sends.
    const nc = f.writer.nc, request = nc.request;
    let saves = 0;
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && kind({ header: options?.headers }) === "save") saves++;
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), silentUnresolved); }
    finally { nc.request = request; }
    assert.equal(saves, 1, "this operation sent exactly one Save");
    assert.deepEqual(f.relinquished, []);
    assert.deepEqual(f.abandoned, []);
    const after = await f.read();
    const terminal = after.head.registrations[original.key]?.terminal;
    assert.equal(terminal?.kind, "stored");
    assert.equal(after.position, before.position + 2, "marker and Save only; nothing follows the Save");
    const kept = await retained(f, before.position + 1);
    assert.deepEqual(kept.map(kind), ["prepare-save", "save"]);
    assert.equal((await f.manager.streams.info(f.stream)).state.last_seq, after.position);
    assert.deepEqual(kept[1]!.json<{ registrations: Record<string, { terminal?: unknown }> }>().registrations[original.key]?.terminal, terminal);
    const second = await decide(f, original, basis).then(value => ({ returned: value }), (error: unknown) => ({ threw: String(error) }));
    assert.deepEqual(second, { returned: silentUnresolved }, `observed: ${JSON.stringify(second)}`);
  } finally { await f.close(); }
}

// STAND-IN: the fixture's witness refuses reads at the release handoff, after the Save landed.
async function releaseRefused(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    f.beforeHandoff(() => { f.placementAuthority.witness.refuseReads = true; });
    assert.deepEqual(await decide(f, original, basis), silentUnresolved);
    assert.deepEqual(f.relinquished, [original.attempt]);
    assert.deepEqual(f.abandoned, [{ key: original.key, attempt: original.attempt, basis: before.position }]);
    const after = await f.read();
    const terminal = after.head.registrations[original.key]?.terminal;
    assert.equal(terminal?.kind, "stored");
    assert.equal(after.position, before.position + 2, "marker and Save only; nothing follows the Save");
    const kept = await retained(f, before.position + 1);
    assert.deepEqual(kept.map(kind), ["prepare-save", "save"]);
    assert.equal((await f.manager.streams.info(f.stream)).state.last_seq, after.position);
    assert.deepEqual(kept[1]!.json<{ registrations: Record<string, { terminal?: unknown }> }>().registrations[original.key]?.terminal, terminal);
    await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
    assert.equal(f.abandoned.length, 1, "the second decide adds no ticket");
    assert.deepEqual(f.relinquished, [original.attempt]);
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

export function joinedContractCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["R13 control: a proved stored Save whose disclosure is refused returns no reply and owes no recovery", () => disclosureRefused(broker, account)],
    ["R14 control: a landed Save whose release read is refused is unresolved with one ticket", () => releaseRefused(broker, account)],
  ] as const;
}
