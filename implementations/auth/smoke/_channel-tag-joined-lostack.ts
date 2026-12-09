import assert from "node:assert/strict";
import type { DecisionCut } from "../src/channel-tag-gates.js";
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
    const round = await recoverOnce(s);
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

// The abort terminal lands, its acknowledgement is lost and every proof is gone: nothing may be appended, retired or answered as settled.
async function lostWithoutProof(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const s = await staged(broker, account);
  try {
    const loss = await recoverLosing(s, "terminal", loseProof(s));
    const first = await recoverOnce(s), second = await recoverOnce(s);
    const owed = required(s, ["recovery", "terminal"], "owed", [], s.controls.length);
    const observed = { loss, first, second };
    assert.deepEqual(observed, { loss: { lost: 1, ...owed }, first: owed, second: owed }, say(observed));
  } finally { await s.f.close(); }
}

// The same loss, then the proof returns: the landed terminal is verified for this attempt and recovery settles it without a second record.
async function lostWithProof(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const s = await staged(broker, account);
  try {
    const loss = await recoverLosing(s, "terminal", loseProof(s));
    restoreProof(s);
    const proof = await proofNow(s);
    const first = await recoverOnce(s), second = await recoverOnce(s);
    const closed = required(s, ["recovery", "terminal", "cleanup"], "reconciled", [], 0);
    const observed = { loss, proof, first, second };
    assert.deepEqual(observed, { loss: { lost: 1, ...required(s, ["recovery", "terminal"], "owed", [], s.controls.length) },
      proof: { attested: true, attempt: true, terminal: "stop:A" },
      first: { ...closed, retired: s.controls.map(label) }, second: closed }, say(observed));
  } finally { await s.f.close(); }
}

// The recovery marker lands, its acknowledgement is lost, and no drain certificate exists: the fixture supplies the attestation and the lost owner only.
async function markerOnly(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const s = await staged(broker, account);
  try {
    const loss = await recoverLosing(s, "recovery", () => undefined);
    const proof = await proofNow(s);
    const first = await recoverOnce(s), second = await recoverOnce(s);
    const owed = required(s, ["recovery"], "owed", [], s.controls.length);
    const observed = { loss, proof, first, second };
    assert.deepEqual(observed, { loss: { lost: 1, ...owed }, proof: { attested: true, attempt: true, terminal: "none" }, first: owed, second: owed },
      say(observed));
  } finally { await s.f.close(); }
}

// The attestation is withheld by the fixture's own hook that fires inside the one recovery call, after the abort terminal landed and before
// the cleanup record is appended. Then it is restored and recovery is called again.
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
    const closed = required(s, ["recovery", "terminal", "cleanup"], "reconciled", [], 0);
    const observed = { atCleanup, first, second, third };
    assert.deepEqual(observed, { atCleanup: ["recovery", "terminal"],
      first: required(s, ["recovery", "terminal"], "owed", [], s.controls.length),
      second: { ...closed, retired: s.controls.map(label) }, third: closed }, say(observed));
  } finally { await s.f.close(); }
}

export const joinedLostAckCells = (broker: HostedAuthFixture, account: HostedAuthAccount) => [
  ["L1 a lost acknowledgement without proof stays owed", () => lostWithoutProof(broker, account)],
  ["L2 a lost acknowledgement with a verified landed terminal reconciles once", () => lostWithProof(broker, account)],
  ["L3 a marker without a terminal and without sufficient proof stays owed", () => markerOnly(broker, account)],
  ["F1 proof lost between the abort terminal and cleanup leaves the cleanup undone", () => lostBeforeCleanup(broker, account)],
] as const;
