/**
 * Held turns (SPEC 13.23.3, proposed; Manager revision 67): a Session turn that carries attachments
 * does not run until its seat can read every attachment.
 *
 * Drives the real `admit-turn` and `release-turn` handlers of `managerServiceDefs()` in process, with
 * no broker. Each seat is the real command lane and the real seat admission ledger, joined to the
 * Manager by an in-memory admission channel that copies each frame. The seat's reads and cancels of
 * its attempts are a fixture: an attempt is readable once the owner presented a statement that
 * verifies against the Manager's key and names that seat. The 15-minute end runs on the seat
 * admission's injected clock, which this suite moves by hand.
 *
 * Run: pnpm smoke:manager-held-turns
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  ARTIFACTS_ATTESTER_ABSENT_DETAIL, DEV_OWNER, EpEnvelopeError, TURN_ATTEMPTS_UNREADABLE_DETAIL, TURN_HELD_MS, nativeNkeySigner, newIdentity,
  principalKey, turnDigestOf, verifyArtifactSignature,
  type ArtifactAttemptEnd, type ArtifactTurnAdmitStatement, type EpCaller, type EpCommandDef, type EpPrincipalServeContext, type EpServeContext,
  type SignerAnchor, type TurnAdmissionPort,
} from "@cotal-ai/core";
import { createCommandLane, type CommandDispatcher, type CommandLane } from "../../../extensions/connector-core/src/agent-commands.js";
import { createSeatAdmission, type AdmissionClock, type SeatAdmission } from "../../../extensions/connector-core/src/turn-admission.js";
import { Manager } from "../src/manager.js";
import { MANAGER_CONTRACTS, managerClusterDocument } from "../src/manager-service-contract.js";
import type { CommandDispatchDeps } from "../src/command-dispatch.js";
import type { ManagedAgent } from "../src/seat-types.js";
import type { TurnAdmitSigner } from "../src/turn-admission.js";

const { check, finish } = createSuite();

// --- The served contract -------------------------------------------------------------------------
const document = managerClusterDocument();
const row = (name: string) => document.commands.find((c) => c.name === name) as { name: string; capability?: string; targeted?: boolean; modes?: string[] } | undefined;
const admitRow = row("admit-turn"), releaseRow = row("release-turn");
check("contract: the Manager cluster is at revision 67 and serves admit-turn and release-turn, targeted, in owner mode, under manager.lifecycle",
  document.revision === 67 && [admitRow, releaseRow].every((r) => r?.capability === "manager.lifecycle" && r.targeted === true && JSON.stringify(r.modes) === JSON.stringify(["owner"])),
  { revision: document.revision, admitRow, releaseRow });

const admitContract = MANAGER_CONTRACTS["admit-turn"]!;
const releaseContract = MANAGER_CONTRACTS["release-turn"]!;
const att = (seat: string, n: number) => `${seat}${n}`.padEnd(22, "x").slice(0, 22);
const ids = (n: number) => Array.from({ length: n }, (_, i) => att("bound", i));
check("contract: admit-turn takes 1 to 16 distinct attempt ids, and refuses none, a 17th and a repeated id",
  admitContract.input.validate({ requestId: "request-contract-01", text: "read it", attempts: ids(1) }) === true
  && admitContract.input.validate({ requestId: "request-contract-01", text: "read it", attempts: ids(16) }) === true
  && admitContract.input.validate({ requestId: "request-contract-01", text: "read it", attempts: [] }) === false
  && admitContract.input.validate({ requestId: "request-contract-01", text: "read it", attempts: ids(17) }) === false
  && admitContract.input.validate({ requestId: "request-contract-01", text: "read it", attempts: [ids(1)[0], ids(1)[0]] }) === false);
check("contract: a requestId is 16 to 64 characters of [A-Za-z0-9_-] on both commands",
  releaseContract.input.validate({ requestId: "short" }) === false && releaseContract.input.validate({ requestId: "request/with/slash" }) === false
  && releaseContract.input.validate({ requestId: "request-contract-01" }) === true
  && admitContract.input.validate({ requestId: "x".repeat(65), text: "t", attempts: ids(1) }) === false);

// --- The Manager, its key and its seats -------------------------------------------------------------
const root = mkdtempSync(join(tmpdir(), "cotal-held-turns-"));
const manager = new Manager({ space: "held-turns", runtime: "pty", workspaceRoot: root });
const defs = (manager as unknown as { managerServiceDefs(): EpCommandDef[] }).managerServiceDefs();
const admitDef = defs.find((d) => d.command === "admit-turn");
const releaseDef = defs.find((d) => d.command === "release-turn");
if (!admitDef || !releaseDef) throw new Error("fixture: admit-turn or release-turn is missing from the Manager's service definitions");
const agents = (manager as unknown as { agents: Map<string, ManagedAgent> }).agents;
const dispatchDeps = (manager as unknown as { commandDispatch: { deps: CommandDispatchDeps } }).commandDispatch.deps;

const key = newIdentity();
const keyPair = nativeNkeySigner(new TextEncoder().encode(key.seed));
const signer: TurnAdmitSigner = { keyId: "held-turns-manager-key", host: { id: "held-turns-host", instanceId: "held-turns-manager", epoch: 1 }, sign: (input) => keyPair.sign(input) };
let signerNow: TurnAdmitSigner | undefined = signer;
dispatchDeps.turnAdmitSigner = () => signerNow;
const anchor = { keyId: signer.keyId, publicKey: key.id } as unknown as SignerAnchor;

const alice = (uid: string): EpCaller => ({ owner: DEV_OWNER, actor: "alice", uid });
const aliceA = alice("a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1");

/** A clock this suite moves by hand. */
function manualClock(): AdmissionClock & { advance(ms: number): void } {
  let now = 0;
  const timers: { at: number; fn: () => void; done: boolean }[] = [];
  return {
    after(ms, fn) {
      const timer = { at: now + ms, fn, done: false };
      timers.push(timer);
      return () => { timer.done = true; };
    },
    advance(ms) {
      now += ms;
      for (const timer of timers) if (!timer.done && timer.at <= now) { timer.done = true; timer.fn(); }
    },
  };
}

