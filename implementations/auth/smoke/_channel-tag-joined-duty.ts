import assert from "node:assert/strict";
import type { DecisionCut } from "../src/channel-tag-gates.js";
import { decide, decisionModule, person, pin, reply, type Fixture } from "./_channel-tag-decision-fixture.js";
import { alice, effectFixture } from "./channel-tag-decision-effects.js";
import { emptyGuarantee, mixedInventory, pathAuthority } from "./channel-tag-decision-staging.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

type Options = NonNullable<Parameters<typeof pathAuthority>[1]>;
type Trace = Parameters<typeof pathAuthority>[0];
type Intent = NonNullable<Trace[number][1]>;
type Duty = { f: Fixture; trace: Trace; paths: ReturnType<typeof pathAuthority>; controls: readonly Intent[];
  basis: Awaited<ReturnType<typeof pin>>; from: number };

const label = (intent: Intent) => `${intent.kind}:${intent.placement}`;
const kinds = async (f: Fixture, from: number) => (await retained(f, from)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
const silentUnresolved = { kind: "unresolved", application: { kind: "silent" } } as const;

// Stand-in: the fixture's installed-control Map answers who holds each control of the attempt.
async function holders({ f, paths, controls }: Duty) {
  const cut = { snapshot: { head: (await f.read()).head } } as unknown as DecisionCut;
  return controls.map(control => paths.inspect(cut, control).owner);
}

// Modelled on R5: the owner is lost after the controls are installed, so the staged caller hands the attempt over with its ticket.
async function staged(broker: HostedAuthFixture, account: HostedAuthAccount, options: Options = {}) {
  const { controls, profile, rules, grants } = mixedInventory();
  const trace: Trace = [];
  const paths = pathAuthority(trace, { profiles: [profile], ...options });
  const gate6 = { ...paths, beforeRevalidate: async () => { f.loseOwner(); } };
  const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
    extraEvidence: { gate6 } });
  try {
    const original = await f.register(alice, "7");
    const basis = await pin(f), before = await f.read();
    assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
    assert.deepEqual(f.relinquished, [original.attempt]);
    assert.equal(f.abandoned.length, 1, "one ticket");
    const acquired = trace.flatMap(([step, intent]) => step === "acquire" ? [intent!] : []);
    const duty: Duty = { f, trace, paths, controls: acquired, basis, from: before.position + 1 };
    const operation = { space: before.head.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: before.head.fence };
    assert.equal(trace.filter(([step]) => step === "acquire").length, controls.length, "stand-in: every control was installed");
    assert.equal(trace.filter(([step]) => step === "retire").length, 0, "stand-in: nothing retired before recovery");
    return { duty, operation };
  } catch (error) { await f.close(); throw error; }
}

// Recovery's answer, the retire entries the stand-in saw, who holds each control afterwards, and the record kinds read from the broker.
async function recoverOnce(duty: Duty) {
  const recover = decisionModule?.recoverStagedChannelTagWrite;
  assert(recover);
  const mark = duty.trace.length;
  const answer = await recover(duty.basis!, duty.f.abandoned[0]!);
  const retired = duty.trace.slice(mark).filter(([step]) => step === "retire").map(([, intent]) => label(intent!));
  const owners = await holders(duty), logged = await kinds(duty.f, duty.from);
  duty.controls.forEach((control, index) => assert.equal(owners[index] === "absent", retired.includes(label(control)),
    `stand-in: ${label(control)} is released exactly when a retire entry names it`));
  const held = owners.filter(owner => owner !== "absent").length, closed = logged.includes("cleanup") || logged.includes("save");
  if (answer === "reconciled") assert(held === 0 && closed, `reconciled with ${held} controls held and log records ${JSON.stringify(logged)}`);
  return { answer, retired, owners, logged };
}

