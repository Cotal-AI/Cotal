import assert from "node:assert/strict";
import type { RequestLogPoint } from "../src/channel-tag-log-proof.js";
import { decide, fixture, person, pin, reply, revision } from "./_channel-tag-decision-fixture.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { FixtureWitness } from "./_channel-tag-log-proof.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { eventHeader } from "./_channel-tag-saved-request.js";

const nextRevision = "9007199254740994";

// STAND-IN self-check, not a behaviour cell: it drives the fixture witness alone and no shipped code.
export function witnessStandInSelfCheck() {
  const placement = { account: "A", space: "s", incarnation: "i" };
  const point = (seq: number, id: string): RequestLogPoint => ({ ...placement, stream: "S", created: "c", config: "g", seq, id, digest: `d${seq}`, revision: null, floor: 0 });
  const witness = new FixtureWitness();
  assert(witness.claim(placement));
  const first = point(1, "i:one"), second = point(2, "i:two");
  assert(witness.begin(null, first));
  witness.settle(first, "landed");
  witness.certifyDrained(2, 1);
  assert.equal(witness.excludes(2, 1), true);
  assert(witness.begin(first, second));
  assert.equal(witness.excludes(2, 1), false, "the append that used the certified position consumed the certificate");
  assert.equal(witness.check([first], 1), false, "a later pending append at that position is a possible suffix");
  witness.settle(second, "landed");
  assert.equal(witness.check([first, second], 1), true);
  const noted = new FixtureWitness();
  assert(noted.claim(placement));
  assert(noted.begin(null, first));
  noted.settle(first, "landed");
  noted.noteExternal("i:external", 2, "{}");
  assert.equal(noted.check([first], 1), false, "a noted external append that is not in the prefix is a possible suffix");
  console.log("STAND-IN self-check ran: the fixture witness alone, no shipped code (not counted)");
}

async function saveAuthorityToken(broker: HostedAuthFixture, account: HostedAuthAccount) {
  let authority = "a1";
  const gate6 = { ...neutralSave.extraEvidence.gate6, generations: () => ({ authority, sources: "s1", effect: "e1" }) };
  const { f } = await effectFixture(broker, account, { ...neutralSave, extraEvidence: { gate6 } });
  try {
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    let sends = 0;
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "save") authority = "a2"; };
    const nc = f.writer.nc, request = nc.request;
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) sends++;
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") }); }
    finally { nc.request = request; f.placementAuthority.beforeAccept = undefined; }
    assert.equal(sends, 0, "native acceptance saw generations other than the ones the decision checked");
    assert.deepEqual(await f.read(), { ...before, position: before.position + 1 });
  } finally { await f.close(); }
}

async function clockIsNotSubstituted(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const before = await f.read();
    f.placementAuthority.setTime(null);
    await assert.rejects(() => f.call(person, "submit", "no-clock"), /ChannelTagStoreUnavailable.*epoch/);
    f.placementAuthority.setTime(1000);
    assert.deepEqual(await f.read(), before);
  } finally { await f.close(); }
}

type ExternalVariant = "typed" | "legacy" | "predecessor" | "revision" | "legacy-phase";
const externalRefusals: Record<ExternalVariant, string> = {
  typed: "well-formed typed terminal",
  legacy: "well-formed legacy stop with a decision",
  predecessor: "typed terminal that names a predecessor other than the previous position",
  revision: "typed terminal that names a policy revision other than the one in the head",
  "legacy-phase": "legacy stop whose decision phase does not match the stop reason",
};

async function externalTerminal(broker: HostedAuthFixture, account: HostedAuthAccount, variant: ExternalVariant) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register();
    const before = await f.read();
    const edit = (head: typeof before.head, position: number) => {
      const row = head.registrations[original.key]!, at = head.now!;
      const projected = { kind: "stop", phase: "projected", reason: "K", ceiling: "cap-2", at, revision, predecessor: position } as const;
      const changed = variant === "legacy" ? { ...row, stop: "K" as const, decision: { phase: "continuity" as const, at, predecessor: position } }
        : variant === "legacy-phase" ? { ...row, stop: "K" as const, decision: { phase: "before-target" as const, at, predecessor: position } }
        : { ...row, terminal: variant === "predecessor" ? { ...projected, predecessor: position - 1 }
          : variant === "revision" ? { ...projected, revision: nextRevision } : projected };
      return { ...head, lastTime: at, registrations: { [original.key]: changed } };
    };
    const outcome = await f.editHere(edit).then(() => undefined, (error: unknown) => error);
    const after = await f.read();
    assert.equal((await f.manager.streams.info(f.stream)).state.last_seq, before.position + 1, "the record is in the stream either way: the broker append is not what refuses it");
    assert(outcome instanceof Error, `${variant}: ${externalRefusals[variant]} is refused when the next read replays it`);
    assert.equal(outcome.name, "ChannelTagStoreUnavailable");
    assert.match(outcome.message, /invalid retained history transition/);
    assert.match(String((outcome.cause as Error | undefined)?.message), /invalid typed transition or reservation/);
    assert.deepEqual(after, { position: before.position + 1, head: edit(before.head, before.position) }, `${variant}: the refused record stays in the stream`);
    await assert.rejects(() => f.pinnedStore!.read(), /invalid retained history transition/, `${variant}: and every later read refuses it too`);
  } finally { await f.close(); }
}

// An outside record that turns a pending registration into a typed terminal or a legacy stop with a decision is placed in the stream
// by the fixture (the broker keeps the bytes, read from the stream's last sequence and the store's head). The log reader must refuse
// it: the fixture's own read through the pinned store rejects with the store's unavailable error and the transition cause, the record
// stays in the stream, and every later read of the stream rejects. All five variants, well-formed or not, assert the same refusal.
async function externalTerminalNeedsChecks(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const failures: string[] = [];
  for (const variant of ["typed", "legacy", "predecessor", "revision", "legacy-phase"] as const) {
    try { await externalTerminal(broker, account, variant); }
    catch (error) { failures.push(`${variant}: ${error instanceof Error ? error.stack : String(error)}`); }
  }
  assert.equal(failures.length, 0, `variants that failed:\n${failures.join("\n")}`);
}

export function joinedProofCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["P2 a Save needs the generations it was checked against at native acceptance", () => saveAuthorityToken(broker, account)],
    ["P2 a missing clock is not substituted", () => clockIsNotSubstituted(broker, account)],
    ["P2 an outside record that settles a pending attempt is refused, typed or legacy", () => externalTerminalNeedsChecks(broker, account)],
  ] as const;
}