interface Seat {
  readonly name: string;
  readonly end: ArtifactAttemptEnd;
  readonly runtimeId: string;
  readonly lane: CommandLane;
  readonly admission: SeatAdmission;
  readonly clock: ReturnType<typeof manualClock>;
  readonly ran: string[];
  readonly cancelled: string[];
  readonly accepted: Set<string>;
  failReads: boolean;
}

/** One managed seat: a real lane and ledger behind an in-memory admission channel. `channel: false`
 *  makes a seat whose runtime has no admission channel. */
function seat(name: string, opts: { channel?: boolean } = {}): Seat {
  const ran: string[] = [];
  const dispatcher: CommandDispatcher = { targets: new Set(), list: async () => [], dispatch: async () => {}, turn: async (turn) => { ran.push(turn.text); } };
  const lane = createCommandLane(dispatcher, () => {});
  const clock = manualClock();
  const runtimeId = `rt-${name}`;
  const s = {
    name, runtimeId, lane, clock, ran, cancelled: [] as string[], accepted: new Set<string>(), failReads: false,
    end: { owner: DEV_OWNER, actor: `seat_${name}`, lifecycleUid: `${name}`.padEnd(32, "0").slice(0, 32) },
  } as Omit<Seat, "admission"> & { admission?: SeatAdmission };
  s.admission = createSeatAdmission({
    lane, runtimeId, clock,
    attempts: {
      readable: async (attemptId) => {
        if (s.failReads) throw new Error("the artifacts endpoint did not answer");
        return s.accepted.has(attemptId);
      },
      cancel: async (attemptId) => { s.cancelled.push(attemptId); },
    },
  });
  const admission = s.admission;
  const port: TurnAdmissionPort = { runtimeId, exchange: async (frame) => structuredClone(await admission.handle(structuredClone(frame))) };
  agents.set(name, {
    name, id: s.end.actor, lifecycleUid: s.end.lifecycleUid, agent: "fake", startedAt: 0,
    spawner: principalKey(DEV_OWNER, "alice").key,
    ...(opts.channel === false ? {} : { admission: port }),
  } as unknown as ManagedAgent);
  return s as Seat;
}

const context = (command: string, target: Seat, args: Record<string, unknown>, caller: EpCaller): EpServeContext => ({
  identity: { endpoint: "manager", instanceId: "held-turns-manager", epoch: 1 },
  subject: { plane: "request", route: "one", endpoint: "manager", command, target: { mode: "owner", owner: target.end.owner }, caller, nonce: "00112233445566778899aabbccddeeff" },
  request: { v: 1, id: "00112233445566778899aabbccddeeff", args, target: { ...target.end } },
} as unknown as EpServeContext);

