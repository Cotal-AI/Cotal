import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { DecisionCut } from "../src/channel-tag-gates.js";
import { decide, decisionModule, person, pin, reply, type Fixture } from "./_channel-tag-decision-fixture.js";
import { alice, effectFixture } from "./channel-tag-decision-effects.js";
import { emptyGuarantee, mixedInventory, pathAuthority } from "./channel-tag-decision-staging.js";
import { landCleanupByFixture, reservedPair } from "./_channel-tag-joined-lostack.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

type Options = NonNullable<Parameters<typeof pathAuthority>[1]>;
type Trace = Parameters<typeof pathAuthority>[0];
type Intent = NonNullable<Trace[number][1]>;
type Duty = { f: Fixture; trace: Trace; paths: ReturnType<typeof pathAuthority>; controls: readonly Intent[];
  basis: Awaited<ReturnType<typeof pin>>; from: number };

const label = (intent: Intent) => `${intent.kind}:${intent.placement}`;
const entries = async (f: Fixture, from: number) => (await retained(f, from)).map(message => {
  const [kind, , ref] = message.header?.get(eventHeader)?.split(":") ?? [];
  return { kind, ref };
});
const kinds = async (f: Fixture, from: number) => (await entries(f, from)).map(({ kind }) => kind);
const closedLog = ["recovery", "terminal", "cleanup"], abortedLog = ["recovery", "terminal"];
const silentUnresolved = { kind: "unresolved", application: { kind: "silent" } } as const;

// Stand-in: the fixture's installed-control Map answers who holds each control of the attempt.
async function holders({ f, paths, controls }: Duty) {
  const cut = { snapshot: { head: (await f.read()).head } } as unknown as DecisionCut;
  return controls.map(control => paths.inspect(cut, control).owner);
}

// Modelled on R5: the owner is lost after the controls are installed, so the staged caller hands the attempt over with its ticket.
// `unproved` names a placement whose inspected generation reads as missing once the decision has returned its ticket.
async function staged(broker: HostedAuthFixture, account: HostedAuthAccount, options: Options = {}, unproved?: string) {
  const { controls, profile, rules, grants } = mixedInventory();
  const trace: Trace = [];
  const paths = pathAuthority(trace, { profiles: [profile], ...options });
  let armed = false;
  const inspect = (cut: DecisionCut, intent: Intent) => {
    const seen = paths.inspect(cut, intent);
    return { ...seen, generation: armed && intent.placement === unproved ? null : seen.generation };
  };
  const gate6 = { ...paths, inspect, beforeRevalidate: async () => { f.loseOwner(); } };
  const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
    extraEvidence: { gate6 } });
  try {
    const original = await f.register(alice, "7");
    const basis = await pin(f), before = await f.read();
    assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
    assert.deepEqual(f.relinquished, [original.attempt]);
    assert.equal(f.abandoned.length, 1, "one ticket");
    armed = true;
    const acquired = trace.flatMap(([step, intent]) => step === "acquire" ? [intent!] : []);
    const duty: Duty = { f, trace, paths, controls: acquired, basis, from: before.position + 1 };
    const operation = { space: before.head.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: before.head.fence };
    assert.equal(trace.filter(([step]) => step === "acquire").length, controls.length, "stand-in: every control was installed");
    assert.equal(trace.filter(([step]) => step === "retire").length, 0, "stand-in: nothing retired before recovery");
    return { duty, operation };
  } catch (error) { await f.close(); throw error; }
}

