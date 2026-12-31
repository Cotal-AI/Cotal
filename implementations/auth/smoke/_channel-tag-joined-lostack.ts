import assert from "node:assert/strict";
import type { DecisionCut } from "../src/channel-tag-gates.js";
import { appendRequestLog, openRequestLog, readRequestLog } from "../src/channel-tag-log-broker.js";
import { logDigest } from "../src/channel-tag-log-records.js";
import { verifiedTagTerminal } from "../src/channel-tag-terminal.js";
import { decide, decisionModule, pin, reply, type Fixture } from "./_channel-tag-decision-fixture.js";
import { alice, effectFixture } from "./channel-tag-decision-effects.js";
import { emptyGuarantee, mixedInventory, pathAuthority } from "./channel-tag-decision-staging.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";

type Trace = Parameters<typeof pathAuthority>[0];
type Intent = NonNullable<Trace[number][1]>;
type Staged = { f: Fixture; trace: Trace; paths: ReturnType<typeof pathAuthority>; controls: Intent[]; basis: Awaited<ReturnType<typeof pin>>;
  key: string; attempt: string; base: number; fence: number };
type Round = { answer: string; retired: string[]; logged: string[]; counts: Record<string, number>; held: number;
  stored: { position: number; fence: number; terminal: string | null } };

const label = (intent: Intent) => `${intent.kind}:${intent.placement}`;
const say = (observed: unknown) => `observed: ${JSON.stringify(observed)}`;

// Modelled on the duty file's staged attempt: the owner is lost after the controls are installed, so the caller hands the attempt over with its ticket.
// STAND-IN: the installed controls and their holders are the fixture's Map and trace; the lost owner is the authority's abandoned set.
async function staged(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<Staged> {
  const { controls, profile, rules, grants } = mixedInventory();
  const trace: Trace = [];
  const paths = pathAuthority(trace, { profiles: [profile] });
  const gate6 = { ...paths, beforeRevalidate: async () => { f.loseOwner(); } };
  const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
    extraEvidence: { gate6 } });
  try {
    const original = await f.register(alice, "7");
    const basis = await pin(f), before = await f.read();
    assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
    assert.equal(f.abandoned.length, 1, "one ticket");
    const installed = trace.flatMap(([step, intent]) => step === "acquire" ? [intent!] : []);
    assert.equal(installed.length, controls.length, "stand-in: every control was installed");
    assert.equal(trace.filter(([step]) => step === "retire").length, 0, "stand-in: nothing retired before recovery");
    return { f, trace, paths, controls: installed, basis, key: original.key, attempt: original.attempt, base: before.position, fence: before.head.fence };
  } catch (error) { await f.close(); throw error; }
}

// Record kinds read from the broker for the attempt: kind, and kind@reference for any record that names another attempt.
async function logOf(s: Staged) {
  const from = s.base + 1;
  const messages = (await retained(s.f, from)).map(message => {
    const [kind, , ref] = message.header?.get(eventHeader)?.split(":") ?? [];
    return ref === s.attempt ? kind! : `${kind}@${ref}`;
  });
  return messages;
}

// Everything one recovery call leaves behind: the answer, the retire entries the stand-in saw (stand-in), the broker's records and head (broker),
// and how many controls the stand-in still holds.
async function recoverOnce(s: Staged): Promise<Round> {
  const recover = decisionModule?.recoverStagedChannelTagWrite;
  assert(recover);
  const mark = s.trace.length;
  const answer = await recover(s.basis!, s.f.abandoned[0]!).catch((error: unknown) => `threw: ${error instanceof Error ? error.message : String(error)}`);
  const retired = s.trace.slice(mark).filter(([step]) => step === "retire").map(([, intent]) => label(intent!));
  const logged = await logOf(s), stored = await s.f.read();
  const cut = { snapshot: { head: stored.head } } as unknown as DecisionCut;
  const held = s.controls.filter(control => s.paths.inspect(cut, control).owner !== "absent").length;
  const terminal = stored.head.registrations[s.key]?.terminal as { kind: string; reason?: string } | undefined;
  const count = (kind: string) => logged.filter(entry => entry === kind).length;
  return { answer, retired, logged, held,
    counts: { recovery: count("recovery"), terminal: count("terminal"), cleanup: count("cleanup"), save: logged.filter(entry => /save/.test(entry)).length },
    stored: { position: stored.position, fence: stored.head.fence, terminal: terminal ? `${terminal.kind}:${terminal.reason ?? ""}` : null } };
}