type Outcome = { ok: true; value: unknown } | { ok: false; error: EpEnvelopeError };
async function call(def: EpCommandDef, command: string, target: Seat, args: Record<string, unknown>, caller: EpCaller): Promise<Outcome> {
  try {
    return { ok: true, value: await def.handler(context(command, target, args, caller)) };
  } catch (e) {
    if (!(e instanceof EpEnvelopeError)) throw e;
    return { ok: false, error: e };
  }
}
const admit = (target: Seat, args: { requestId: string; text: string; attempts: string[] }, caller = aliceA) => call(admitDef, "admit-turn", target, args, caller);
const release = (target: Seat, requestId: string, caller = aliceA) => call(releaseDef, "release-turn", target, { requestId }, caller);
const refusal = (o: Outcome, code: string, outcome = "not-executed") => !o.ok && o.error.code === code && o.error.outcome === outcome;
const shown = (o: Outcome) => (o.ok ? o.value : { code: o.error.code, outcome: o.error.outcome, message: o.error.message, details: o.error.details });

/** The state the seat's own `command-state` answers for `id`. */
function stateOf(target: Seat, id: string): string | undefined {
  const handler = target.lane.handlers.find((h) => h.command === "command-state")!.handler;
  return ((handler({ request: { args: { id } } } as unknown as EpPrincipalServeContext)) as { state: { kind: string } }).state.kind;
}
function cancelTurn(target: Seat, id: string): string | undefined {
  const handler = target.lane.handlers.find((h) => h.command === "command-cancel")!.handler;
  return ((handler({ request: { args: { id } } } as unknown as EpPrincipalServeContext)) as { state: { kind: string } }).state.kind;
}

/** The owner presents a statement: the fixture accepts it only when it verifies against the
 *  Manager's key and names this seat's lifecycle and process. */
function present(target: Seat, statement: ArtifactTurnAdmitStatement): boolean {
  try {
    verifyArtifactSignature(statement as unknown as Record<string, unknown>, anchor);
  } catch {
    return false;
  }
  if (JSON.stringify(statement.to) !== JSON.stringify(target.end) || statement.runtimeId !== target.runtimeId) return false;
  target.accepted.add(statement.attemptId);
  return true;
}

// --- C51 (1): held until release ------------------------------------------------------------------
{
  const s = seat("held");
  const attempts = [att("held", 1), att("held", 2)];
  const args = { requestId: "request-held-0001", text: "read the two diagrams", attempts };
  const first = await admit(s, args);
  const out = first.ok ? first.value as { id: string; statements: ArtifactTurnAdmitStatement[] } : undefined;
  check("held: admit-turn answers the turn's id and one signed turn-admit statement per attempt, in attempts order, and the output validates",
    !!out && admitContract.output.validate(out) === true && out.statements.length === 2
    && out.statements.every((st, i) => st.attemptId === attempts[i] && st.turnId === out.id && st.runtimeId === s.runtimeId
      && st.turnDigest === turnDigestOf({ text: args.text, attempts }) && JSON.stringify(st.from) === JSON.stringify({ owner: DEV_OWNER, actor: "alice", lifecycleUid: aliceA.uid })),
    shown(first));
  const id = out?.id ?? "";
  const take = await s.lane.dispatchNext();
  check("held: command-state reports the turn held, and the connector's take finds nothing to run",
    stateOf(s, id) === "held" && take === "empty" && s.ran.length === 0, { state: stateOf(s, id), take, ran: s.ran });
  const repeat = await admit(s, args);
  check("held: a repeat of admit-turn with the same requestId answers the same id and statements and holds no second turn",
    repeat.ok && JSON.stringify(repeat.value) === JSON.stringify(out) && s.admission.size === 1, shown(repeat));
  const conflict = await admit(s, { ...args, text: "another turn" });
  check("held: a repeat with the same requestId and other text is refused conflict, not-executed", refusal(conflict, "conflict"), shown(conflict));
  s.clock.advance(TURN_HELD_MS - 60_000);
  const presented = out?.statements.every((st) => present(s, st)) ?? false;
  const released = await release(s, args.requestId);
  const ranAfter = await s.lane.dispatchNext();
  check("held: after a wait, the owner presents every statement and release-turn answers the id; the turn becomes queued and then runs",
    presented && released.ok && releaseContract.output.validate(released.value) === true && (released.value as { id: string }).id === id
    && ranAfter === "dispatched" && JSON.stringify(s.ran) === JSON.stringify([args.text]) && s.cancelled.length === 0,
    { released: shown(released), ranAfter, ran: s.ran, cancelled: s.cancelled });
  const again = await release(s, args.requestId);
  check("held: a repeat of release-turn answers the recorded id, and the seat's ledger let the settled entry go",
    again.ok && (again.value as { id: string }).id === id && s.admission.size === 0, { again: shown(again), size: s.admission.size });
  const missing = await release(s, "request-never-given-01");
  check("held, refusal: release-turn naming no admit-turn of this caller to this seat is not-found, not-executed", refusal(missing, "not-found"), shown(missing));
  const mallory = await admit(s, { requestId: "request-mallory-001", text: "t", attempts: [att("mal", 1)] }, { owner: DEV_OWNER, actor: "mallory", uid: "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2" });
  check("held, refusal: a caller this seat does not answer to is permission-denied, not-executed, and nothing reaches the seat",
    refusal(mallory, "permission-denied") && s.admission.size === 0, shown(mallory));
}
{
  const bare = seat("bare", { channel: false });
  const none = await admit(bare, { requestId: "request-bare-00001", text: "t", attempts: [att("bare", 1)] });
  check("held, refusal: a seat with no admission channel is unimplemented, not-executed", refusal(none, "unimplemented"), shown(none));
  const s = seat("nokey");
  signerNow = undefined;
  const nokey = await admit(s, { requestId: "request-nokey-0001", text: "t", attempts: [att("nokey", 1)] });
  signerNow = signer;
  check("held, refusal: a Manager that holds no turn-admit key refuses failed-precondition, not-executed, with the attester-absent detail, before the seat holds anything",
    refusal(nokey, "failed-precondition") && !nokey.ok && nokey.error.details?.[0]?.kind === ARTIFACTS_ATTESTER_ABSENT_DETAIL && s.admission.size === 0, shown(nokey));
}