// A ticket proves which attempt, not that anything may be cleaned up.
async function ticketOnly(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // Modelled on R14: a landed Save whose release read is refused; this attempt installed no control.
  const trace: Trace = [];
  const paths = pathAuthority(trace);
  const { f } = await effectFixture(broker, account, { ...neutralSave, extraEvidence: { gate6: paths } });
  try {
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    f.beforeHandoff(() => { f.placementAuthority.witness.refuseReads = true; });
    assert.deepEqual(await decide(f, original, basis), silentUnresolved);
    f.placementAuthority.witness.refuseReads = false;
    assert.deepEqual(f.abandoned, [{ key: original.key, attempt: original.attempt, basis: before.position }]);
    assert.deepEqual(trace.filter(([step]) => step === "register" || step === "acquire"), [], "stand-in: no control was ever installed");
    const stored = await f.read(), from = before.position + 1;
    assert.deepEqual(await kinds(f, from), ["prepare-save", "save"]);
    const seen = await recoverOnce({ f, trace, paths, controls: [], basis, from });
    assert.deepEqual(seen.retired, [], "no retire entry on the stand-in");
    assert.deepEqual(seen.logged, ["prepare-save", "save"], "read from the broker: recovery appended no record");
    assert.deepEqual(await f.read(), stored, "read from the broker: the store is unchanged");
  } finally { await f.close(); }
}

async function unavailable(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { duty, operation } = await staged(broker, account);
  const { f, controls } = duty;
  try {
    const stored = await f.read();
    // STAND-IN: the fixture's witness refuses its reads, so the log cannot be read.
    f.placementAuthority.witness.refuseReads = true;
    const refused = await recoverOnce(duty);
    f.placementAuthority.witness.refuseReads = false;
    assert.deepEqual(refused.retired, [], "no retire entry on the stand-in");
    assert.deepEqual(refused.owners, controls.map(() => operation), "stand-in: every control is still held for this operation");
    assert.deepEqual(refused.logged, [], "read from the broker: nothing was appended");
    assert.deepEqual(await f.read(), stored);
    assert.equal(refused.answer, "owed");
    const readable = await recoverOnce(duty);
    assert.deepEqual(readable.retired, controls.map(label), "once the store is readable the same ticket settles");
    assert.deepEqual(readable.logged, ["recovery", "terminal", "cleanup"]);
    assert.equal(readable.answer, "reconciled");
  } finally { await f.close(); }
}

async function changedGeneration(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // STAND-IN: the option `changed` makes the fixture's inspect answer another generation for the mediated hold.
  // The fixture's retire compares the owner in a Map keyed by the original intent, never the generation, so this cell
  // does not show that a production authority retires conditionally.
  const { duty, operation } = await staged(broker, account, { changed: "mediated" });
  try {
    assert.deepEqual(await holders(duty), duty.controls.map(() => operation), "stand-in: all three controls are held for this operation");
    const seen = await recoverOnce(duty);
    assert.equal(seen.retired.includes("hold:mediated"), false, `retire entries: ${JSON.stringify(seen.retired)}`);
    assert.deepEqual(seen.owners[2], operation, "stand-in: the changed control is still held for this operation");
    assert.deepEqual(seen.logged, ["recovery", "terminal", "cleanup"], "read from the broker: the log's own debt is settled");
    assert.equal(seen.answer, "owed", "a control of this attempt is still held");
  } finally { await duty.f.close(); }
}

async function unknownOwner(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // STAND-IN: the option `hidden` makes the fixture's inspect answer an unknown owner for the mediated hold. That is
  // not a proved different owner, and nothing here shows how a production authority retires conditionally.
  const { duty, operation } = await staged(broker, account, { hidden: "mediated" });
  try {
    assert.deepEqual(await holders(duty), [operation, operation, null], "stand-in: the mediated hold's owner reads as unknown");
    const seen = await recoverOnce(duty);
    assert.equal(seen.retired.includes("hold:mediated"), false, `retire entries: ${JSON.stringify(seen.retired)}`);
    assert.equal(seen.owners[2], null, "stand-in: the hold with the unknown owner is untouched");
    assert.deepEqual(seen.logged, ["recovery", "terminal", "cleanup"], "read from the broker: the log's own debt is settled");
    assert.equal(seen.answer, "owed");
  } finally { await duty.f.close(); }
}

export const joinedDutyCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["D1 a ticket that only names an attempt retires nothing", () => ticketOnly(broker, account)],
  ["D2 an unavailable store answers owed and touches nothing", () => unavailable(broker, account)],
  ["D3 a control whose generation changed is not retired", () => changedGeneration(broker, account)],
  ["D4 a hold whose owner reads as unknown is not retired", () => unknownOwner(broker, account)],
] as const;