// One recovery call plus the number of publish attempts it makes to the request log's subject, counted by the kind in the transition header.
// An attempt is counted when the writer's request is called, whether or not a record lands, so a deduplicated repeat shows here and not in the stored counts.
// STAND-IN: the counter is the cell's wrapper around the writer's request; it withholds and changes nothing.
async function recoverCounted(s: Staged) {
  const nc = s.f.writer.nc, request = nc.request, attempts: Record<string, number> = {};
  nc.request = async function(subject, data, options) {
    if (subject === s.f.subject) {
      const kind = options?.headers?.get(eventHeader)?.split(":", 1)[0] ?? "unlabelled";
      attempts[kind] = (attempts[kind] ?? 0) + 1;
    }
    return request.call(this, subject, data, options);
  };
  try { return { ...await recoverOnce(s), attempts }; } finally { nc.request = request; }
}

// The reserved pair of a prepared terminal, read from the broker's retained records from position `from` on and the stored registration row:
// the terminal record sits right after the marker, the marker's terminal id is the last part of the terminal record's native id,
// the marker's digest is the shipped `logDigest` of the terminal record's body, and the stored terminal's predecessor is the marker's position.
export async function reservedPair(f: Fixture, from: number, key: string, attempt: string, kinds: { marker: string; terminal: string }) {
  const messages = await retained(f, from);
  const find = (kind: string) => messages.find(message => {
    const [found, , ref] = message.header?.get(eventHeader)?.split(":") ?? [];
    return found === kind && ref === attempt;
  });
  const marker = find(kinds.marker), terminal = find(kinds.terminal);
  assert(marker && terminal, `read from the broker: the ${kinds.marker} marker and the ${kinds.terminal} record of the attempt are retained`);
  const [, , , terminalId, digest] = marker.header!.get(eventHeader)!.split(":");
  const row = (await f.read()).head.registrations[key]?.terminal as { predecessor?: number } | undefined;
  return {
    adjacent: terminal.seq === marker.seq + 1,
    idMatches: terminalId !== undefined && terminalId === terminal.header?.get("Nats-Msg-Id")?.split(":").at(-1),
    digestMatches: digest !== undefined && digest === logDigest(terminal.data),
    predecessorIsMarker: row?.predecessor === marker.seq,
  };
}

// What the ruling requires of a round whose broker log is `logged`.
function required(s: Staged, logged: string[], answer: string, retired: string[], held: number): Round {
  const count = (kind: string) => logged.filter(entry => entry === kind).length;
  return { answer, retired, logged, held,
    counts: { recovery: count("recovery"), terminal: count("terminal"), cleanup: count("cleanup"), save: 0 },
    stored: { position: s.base + logged.length, fence: s.fence + 1, terminal: logged.includes("terminal") ? "stop:A" : null } };
}

// One recovery call in which the append of the chosen kind reaches the broker and its acknowledgement is withheld.
// STAND-IN: the withheld acknowledgement is the cell's wrapper around the writer's request; `onLoss` runs at that moment.
async function recoverLosing(s: Staged, kind: "recovery" | "terminal", onLoss: () => void) {
  const nc = s.f.writer.nc, request = nc.request;
  let lost = 0;
  nc.request = async function(subject, data, options) {
    const ack = await request.call(this, subject, data, options);
    if (subject === s.f.subject && options?.headers?.get(eventHeader)?.startsWith(`${kind}:`)) {
      lost++;
      onLoss();
      throw new Error(`fixture withheld the actual ${kind} acknowledgement`);
    }
    return ack;
  };
  try {
    const round = await recoverCounted(s);
    assert.equal(round.attempts.save ?? 0, 0, "no Save attempt in the losing call");
    return { lost, ...round };
  } finally { nc.request = request; }
}

// Proof read from the store: whether history is attested, and the terminal the shipped verifier accepts for this exact attempt.
// STAND-IN: the attestation itself is the fixture's flag behind `historyProved`.
async function proofNow(s: Staged) {
  const { store } = s.f.authority;
  const snapshot = await store.read();
  assert(snapshot, "the store reads");
  const row = snapshot.head.registrations[s.key];
  const verified = row ? verifiedTagTerminal(row, snapshot) : undefined;
  const terminal = typeof verified === "object" ? `${verified.kind}:${(verified as { reason?: string }).reason ?? ""}` : verified ?? "none";
  return { attested: store.historyProved(snapshot), attempt: row?.attempt === s.attempt, terminal };
}