// --- C51 (2): a release with an attempt the seat cannot read ---------------------------------------
{
  const s = seat("unread");
  const attempts = [att("unread", 1), att("unread", 2)];
  const first = await admit(s, { requestId: "request-unread-001", text: "read both", attempts });
  const out = first.ok ? first.value as { id: string; statements: ArtifactTurnAdmitStatement[] } : undefined;
  present(s, out!.statements[0]!);
  s.failReads = true;
  const lost = await release(s, "request-unread-001");
  s.failReads = false;
  check("unreadable: a read that does not complete answers unavailable, not-executed, keeps the turn held and cancels nothing",
    refusal(lost, "unavailable") && stateOf(s, out!.id) === "held" && s.cancelled.length === 0, shown(lost));
  const refused = await release(s, "request-unread-001");
  check("unreadable: with one statement never presented, release-turn answers failed-precondition, not-executed, naming that attempt",
    refusal(refused, "failed-precondition") && !refused.ok && refused.error.details?.[0]?.kind === TURN_ATTEMPTS_UNREADABLE_DETAIL
    && JSON.stringify(refused.error.details?.[0]?.attemptIds) === JSON.stringify([attempts[1]]) && refused.error.message.includes(attempts[1]!),
    shown(refused));
  const take = await s.lane.dispatchNext();
  check("unreadable: the turn ends refused, never runs, and the seat cancels both of its attempts as their to",
    stateOf(s, out!.id) === "refused" && take === "empty" && s.ran.length === 0 && JSON.stringify([...s.cancelled].sort()) === JSON.stringify([...attempts].sort()),
    { state: stateOf(s, out!.id), take, ran: s.ran, cancelled: s.cancelled });
  const repeat = await release(s, "request-unread-001");
  check("unreadable: a repeat of release-turn answers the same refusal", refusal(repeat, "failed-precondition") && !repeat.ok && !refused.ok && repeat.error.message === refused.error.message, shown(repeat));
  const cancelSeat = seat("cancel");
  const held = await admit(cancelSeat, { requestId: "request-cancel-001", text: "t", attempts: [att("cancel", 1)] });
  const heldId = held.ok ? (held.value as { id: string }).id : "";
  const cancelled = cancelTurn(cancelSeat, heldId);
  const afterCancel = await release(cancelSeat, "request-cancel-001");
  check("unreadable: command-cancel of a held turn answers cancelled and cancels its attempt; release-turn then answers failed-precondition, never released",
    cancelled === "cancelled" && JSON.stringify(cancelSeat.cancelled) === JSON.stringify([att("cancel", 1)]) && refusal(afterCancel, "failed-precondition")
    && !afterCancel.ok && /never released; it was cancelled/.test(afterCancel.error.message), shown(afterCancel));
}

