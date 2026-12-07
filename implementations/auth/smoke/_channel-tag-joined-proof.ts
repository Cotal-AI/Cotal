import assert from "node:assert/strict";
import type { RequestLogPoint } from "../src/channel-tag-log-proof.js";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { decide, fixture, openConnection, person, pin, policyModule, reply, revision } from "./_channel-tag-decision-fixture.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { FixtureWitness } from "./_channel-tag-log-proof.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { eventHeader } from "./_channel-tag-saved-request.js";

const nextRevision = "9007199254740994";

async function drainIsConsumed() {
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
}

async function recoveryMarkerStaysPossible(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  const replacement = await openConnection(broker, account);
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const nc = f.writer.nc, request = nc.request;
    nc.request = function(subject, data, options) {
      if (subject !== f.subject || !options?.headers?.get(eventHeader)?.startsWith("save:")) return request.call(this, subject, data, options);
      throw new Error("transport could not prove dispatch");
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; }
    const prepared = before.position + 1;
    const { witness } = f.placementAuthority, epoch = f.placementAuthority.read()!.epoch;
    witness.certifyDrained(prepared + 1, epoch);
    let prefix: readonly RequestLogPoint[] = [];
    const check = witness.check.bind(witness);
    witness.check = (points, at) => { prefix = points; return check(points, at); };
    const reopened = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...replacement });
    witness.check = check;
    assert.equal(prefix.length, prepared);
    let crashed: ReturnType<FixtureWitness["snapshot"]> | undefined;
    const recovering = replacement.nc, send = recovering.request;
    recovering.request = async function(subject, data, options) {
      const ack = await send.call(this, subject, data, options);
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("recovery:")) {
        crashed = witness.snapshot();
        throw new Error("fixture withheld the actual recovery acknowledgement");
      }
      return ack;
    };
    try { assert.equal(await recoverChannelTagEntries(reopened, f.abandoned[0]!), "owed"); }
    finally { recovering.request = send; }
    assert(crashed);
    assert.equal((await f.manager.streams.info(f.stream)).state.last_seq, prepared + 1, "the recovery marker landed in the reused position");
    witness.restore(crashed);
    assert.equal(witness.check(prefix, epoch), false, "a prefix restored to before the marker cannot be proved after its acknowledgement was lost");
  } finally { await replacement.nc.close(); await f.close(); }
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

async function externalTerminalNeedsChecks(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const accepted: string[] = [];
  for (const variant of ["predecessor", "revision", "legacy-phase"] as const) {
    const f = await fixture(broker, account);
    try {
      await f.register();
      const refused = await f.editHere((head, position) => {
        const [key, row] = Object.entries(head.registrations)[0]!;
        const at = head.now!, projected = { kind: "stop", phase: "projected", reason: "K", ceiling: "cap-2", at } as const;
        const changed = variant === "legacy-phase" ? { ...row, stop: "K" as const, decision: { phase: "before-target" as const, at, predecessor: position } }
          : { ...row, terminal: variant === "predecessor" ? { ...projected, revision, predecessor: position - 1 } : { ...projected, revision: nextRevision, predecessor: position } };
        return { ...head, registrations: { [key]: changed } };
      }).then(() => false, (error: unknown) => /invalid retained history transition/.test(String(error)));
      if (!refused) accepted.push(variant);
    } finally { await f.close(); }
  }
  assert.deepEqual(accepted, [], "the log refuses an external terminal that fails the typed or legacy checks");
}

export function joinedProofCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["P2 a drain certificate is consumed by the append that uses its position", () => drainIsConsumed()],
    ["P2 a recovery marker with a lost acknowledgement stays a possible suffix", () => recoveryMarkerStaysPossible(broker, account)],
    ["P2 a Save needs the generations it was checked against at native acceptance", () => saveAuthorityToken(broker, account)],
    ["P2 a missing clock is not substituted", () => clockIsNotSubstituted(broker, account)],
    ["P2 MARKED DEFAULT Q10 an external terminal needs the typed or legacy checks", () => externalTerminalNeedsChecks(broker, account)],
  ] as const;
}