// STAND-IN: the witness refuses its reads and the attestation is withheld, so no proof about the log survives the loss.
const loseProof = (s: Staged) => () => { s.f.placementAuthority.witness.refuseReads = true; s.f.withholdHistory(); };
const restoreProof = (s: Staged) => { s.f.placementAuthority.witness.refuseReads = false; s.f.restoreHistory(); };

// The exact cleanup record of the attempt, appended by the fixture through the shipped append function with the arguments recovery used to pass
// (kind cleanup, this epoch, the attempt as reference, the registration row, the history whose last point is the abort terminal), proof present.
// STAND-IN: the cleanup is appended by the fixture through the shipped append function, standing for one an earlier revision's recovery dispatched.
export async function landCleanupByFixture(f: Fixture, attempt: string) {
  const bound = await openRequestLog({ ...f.openOptions, ...f.inspector });
  const history = await readRequestLog(bound), head = history.snapshot!.head;
  const row = Object.values(head.registrations).find(candidate => candidate.attempt === attempt);
  assert(row?.terminal, "read from the broker: the attempt has its abort terminal before the cleanup");
  assert.equal(await appendRequestLog(bound, history, head, { kind: "cleanup", epoch: bound.epoch, ref: attempt }, undefined, row), "landed");
}

// The abort terminal lands, its acknowledgement is lost and every proof is gone: the two later calls each make no publish attempt of any kind
// (counted at the writer's request) and leave no new stored record and no retire entry. The losing call is the setup; its attempts are only reported.
async function lostWithoutProof(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const s = await staged(broker, account);
  try {
    const loss = await recoverLosing(s, "terminal", loseProof(s));
    const first = await recoverCounted(s), second = await recoverCounted(s);
    const owed = required(s, ["recovery", "terminal"], "owed", [], s.controls.length);
    const observed = { loss, first, second };
    // The losing call is the setup: its attempts are reported and not required.
    assert.deepEqual(observed, { loss: { lost: 1, ...owed, attempts: loss.attempts }, first: { ...owed, attempts: {} }, second: { ...owed, attempts: {} } },
      say(observed));
  } finally { await s.f.close(); }
}

// The same loss, then the proof returns: the landed terminal is verified as the reserved pair of the recovery marker (read from the broker)
// and neither later call makes any publish attempt: recovery initiates no cleanup, so the debt stays owed and every control stays held.
async function lostWithProof(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const s = await staged(broker, account);
  try {
    const loss = await recoverLosing(s, "terminal", loseProof(s));
    restoreProof(s);
    const proof = { ...await proofNow(s), pair: await reservedPair(s.f, s.base + 1, s.key, s.attempt, { marker: "recovery", terminal: "terminal" }) };
    const first = await recoverCounted(s), second = await recoverCounted(s);
    const owed = required(s, ["recovery", "terminal"], "owed", [], s.controls.length);
    const observed = { loss, proof, first, second };
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.deepEqual(observed, { loss: { lost: 1, ...owed, attempts: loss.attempts },
      proof: { attested: true, attempt: true, terminal: "stop:A", pair: { adjacent: true, idMatches: true, digestMatches: true, predecessorIsMarker: true } },
      first: { ...owed, attempts: {} }, second: { ...owed, attempts: {} } }, say(observed));
  } finally { await s.f.close(); }
}

// The recovery marker lands, its acknowledgement is lost, and no drain certificate exists: the fixture supplies the attestation and the lost owner only.
// The two later calls make no publish attempt (counted at the writer's request) and retire nothing; the losing call is the setup.
async function markerOnly(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const s = await staged(broker, account);
  try {
    const loss = await recoverLosing(s, "recovery", () => undefined);
    const proof = await proofNow(s);
    const first = await recoverCounted(s), second = await recoverCounted(s);
    const owed = required(s, ["recovery"], "owed", [], s.controls.length);
    const observed = { loss, proof, first, second };
    assert.deepEqual(observed, { loss: { lost: 1, ...owed, attempts: loss.attempts }, proof: { attested: true, attempt: true, terminal: "none" },
      first: { ...owed, attempts: {} }, second: { ...owed, attempts: {} } }, say(observed));
  } finally { await s.f.close(); }
}