// Recovery's answer, the retire entries the stand-in saw, who holds each control afterwards, and the record kinds read from the broker.
// `closed` is the record kinds the calling cell's own evidence requires of a log that recovery reports as settled.
async function recoverOnce(duty: Duty, closed?: readonly string[]) {
  const recover = decisionModule?.recoverStagedChannelTagWrite;
  assert(recover);
  const mark = duty.trace.length;
  const answer = await recover(duty.basis!, duty.f.abandoned[0]!);
  const ran = duty.trace.slice(mark);
  const retired = ran.filter(([step]) => step === "retire").map(([, intent]) => label(intent!));
  const inspected = ran.filter(([step]) => step === "inspect").map(([, intent]) => label(intent!));
  const owners = await holders(duty), logged = await kinds(duty.f, duty.from);
  duty.controls.forEach((control, index) => assert.equal(owners[index] === "absent", retired.includes(label(control)),
    `stand-in: ${label(control)} is released exactly when a retire entry names it`));
  const held = owners.filter(owner => owner !== "absent").length;
  if (answer === "reconciled") {
    assert(held === 0, `reconciled with ${held} controls held`);
    if (closed) assert.deepEqual(logged, closed, "reconciled with another set of log records");
  }
  return { answer, retired, inspected, owners, logged };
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
    // Retained evidence before recovery: the record kinds and the attempt each names (read from the broker), the registration
    // row's attempt and terminal (read from the broker), and the controls (none: the stand-in's trace above).
    const logged = await entries(f, from), row = stored.head.registrations[original.key], terminal = row?.terminal;
    assert.deepEqual(logged, [{ kind: "prepare-save", ref: original.attempt }, { kind: "save", ref: original.attempt }],
      "read from the broker: a Save prepared and landed for this exact attempt");
    assert.equal(row?.attempt, original.attempt, "read from the broker: the registration row is this attempt");
    assert(terminal?.kind === "stored", "read from the broker: the row's terminal is a stored Save");
    assert.deepEqual(terminal.work.controls, [], "read from the broker: the Save's work names no control");
    // The Save record is the reserved terminal of the prepare-save marker, read from the broker: it sits right after the marker, the marker's
    // terminal id is the last part of its native id, the marker's digest is the shipped `logDigest` of its body, and the stored terminal's
    // predecessor is the marker's position.
    assert.deepEqual(await reservedPair(f, from, original.key, original.attempt, { marker: "prepare-save", terminal: "save" }),
      { adjacent: true, idMatches: true, digestMatches: true, predecessorIsMarker: true }, "read from the broker: the Save is the marker's reserved terminal");
    // VERIFIED NO-DUTY: a completed Save for this attempt (its own durable terminal and a matching completed log), no required control and
    // no outstanding accounting. The word `save` or an empty stand-in Map alone is not the basis; the evidence above is.
    const seen = await recoverOnce({ f, trace, paths, controls: [], basis, from }, ["prepare-save", "save"]);
    console.log(`D1 classification: verified no-duty; recovery answered ${seen.answer}`);
    assert.equal(seen.answer, "reconciled", `a verified no-duty Save settles as reconciled; recovery answered ${seen.answer}`);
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
    const readable = await recoverOnce(duty, closedLog);
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.deepEqual(readable.retired, [], "once the store is readable the same ticket still retires nothing");
    assert.deepEqual(readable.logged, abortedLog);
    assert.deepEqual(readable.owners, controls.map(() => operation), "stand-in: every control is still held for this operation");
    assert.equal(readable.answer, "owed");
  } finally { await f.close(); }
}

// A control the staged attempt holds, whose inspected generation recovery cannot use, must keep its hold and leave the attempt owed.
async function assertRefused(duty: Duty, operation: unknown, seen: Awaited<ReturnType<typeof recoverOnce>>) {
  const index = duty.controls.findIndex(control => label(control) === "hold:mediated");
  assert.equal(index, 2);
  const observed = { retiredTheHold: seen.retired.includes("hold:mediated"), holder: seen.owners[index], logged: seen.logged, answer: seen.answer };
  // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
  const required = { retiredTheHold: false, holder: operation, logged: abortedLog, answer: "owed" };
  assert.deepEqual(observed, required, `retire entries: ${JSON.stringify(seen.retired)}; answer: ${seen.answer}`);
}

async function changedGeneration(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // STAND-IN: the option `changed` makes the fixture's inspect answer another generation for the mediated hold.
  // The fixture's retire compares the owner in a Map keyed by the original intent, never the generation, so this cell
  // does not show that a production authority retires conditionally.
  const { duty, operation } = await staged(broker, account, { changed: "mediated" });
  try {
    assert.deepEqual(await holders(duty), duty.controls.map(() => operation), "stand-in: all three controls are held for this operation");
    await assertRefused(duty, operation, await recoverOnce(duty, closedLog));
  } finally { await duty.f.close(); }
}

async function unprovedGeneration(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // STAND-IN: after the decision returned its ticket, this cell's own wrapped inspect answers a missing (null) generation
  // for the mediated hold. The missing generation is the cell's answer for the fixture's inspect, and the fixture's retire
  // compares the owner in a Map keyed by the original intent, so this cell does not show that a production authority
  // retires conditionally.
  const { duty, operation } = await staged(broker, account, {}, "mediated");
  try {
    assert.deepEqual(await holders(duty), duty.controls.map(() => operation), "stand-in: all three controls are held for this operation");
    await assertRefused(duty, operation, await recoverOnce(duty, closedLog));
  } finally { await duty.f.close(); }
}

async function unknownOwner(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // STAND-IN: the option `hidden` makes the fixture's inspect answer an unknown owner for the mediated hold. That is
  // not a proved different owner, and nothing here shows how a production authority retires conditionally.
  const { duty, operation } = await staged(broker, account, { hidden: "mediated" });
  try {
    assert.deepEqual(await holders(duty), [operation, operation, null], "stand-in: the mediated hold's owner reads as unknown");
    const seen = await recoverOnce(duty, closedLog);
    assert.equal(seen.retired.includes("hold:mediated"), false, `retire entries: ${JSON.stringify(seen.retired)}`);
    assert.equal(seen.owners[2], null, "stand-in: the hold with the unknown owner is untouched");
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.deepEqual(seen.logged, abortedLog, "read from the broker: the abort terminal landed and no cleanup record follows it");
    assert.equal(seen.answer, "owed");
  } finally { await duty.f.close(); }
}