// --- C51 (3): the 15-minute end ---------------------------------------------------------------------
{
  const s = seat("late");
  const attempts = [att("late", 1)];
  const first = await admit(s, { requestId: "request-late-00001", text: "late turn", attempts });
  const out = first.ok ? first.value as { id: string; statements: ArtifactTurnAdmitStatement[] } : undefined;
  s.clock.advance(TURN_HELD_MS - 1);
  const before = stateOf(s, out!.id);
  s.clock.advance(1);
  check("15 minutes: one millisecond before the end the turn is held; at 15 minutes it ends refused, not released, and its attempt is cancelled",
    before === "held" && stateOf(s, out!.id) === "refused" && JSON.stringify(s.cancelled) === JSON.stringify(attempts), { before, after: stateOf(s, out!.id), cancelled: s.cancelled });
  for (const st of out!.statements) present(s, st);
  const late = await release(s, "request-late-00001");
  const take = await s.lane.dispatchNext();
  check("15 minutes: a release after the end answers failed-precondition, not-executed, never released, and the turn does not run",
    refusal(late, "failed-precondition") && !late.ok && /never released; it ended refused: not released/.test(late.error.message) && take === "empty" && s.ran.length === 0, shown(late));
  const control = seat("intime");
  const held = await admit(control, { requestId: "request-intime-001", text: "in time", attempts: [att("intime", 1)] });
  const heldOut = held.ok ? held.value as { id: string; statements: ArtifactTurnAdmitStatement[] } : undefined;
  control.clock.advance(TURN_HELD_MS - 60_000);
  for (const st of heldOut!.statements) present(control, st);
  const inTime = await release(control, "request-intime-001");
  control.clock.advance(120_000);
  const ran = await control.lane.dispatchNext();
  check("15 minutes, control: a turn released at 14 minutes is not ended when 15 pass, and runs",
    inTime.ok && ran === "dispatched" && JSON.stringify(control.ran) === JSON.stringify(["in time"]) && control.cancelled.length === 0,
    { inTime: shown(inTime), ran, cancelled: control.cancelled });
}

// --- C51 (4): two lifecycles that share one requestId -----------------------------------------------
{
  const s = seat("pair");
  const aliceB = alice("c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3");
  const requestId = "request-shared-0001";
  const fromA = await admit(s, { requestId, text: "from lifecycle A", attempts: [att("pairA", 1)] }, aliceA);
  const fromB = await admit(s, { requestId, text: "from lifecycle B", attempts: [att("pairB", 1)] }, aliceB);
  const idA = fromA.ok ? (fromA.value as { id: string }).id : "a", idB = fromB.ok ? (fromB.value as { id: string }).id : "b";
  check("two lifecycles: the same requestId from two lifecycles of the owner makes two ledger entries and two held turns",
    fromA.ok && fromB.ok && idA !== idB && s.admission.size === 2 && stateOf(s, idA) === "held" && stateOf(s, idB) === "held",
    { fromA: shown(fromA), fromB: shown(fromB), size: s.admission.size });
  for (const st of (fromA.ok ? (fromA.value as { statements: ArtifactTurnAdmitStatement[] }).statements : [])) present(s, st);
  const releasedA = await release(s, requestId, aliceA);
  check("two lifecycles: releasing lifecycle A's operation releases only its turn; B's stays held",
    releasedA.ok && (releasedA.value as { id: string }).id === idA && stateOf(s, idA) === "queued" && stateOf(s, idB) === "held", shown(releasedA));
  const third = await release(s, requestId, alice("d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4"));
  check("two lifecycles, refusal: a third lifecycle naming the same requestId reaches neither operation and is not-found, not-executed",
    refusal(third, "not-found") && stateOf(s, idB) === "held", shown(third));
}

// --- The bound of 8 -----------------------------------------------------------------------------------
{
  const s = seat("bound");
  let held = 0;
  for (let i = 0; i < 8; i++) if ((await admit(s, { requestId: `request-bound-${String(i).padStart(4, "0")}`, text: `turn ${i}`, attempts: [att("bnd", i)] })).ok) held++;
  const ninth = await admit(s, { requestId: "request-bound-0008", text: "turn 8", attempts: [att("bnd", 8)] });
  check("bound: held turns count toward the queue's bound of 8; the ninth admit-turn is resource-exhausted, not-executed",
    held === 8 && refusal(ninth, "resource-exhausted") && (await s.lane.dispatchNext()) === "empty", shown(ninth));
}

finish();