// The fixture's hook would withhold the attestation at the acceptance of a cleanup record, after the abort terminal landed. Recovery reaches no such
// acceptance, so the hook never fires; after the attestation is withheld and restored around the calls, recovery is called again and stays owed.
async function lostBeforeCleanup(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const s = await staged(broker, account);
  try {
    let atCleanup: string[] | undefined;
    s.f.placementAuthority.beforeAccept = async cut => {
      if (cut.kind !== "cleanup") return;
      atCleanup = await logOf(s);
      s.f.withholdHistory();
    };
    const first = await recoverOnce(s).finally(() => { s.f.placementAuthority.beforeAccept = undefined; });
    s.f.restoreHistory();
    const second = await recoverOnce(s), third = await recoverOnce(s);
    const owed = required(s, ["recovery", "terminal"], "owed", [], s.controls.length);
    const observed = { atCleanup, first, second, third };
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.deepEqual(observed, { atCleanup: undefined, first: owed, second: owed, third: owed }, say(observed));
  } finally { await s.f.close(); }
}

// The cleanup records of the attempt, read from the broker: how many there are, whether the one that exists sits right after the attempt's abort
// terminal, and whether its expected-last-message-id header names that terminal record's native id.
async function cleanupRecord(s: Staged) {
  const entries = (await retained(s.f, s.base + 1)).map(message => ({ message, parts: message.header?.get(eventHeader)?.split(":") ?? [] }));
  const cleanups = entries.filter(entry => entry.parts[0] === "cleanup" && entry.parts[2] === s.attempt);
  const terminal = entries.find(entry => entry.parts[0] === "terminal" && entry.parts[2] === s.attempt)?.message;
  const cleanup = cleanups[0]?.message;
  return { count: cleanups.length,
    afterTerminal: !!cleanup && !!terminal && cleanup.seq === terminal.seq + 1,
    predecessorIsTerminal: !!cleanup && !!terminal && cleanup.header?.get("Nats-Expected-Last-Msg-Id") === terminal.header?.get("Nats-Msg-Id") };
}

// POSITIVE CONTROL. Recovery lands the abort terminal and owes the cleanup; the fixture then appends the exact cleanup record through the shipped append
// function. Setup A: the next recovery reconciles from the stored record, makes no publish attempt of any kind, and leaves exactly one cleanup record;
// the controls are retired by the duties recovery checks itself, and the call after it does nothing. Setup B: the same stored cleanup, but the witness
// refuses its reads before the retry, so continuity is not proved and the retry stays owed with nothing retired.
// STAND-IN: the stored cleanup is the fixture's append, the attempt counter and the witness's refusal switch.
async function storedCleanup(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const closed = ["recovery", "terminal", "cleanup"], exact = { count: 1, afterTerminal: true, predecessorIsTerminal: true };
  const a = await staged(broker, account);
  try {
    const first = await recoverCounted(a);
    assert.deepEqual(await cleanupRecord(a), { count: 0, afterTerminal: false, predecessorIsTerminal: false }, say(first));
    await landCleanupByFixture(a.f, a.attempt);
    const cleanup = await cleanupRecord(a);
    const retry = await recoverCounted(a), again = await recoverCounted(a), after = await cleanupRecord(a);
    const observed = { first, cleanup, retry, again, after };
    console.log(`OBSERVED L5: ${JSON.stringify({ firstAnswer: first.answer, firstRetired: first.retired, retryAnswer: retry.answer, retryAttempts: retry.attempts, retryRetired: retry.retired, retryHeld: retry.held })}`);
    assert.deepEqual(cleanup, exact, say(observed));
    assert.deepEqual({ answer: first.answer, retired: first.retired, held: first.held, attempts: first.attempts.cleanup ?? 0 }, { answer: "owed", retired: [], held: a.controls.length, attempts: 0 }, say(observed));
    assert.deepEqual(retry.attempts, {}, say(observed));
    const { attempts: retryAttempts, ...retryRound } = retry, { attempts: againAttempts, ...againRound } = again;
    assert.deepEqual(retryRound, required(a, closed, "reconciled", a.controls.map(label), 0), say(observed));
    assert.deepEqual([againRound, againAttempts], [required(a, closed, "reconciled", [], 0), {}], say(observed));
    assert.deepEqual(after, exact, say(observed));
  } finally { await a.f.close(); }
  const b = await staged(broker, account);
  try {
    await recoverCounted(b);
    await landCleanupByFixture(b.f, b.attempt);
    b.f.placementAuthority.witness.refuseReads = true;
    let retry;
    try { retry = await recoverCounted(b); } finally { b.f.placementAuthority.witness.refuseReads = false; }
    const observed = { retry };
    assert.equal(retry.answer, "owed", say(observed));
    assert.deepEqual(retry.attempts, {}, say(observed));
    assert.deepEqual(retry.retired, [], say(observed));
    assert.deepEqual(retry.logged, closed, say(observed));
    assert.equal(retry.held, b.controls.length, say(observed));
    assert.deepEqual(await cleanupRecord(b), exact, say(observed));
  } finally { b.f.placementAuthority.witness.refuseReads = false; await b.f.close(); }
}