const ownerName = (owner: unknown, operation: unknown) => owner === null ? "unknown" : owner === "absent" ? "absent"
  : isDeepStrictEqual(owner, operation) ? "the operation" : "another";

// The disputed mediated hold, set up as the cell `id`'s old counterpart sets it up. Recovery lands the abort terminal and answers owed; the fixture then
// stores the exact cleanup; the next recovery reconciles the log from that record and reaches the per-hold decision, which must inspect the disputed
// hold once, retire nothing for it, leave its holder as it was, and leave the attempt owed.
// Read from the broker or the store: the record kinds and the stored head. Fixture stand-ins: the Map that answers who holds each control, its trace,
// the premise option, and the cleanup record appended by the fixture.
async function afterStoredCleanup(broker: HostedAuthFixture, account: HostedAuthAccount, id: string, premise: { options?: Options; unproved?: string; owner: "unknown" | "the operation" }) {
  const { duty, operation } = await staged(broker, account, premise.options, premise.unproved);
  const { f } = duty;
  try {
    const index = duty.controls.findIndex(control => label(control) === "hold:mediated");
    assert.equal(index, 2);
    const first = await recoverOnce(duty);
    assert.deepEqual({ answer: first.answer, retired: first.retired, inspected: first.inspected, logged: first.logged },
      { answer: "owed", retired: [], inspected: [], logged: abortedLog }, "recovery lands the abort terminal, owes the cleanup and reaches no hold");
    // STAND-IN: the cleanup is appended by the fixture through the shipped append function, standing for one an earlier revision's recovery dispatched.
    await landCleanupByFixture(f, operation.attempt);
    const ownerBefore = (await holders(duty))[index], recordsBefore = await kinds(f, duty.from), stored = await f.read();
    assert.equal(ownerName(ownerBefore, operation), premise.owner, "stand-in: the disputed hold's holder before the second recovery");
    assert.deepEqual(recordsBefore, closedLog, "read from the broker: exactly one cleanup record before the second recovery");
    const seen = await recoverOnce(duty);
    const inspections = seen.inspected.filter(entry => entry === "hold:mediated").length;
    console.log(`OBSERVED ${id}: inspected ${inspections}, retired ${JSON.stringify(seen.retired)}, owner before ${ownerName(ownerBefore, operation)} after ${ownerName(seen.owners[index], operation)}, `
      + `answer ${seen.answer}, cleanup records before ${recordsBefore.filter(kind => kind === "cleanup").length} after ${seen.logged.filter(kind => kind === "cleanup").length}`);
    assert.equal(inspections, 1, `the trace shows the disputed hold inspected once; inspected: ${JSON.stringify(seen.inspected)}`);
    assert.equal(seen.retired.includes("hold:mediated"), false, `retire entries: ${JSON.stringify(seen.retired)}`);
    assert.deepEqual(seen.owners[index], ownerBefore, "stand-in: the disputed hold's holder is unchanged");
    assert.equal(seen.answer, "owed");
    assert.deepEqual(seen.logged, closedLog, "read from the broker: one cleanup record, and recovery added none");
    assert.deepEqual(await f.read(), stored, "read from the broker: recovery changed nothing in the store");
  } finally { await f.close(); }
}

export const joinedDutyCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["D1 a ticket that only names an attempt retires nothing", () => ticketOnly(broker, account)],
  ["D2 an unavailable store answers owed and touches nothing", () => unavailable(broker, account)],
  ["D3 a control whose generation changed is not retired", () => changedGeneration(broker, account)],
  ["D4 a hold whose owner reads as unknown is not retired", () => unknownOwner(broker, account)],
  ["D5 a control whose generation is unproved is not retired", () => unprovedGeneration(broker, account)],
  ["O1 after a stored cleanup, a hold whose owner reads as unknown: recovery inspects the disputed hold and does not retire it",
    () => afterStoredCleanup(broker, account, "O1", { options: { hidden: "mediated" }, owner: "unknown" })],
  ["O2 after a stored cleanup, a control whose generation changed: recovery inspects the disputed hold and does not retire it",
    () => afterStoredCleanup(broker, account, "O2", { options: { changed: "mediated" }, owner: "the operation" })],
  ["O3 after a stored cleanup, a control whose generation is unproved: recovery inspects the disputed hold and does not retire it",
    () => afterStoredCleanup(broker, account, "O3", { unproved: "mediated", owner: "the operation" })],
] as const;
