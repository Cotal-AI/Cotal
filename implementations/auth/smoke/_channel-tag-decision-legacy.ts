import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { transitionHeader } from "../src/channel-tag-log-records.js";
import { fixture, reply, type Fixture, type FixtureHead } from "./_channel-tag-decision-fixture.js";

function assertUnavailable(error: unknown, label: string, cause: boolean) {
  assert(error instanceof Error, label);
  assert.equal(error.name, "ChannelTagStoreUnavailable", label);
  assert.match(error.message, /invalid retained history transition/, label);
  if (cause) assert.match(String((error.cause as Error | undefined)?.message), /invalid typed transition or reservation/, label);
}

// The fixture publishes the outside record and then reads through the pinned store. The log reader must refuse the record, so that
// read rejects with the store's unavailable error and the transition cause; this is read from the store, not from a stand-in.
export async function refusedOutsideRecord(place: () => Promise<unknown>, label: string) {
  const outcome = await place().then(() => undefined, (error: unknown) => error);
  assertUnavailable(outcome, `${label}: the log reader refuses the outside record when the next read replays it`, true);
}

// Every read of the stream through the pinned store rejects once the outside record is in it.
export async function assertReadRefused(f: Fixture, label: string) {
  await assert.rejects(() => f.pinnedStore!.read(), (error: unknown) => { assertUnavailable(error, label, false); return true; }, label);
}

// What the operation answers after the refused record is observed and printed. Only a result that settles the attempt is excluded:
// a result of kind stored or prior, or an application other than silence or the reply U. A thrown error must be the store's unavailable error.
export function observeUnsettled(label: string, outcome: { value: unknown } | { error: unknown }, transportId: string, extra = "") {
  if ("error" in outcome) {
    const error = outcome.error;
    console.log(`OBSERVED ${label}: threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}${extra}`);
    assert(error instanceof Error && error.name === "ChannelTagStoreUnavailable", `${label}: an error is the store's unavailable error`);
    return;
  }
  console.log(`OBSERVED ${label}: ${JSON.stringify(outcome.value)}${extra}`);
  const { kind, application } = outcome.value as { kind?: string; application?: { kind: string } };
  assert(kind !== "stored" && kind !== "prior", `${label}: the outside record does not settle the attempt (kind ${kind})`);
  assert(application === undefined || application.kind === "silent" || isDeepStrictEqual(application, reply(transportId, "U")),
    `${label}: the requester receives no result from the outside record`);
}

type Legacy = { stop: "P"; phase: "before-target" } | { stop: "K"; phase: "continuity" };

// The fixture places a legacy stop with a decision record on the one registration as an outside record, and the log reader must refuse it.
// Required, read from the broker and the store: the record is the last message of the stream at the next position with an outside header,
// the head in the stream is the placed row, reading the store rejects with the store's unavailable error, and nothing follows the record.
// The fixture holds no controls, so there is no retire call to count; the stand-in lists of relinquished and abandoned attempts stay empty.
export async function legacyCase(broker: HostedAuthFixture, account: HostedAuthAccount, legacy: Legacy) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register();
    const before = await f.read();
    const edit = (head: FixtureHead, position: number): FixtureHead => {
      const row = head.registrations[original.key];
      assert(row && head.now !== null);
      return { ...head, registrations: { ...head.registrations, [original.key]: {
        ...row, stop: legacy.stop, decision: { phase: legacy.phase, at: head.now, predecessor: position },
      } } };
    };
    await refusedOutsideRecord(() => f.editFixtureHead(edit), `legacy ${legacy.stop}`);
    const { state } = await f.manager.streams.info(f.stream);
    assert.deepEqual([state.messages, state.last_seq], [before.position + 1, before.position + 1], "read from the broker: no message follows the record");
    const record = await f.manager.streams.getMessage(f.stream, { seq: before.position + 1 });
    assert(record?.header?.get(transitionHeader)?.startsWith("external:"), "read from the broker: the record is the outside record");
    assert.deepEqual(await f.read(), { position: before.position + 1, head: edit(before.head, before.position) }, "the record stays in the stream");
    await assertReadRefused(f, `legacy ${legacy.stop}: every later read refuses it too`);
    assert.deepEqual(f.relinquished, []);
    assert.deepEqual(f.abandoned, []);
  } finally { await f.close(); }
}

export const legacyCells = [
  ["L1 control: an outside legacy P stop with a decision record is refused by the log reader and nothing follows it",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => legacyCase(broker, account, { stop: "P", phase: "before-target" })],
  ["L2 the same outside legacy P stop record stays refused: no read after it succeeds and nothing is appended",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => legacyCase(broker, account, { stop: "P", phase: "before-target" })],
  ["L3 an outside legacy K stop with a decision record is refused by the log reader and nothing follows it",
    (broker: HostedAuthFixture, account: HostedAuthAccount) => legacyCase(broker, account, { stop: "K", phase: "continuity" })],
] as const;