// A healthy retry: the proof is present through the preflight, the abort terminal lands, and the recovery call reaches the cleanup record.
// STAND-IN: the fixture controls the window between the pre-dispatch read and the broker's acceptance; the proof's change in that window is the fixture's, not a real authority's.
// The wrapper withdraws the proof before it forwards a cleanup record to the broker and returns the broker's answer unchanged; the witness wrapper only counts `begin`.
async function recoverWithdrawingAtCleanup(s: Staged) {
  const nc = s.f.writer.nc, request = nc.request, witness = s.f.placementAuthority.witness, begin = witness.begin;
  let withdrawn = 0;
  const begun: number[] = [];
  witness.begin = function(previous, point) { begun.push(point.seq); return begin.call(this, previous, point); };
  nc.request = async function(subject, data, options) {
    if (subject === s.f.subject && options?.headers?.get(eventHeader)?.startsWith("cleanup:")) {
      withdrawn++;
      loseProof(s)();
    }
    return request.call(this, subject, data, options);
  };
  try {
    const round = await recoverCounted(s);
    return { withdrawn, begun, ...round };
  } finally { nc.request = request; witness.begin = begin; restoreProof(s); }
}

// With no supported acceptance-bound proof, a recovery that has landed the abort terminal initiates no cleanup append: no attempt of kind cleanup,
// no cleanup record in the stream, the answer owed, no retire entry, no witness intent for a cleanup position, and the controls the attempt holds stay held.
async function noNewCleanup(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const s = await staged(broker, account);
  try {
    assert.deepEqual(await logOf(s), [], "read from the broker: no record of the attempt before the call");
    const call = await recoverWithdrawingAtCleanup(s);
    const stored = await cleanupRecord(s);
    const cleanupAttempts = call.attempts.cleanup ?? 0;
    const observed = { call, stored };
    console.log(`OBSERVED U1: attempts ${JSON.stringify(call.attempts)}, cleanup stored ${stored.count > 0 ? "yes" : "no"}, answer ${call.answer}, retire entries ${JSON.stringify(call.retired)}`
      + (stored.count > 0 ? "; stored after the fixture withdrew the proof before the broker's acceptance (fixture-controlled)" : ""));
    assert.equal(cleanupAttempts, 0, say(observed));
    assert.equal(stored.count, 0, say(observed));
    assert.deepEqual(call.begun.filter(seq => seq === s.base + 3), [], say(observed));
    const owed = required(s, ["recovery", "terminal"], "owed", [], s.controls.length);
    const { attempts, begun, withdrawn, ...round } = call;
    assert.deepEqual(round, owed, say(observed));
    assert.equal(attempts.save ?? 0, 0, say(observed));
    assert.equal(begun.length, 2, say(observed));
    assert.equal(withdrawn, 0, say(observed));
  } finally { await s.f.close(); }
}

export const joinedLostAckCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["L1 a lost acknowledgement without proof stays owed", () => lostWithoutProof(broker, account)],
  ["L2 a lost acknowledgement with a verified landed terminal is verified and leaves the cleanup owed", () => lostWithProof(broker, account)],
  ["L3 a marker without a terminal and without sufficient proof stays owed", () => markerOnly(broker, account)],
  ["F1 proof lost between the abort terminal and cleanup leaves the cleanup undone", () => lostBeforeCleanup(broker, account)],
  ["L5 a cleanup already stored (appended by the fixture) is reconciled from the exact stored record and never sent again", () => storedCleanup(broker, account)],
  ["U1 with no supported acceptance-bound proof, recovery initiates no new cleanup append: debt stays owed and slots stay held", () => noNewCleanup(broker, account)],
] as const;
