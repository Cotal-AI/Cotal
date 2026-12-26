/** The seat hold behind `daemon-retain-stop`. A retaining probe asks every hosted Manager to hold new lifecycle work
 *  (`hold-service`), each under its own attempt; every path that gives the handoff back aborts those attempts, and a
 *  verified commit leaves them in place for the next service, whose adoption releases them. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as admission from "../daemon/manager-admission.js";
import { GenerationRefusalError, parseGenerationRefusalReason } from "../daemon/manager-children.js";
import { generationRetries } from "../daemon/generation-retry.js";
import type { ManagerChild, ManagerUnit } from "../daemon/manager-unit.js";
import { abortMoveHold, settleAdoptedExit } from "../daemon/manager-adoption.js";
import { decodeExternalFrame } from "../daemon/manager-supervisor.js";
import { createHostedManagers, type Live } from "../daemon/manager.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { processBirth } from "../daemon/lifetime.js";
import { openVerified, readLine } from "../daemon/client.js";
import type { DaemonResponse, DaemonStatus } from "../daemon/protocol.js";
import { createRetainStop } from "../daemon/retain-stop.js";
import { serveDaemon, type DaemonRequestWorker } from "../daemon/server.js";
import { parentGenerationHandler } from "../../implementations/manager/src/parent-generation.js";
import { Manager } from "../../implementations/manager/src/manager.js";
import { createSuite } from "./sentinel.mjs";

const { check, finish } = createSuite();

type Child = { readonly name: string };
type Call = (child: Child, attemptId: string, op: string) => Promise<unknown>;
/** The retry loop a failed abort is handed to (generationRetries' keep and settle). */
type Retries = { keep(child: Child, attemptId: string, error?: unknown): void; settle(child: Child, attemptId: string): void };
type SeatHold = (live: Map<string, Live>, attempts: Map<Child, string>, call: Call, retries?: Retries) => Promise<void>;
// Looked up by name, so each cell fails by itself while the hold does not exist yet.
const lookup = admission as unknown as Record<string, unknown>;
const holdRetainedSeats = lookup.holdRetainedSeats as SeatHold | undefined;
const releaseRetainedSeats = lookup.releaseRetainedSeats as SeatHold | undefined;

for (const exits of [false, true]) {
  const child = { connected: true } as ManagerUnit;
  const l = { child, view: { space: "kept", state: "starting", restarts: 0 }, stopping: false, failures: 0 } satisfies Live;
  const attempts = new Map<ManagerChild, string>();
  const aborts: string[] = [];
  let seatHeld = true;
  const call = async (_child: ManagerChild, attempt: string) => {
    aborts.push(attempt);
    if (aborts.length === 1) throw new Error("no reply to the first abort");
    seatHeld = false;
    return undefined;
  };
  const retries = generationRetries(attempts, call, operation => operation(), () => "kept", String, () => {});
  try {
    await abortMoveHold(l, child, attempts, retries, call, () => {});
    const attempt = attempts.get(child);
    const local = attempt !== undefined && !retries.serviceWide() && (l as Live).seatHoldUnconfirmed === true;
    if (exits) {
      const settled = settleAdoptedExit(child, attempts, retries);
      check("an adopted Manager exit clears its local attempt and seat warning", local && settled && attempts.size === 0 && !(l as Live).seatHoldUnconfirmed && !retries.serviceWide());
    } else {
      for (let i = 0; i < 80 && attempts.has(child); i++) await new Promise(resolve => setTimeout(resolve, 50));
      check("an adopted Manager is asked again and accepts seats after confirming its abort",
        local && aborts.length === 2 && aborts.every(id => id === attempt) && !seatHeld && !attempts.has(child) && !(l as Live).seatHoldUnconfirmed);
    }
  } finally { retries.close(); }
}

function hosted(...spaces: string[]) {
  const live = new Map<string, Live>();
  const children = spaces.map(space => {
    const child: Child = { name: space };
    live.set(space, { view: { space, state: "answering", restarts: 0 }, stopping: false, failures: 0, child } as unknown as Live);
    return child;
  });
  return { live, children };
}

/** A generation channel that records every frame and answers each one as `answer` says. */
function channel(answer: (child: Child, op: string) => Promise<void> = async () => {}) {
  const sent: { space: string; attemptId: string; op: string }[] = [];
  const call: Call = async (child, attemptId, op) => {
    sent.push({ space: child.name, attemptId, op });
    await answer(child, op);
    return undefined;
  };
  return { sent, call };
}

async function attempt(label: string, run: () => Promise<void>): Promise<string | undefined> {
  try { await run(); return undefined; }
  catch (error) { return error instanceof Error ? error.message : `${label}: ${String(error)}`; }
}

{
  const { live, children } = hosted("alpha", "beta");
  const { sent, call } = channel();
  const attempts = new Map<Child, string>();
  const failed = holdRetainedSeats ? await attempt("m1", () => holdRetainedSeats(live, attempts, call)) : "absent";
  const holds = sent.filter(frame => frame.op === "hold-service");
  check("m1: a retaining hold sends hold-service once to every hosted Manager, each under its own recorded attempt",
    failed === undefined && holds.length === 2 && new Set(holds.map(frame => frame.attemptId)).size === 2
      && children.every(child => attempts.get(child) === holds.find(frame => frame.space === child.name)?.attemptId), { failed, sent });
}

{
  const { live, children } = hosted("alpha", "beta");
  const { sent, call } = channel();
  const attempts = new Map<Child, string>();
  const placed = holdRetainedSeats ? await attempt("m2", () => holdRetainedSeats(live, attempts, call)) : "absent";
  const held = new Map(attempts);
  const released = releaseRetainedSeats && placed === undefined ? await attempt("m2", () => releaseRetainedSeats(live, attempts, call)) : "absent";
  const aborts = sent.filter(frame => frame.op === "abort");
  check("m2: releasing the hold aborts every held Manager under the attempt that holds it, and forgets the attempts",
    placed === undefined && released === undefined && aborts.length === 2 && attempts.size === 0
      && children.every(child => aborts.some(frame => frame.space === child.name && frame.attemptId === held.get(child))), { placed, released, sent });
}

for (const [label, refusal] of [
  ["effect-in-flight", () => new GenerationRefusalError("hold-service", parseGenerationRefusalReason("effect-in-flight"))],
  ["no reply", () => new Error("hosted Manager did not confirm the generation request; retrying without stopping it")],
] as const) {
  const { live, children } = hosted("alpha", "beta");
  const { sent, call } = channel(async (child, op) => { if (child === children[1] && op === "hold-service") throw refusal(); });
  const attempts = new Map<Child, string>();
  const failed = holdRetainedSeats ? await attempt("m3", () => holdRetainedSeats(live, attempts, call)) : "absent";
  const firstHold = sent.find(frame => frame.space === "alpha" && frame.op === "hold-service");
  check(`m3: a Manager that answers ${label} to hold-service refuses the whole hold by its space and aborts the holds already placed`,
    failed !== undefined && failed !== "absent" && failed.includes("beta") && attempts.size === 0
      && sent.some(frame => frame.space === "alpha" && frame.op === "abort" && frame.attemptId === firstHold?.attemptId), { failed, sent });
}

{
  const { live } = hosted("alpha");
  const { sent, call } = channel();
  const attempts = new Map<Child, string>([[{ name: "held elsewhere" }, "service-hold-attempt"]]);
  const failed = holdRetainedSeats ? await attempt("m5", () => holdRetainedSeats(live, attempts, call)) : "absent";
  check("m5a: a retaining hold is refused while another operation's attempts are recorded, and sends nothing",
    failed !== undefined && failed !== "absent" && sent.length === 0 && attempts.size === 1, { failed, sent });
}

{
  // The other direction needs no hosted Manager: a service hold makes generation work pending, and the handoff
  // the retaining probe takes first refuses before it reads any unit.
  const home = mkdtempSync(join(tmpdir(), "retain-hold-m5b-"));
  const managers = createHostedManagers(home, undefined, undefined, undefined, undefined, daemonPathsFor(join(home, "daemon")));
  try {
    // A live owner, so the reaper that releases an ended owner's hold leaves this one in place.
    await managers.holdServiceAdmission(JSON.stringify(["peer", process.getuid?.() ?? 0, process.pid, processBirth(process.pid)]));
    const failed = await attempt("m5b", async () => { await managers.prepareHandoff(); });
    check("m5b: guard: while a service hold is placed, the handoff a retaining probe takes is refused", failed?.includes("another generation transition") === true, { failed });
  } finally { await managers.close(); }
}

/** A hosted Manager's own control door and its parent channel, with nothing behind the door but an admitted start. */
function managerStandIn() {
  const mgr = Object.create(Manager.prototype) as Manager;
  Object.assign(mgr, {
    config: { execution: "runtime" }, leaseStopping: false, maintenanceState: "active", resumeRequired: false,
    serviceAdmissionHeld: false, lifecycleInFlight: 0, lifecycleDrainWaiters: [],
    seatLaunch: { startActive: async () => ({ ok: true }) },
  });
  let reply: { ok?: boolean; reason?: string } = {};
  const handle = parentGenerationHandler(mgr, frame => {
    const result = frame as { kind?: string; ok?: boolean; reason?: string };
    if (result.kind === "machine-generation-result") reply = result;
  });
  const call = async (attemptId: string, op: string, reason?: string) => {
    reply = {};
    await handle({ kind: "machine-generation", attemptId, op, ...(reason ? { reason } : {}) });
    if (reply.ok === true) return undefined;
    if (op === "hold-service") throw new GenerationRefusalError("hold-service", parseGenerationRefusalReason(reply.reason));
    throw new Error(`${op} refused`);
  };
  const startSeat = async (): Promise<{ ok: boolean; error?: unknown }> => await mgr.startAgent({ name: "new-seat" } as Parameters<Manager["startAgent"]>[0]);
  const adoptedByNextService = () => handle({ kind: "machine-supervisor-changed" });
  return { mgr, call, startSeat, adoptedByNextService };
}

{
  const m = managerStandIn();
  const before = await m.startSeat();
  const held = await m.call("m6", "hold-service").then(() => true, () => false);
  const during = await m.startSeat();
  check("m6: guard: a Manager holding hold-service refuses a new seat with the service-controls fence",
    before.ok === true && held && during.ok === false && /background service controls are in progress/.test(String(during.error)), { before, during });
}

{
  const m = managerStandIn();
  await m.call("m7-old", "hold-service");
  await m.adoptedByNextService();
  const fresh = await m.call("m7-new", "hold-service").then(() => "accepted", (error: Error) => error.message);
  check("m7: guard: a supervisor change releases the service hold, so another attempt may hold again", fresh === "accepted", { fresh });
}

{
  const { live } = hosted("alpha");
  const m = managerStandIn();
  const attempts = new Map<Child, string>();
  const placed = holdRetainedSeats ? await attempt("m8", () => holdRetainedSeats(live, attempts, (_child, attemptId, op) => m.call(attemptId, op))) : "absent";
  const during = await m.startSeat();
  check("m8: between the retaining probe and its commit, a new seat in a hosted Manager is refused",
    placed === undefined && during.ok === false && /background service controls are in progress/.test(String(during.error)), { placed, during });
  await m.adoptedByNextService();
  const after = await m.startSeat();
  check("m9: after the commit leaves the hold in place, the next service's adoption releases it and the Manager admits a new seat again",
    placed === undefined && during.ok === false && after.ok === true, { placed, during, after });
}

{
  // Held together, every Manager's hold-service is in flight at once; held one after another, never more than one.
  // Counted, not timed, so a loaded host cannot turn it red. The short delay only lets the calls overlap.
  const { live } = hosted("alpha", "beta", "gamma");
  let inFlight = 0, peak = 0;
  const { sent, call } = channel(async (_child, op) => {
    if (op !== "hold-service") return;
    peak = Math.max(peak, ++inFlight);
    try { await new Promise(resolve => setTimeout(resolve, 50)); } finally { inFlight--; }
  });
  const attempts = new Map<Child, string>();
  const failed = holdRetainedSeats ? await attempt("m10", () => holdRetainedSeats(live, attempts, call)) : "absent";
  check("m10: every hosted Manager's hold-service is in flight at once, and all of them are held",
    failed === undefined && peak === 3 && sent.filter(frame => frame.op === "hold-service").length === 3 && attempts.size === 3, { failed, peak, sent });
}

{
  const { live, children } = hosted("alpha", "beta");
  const { sent, call } = channel(async (child, op) => {
    if (child === children[1] && op === "hold-service") throw new GenerationRefusalError("hold-service", parseGenerationRefusalReason("effect-in-flight"));
    if (child === children[0] && op === "abort") throw new Error("hosted Manager did not confirm the generation request; retrying without stopping it");
  });
  const attempts = new Map<Child, string>();
  const kept: { space: string; attemptId: string }[] = [];
  const retries: Retries = { keep: (child, attemptId) => { kept.push({ space: child.name, attemptId }); }, settle: () => {} };
  const failed = holdRetainedSeats ? await attempt("m11", () => holdRetainedSeats(live, attempts, call, retries)) : "absent";
  const alphaHold = sent.find(frame => frame.space === "alpha" && frame.op === "hold-service");
  check("m11: an abort that fails while a refused hold is given back goes to the retry loop under its own attempt, and stays recorded",
    failed !== undefined && failed !== "absent" && failed.includes("beta")
      && kept.length === 1 && kept[0]?.space === "alpha" && kept[0].attemptId === alphaHold?.attemptId && attempts.get(children[0]!) === alphaHold?.attemptId, { failed, kept, sent });
}

{
  // The service's own retry loop, not a stub: a hold whose abort fails must be asked to end again under the same
  // attempt. It retries only an attempt the map holds for that Manager, so a hold placed under any other id would
  // be silently dropped. The cell waits for the second abort frame itself; it asserts no time. Its control is a
  // second held Manager whose first abort succeeds: one abort, then forgotten.
  const { live, children } = hosted("alpha", "beta", "gamma");
  const [alpha, beta, gamma] = children as [Child, Child, Child];
  const aborts = new Map<string, string[]>([["alpha", []], ["gamma", []]]);
  const { sent, call } = channel(async (child, op) => {
    if (child === beta && op === "hold-service") throw new GenerationRefusalError("hold-service", parseGenerationRefusalReason("effect-in-flight"));
    if (op !== "abort" || child === beta) return;
    const seen = aborts.get(child.name)!;
    seen.push(sent.at(-1)!.attemptId);
    if (child === alpha && seen.length === 1) throw new Error("hosted Manager did not confirm the generation request; retrying without stopping it");
  });
  const attempts = new Map<Child, string>();
  const queue = (operation: () => Promise<void>) => operation();
  const retries = generationRetries(attempts as unknown as Map<ManagerChild, string>, ((child: Child, attemptId: string, op: string) => call(child, attemptId, op)) as never,
    queue, child => (child as unknown as Child).name, error => String(error), () => {});
  try {
    const failed = holdRetainedSeats ? await attempt("m11r", () => holdRetainedSeats(live, attempts, call, retries as unknown as Retries)) : "absent";
    const holdOf = (name: string) => sent.find(frame => frame.space === name && frame.op === "hold-service")?.attemptId;
    // Bounded only so a missing retry ends the suite; the verdict is the second frame, not how long it took.
    for (let i = 0; i < 300 && aborts.get("alpha")!.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 50));
    const alphaAborts = aborts.get("alpha")!, gammaAborts = aborts.get("gamma")!;
    check("m11r: the service's retry loop sends a failed abort again to the same Manager under the attempt that holds it, and forgets it once confirmed",
      failed !== undefined && failed !== "absent" && alphaAborts.length === 2 && alphaAborts.every(id => id === holdOf("alpha")) && !attempts.has(alpha),
      { failed, alphaAborts, hold: holdOf("alpha") });
    check("m11r control: a held Manager whose first abort succeeds gets exactly one abort, under its own attempt, and is forgotten",
      gammaAborts.length === 1 && gammaAborts[0] === holdOf("gamma") && !attempts.has(gamma), { gammaAborts, hold: holdOf("gamma") });
  } finally { retries.close(); }
}

{
  // A call that times out or loses its channel may still have landed: the Manager can take the hold after the call
  // gave up. Such a hold is given back like a placed one. Only a Manager that answered no holds nothing to give back.
  const { live, children } = hosted("alpha", "beta", "gamma");
  const [, refuser, slow] = children as [Child, Child, Child];
  const { sent, call } = channel(async (child, op) => {
    if (op !== "hold-service") return;
    if (child === refuser) throw new GenerationRefusalError("hold-service", parseGenerationRefusalReason("effect-in-flight"));
    if (child === slow) throw new Error("hosted Manager did not confirm the generation request; retrying without stopping it");
  });
  const attempts = new Map<Child, string>();
  const failed = holdRetainedSeats ? await attempt("m14", () => holdRetainedSeats(live, attempts, call)) : "absent";
  const holdOf = (name: string) => sent.find(frame => frame.space === name && frame.op === "hold-service")?.attemptId;
  const abortsTo = (name: string) => sent.filter(frame => frame.space === name && frame.op === "abort");
  check("m14: a Manager whose hold-service call failed without an answer is sent an abort under its own attempt",
    failed !== undefined && failed !== "absent" && abortsTo("gamma").length === 1 && abortsTo("gamma")[0]!.attemptId === holdOf("gamma"),
    { failed, sent });
  check("m14 control: a Manager that refused the hold is sent no abort, and its attempt is gone",
    abortsTo("beta").length === 0 && !attempts.has(refuser) && attempts.size === 0, { sent, attempts: [...attempts.values()] });
}

{
  // A rollback restores the previous service, of the same version. The Manager tells supervisors apart by process,
  // not by version, so the restored service's first frame releases the hold as a new one's would.
  const { live } = hosted("alpha");
  const m = managerStandIn();
  const attempts = new Map<Child, string>();
  const placed = holdRetainedSeats ? await attempt("m12", () => holdRetainedSeats(live, attempts, (_child, attemptId, op) => m.call(attemptId, op))) : "absent";
  const during = await m.startSeat();
  await m.adoptedByNextService();
  const after = await m.startSeat();
  check("m12: after a rollback restores the previous service, its adoption releases the hold and the Manager admits a new seat",
    placed === undefined && during.ok === false && after.ok === true, { placed, during, after });
}

{
  const frame = { kind: "machine-generation", attemptId: "d1", op: "hold-service" };
  const withWord = decodeExternalFrame({ ...frame, reason: "update" });
  const without = decodeExternalFrame(frame);
  const unknown = decodeExternalFrame({ ...frame, reason: "later" });
  check("d1: the unit passes a hold-service reason word it knows on to the Manager", withWord?.reason === "update", { withWord });
  check("d2: guard: a hold-service with no reason word is accepted as it is today", JSON.stringify(without) === JSON.stringify(frame), { without });
  check("d3: a hold-service with an unknown reason word is still accepted, without the word", unknown !== undefined && !("reason" in unknown) && unknown.op === "hold-service", { unknown });
}

const UNFINISHED = "Cotal is being updated or moved on this computer. New agents can start once that finishes. If an update stopped partway, run the Cotal installer again. If a move stopped partway, run `cotal daemon repair` and apply the plan it shows.";
{
  const m = managerStandIn();
  await m.call("r1", "hold-service", "update");
  const during = await m.startSeat();
  check("r1: a Manager held for an update or a move refuses a new seat, says so and names the installer and Repair",
    during.ok === false && String(during.error) === UNFINISHED, { during });
}

{
  // An older unit rebuilds the frame from the fields it knows, so the word never reaches the Manager.
  const m = managerStandIn();
  await m.call("r2", "hold-service");
  const during = await m.startSeat();
  check("r2: guard: a hold with no reason word, as an older unit delivers it, keeps today's refusal",
    during.ok === false && /background service controls are in progress/.test(String(during.error)), { during });
}

if (process.platform === "linux") {
  const root = mkdtempSync(join(tmpdir(), "retain-hold-l1-"));
  for (const dir of ["home", "cotal"]) mkdirSync(join(root, dir), { mode: 0o700 });
  const paths = daemonPathsFor(join(root, "cotal"), { XDG_RUNTIME_DIR: mkdtempSync("/tmp/retain-hold-rt-") });
  const calls: string[] = [];
  const status = (): DaemonStatus => ({ state: "ready", protocol: 1, pid: process.pid, version: "0.0.0-hold", startedAt: "2026-12-20T00:00:00.000Z", uptimeMs: 0 });
  const unexpected = () => { throw new Error("unexpected call to the recording worker"); };
  // A worker with no re-check of a held handoff, as the Linux owner of a split worker is.
  const worker: DaemonRequestWorker = {
    status, snapshotStatus: async () => status(), start() {}, settled: async () => {}, close: async () => {},
    cancelLogin: unexpected, holdServiceAdmission: unexpected, generationSeats: unexpected,
    generationPending: () => {}, prepareGenerationRestart: unexpected, abortGenerationRestart: unexpected,
    async prepareHostedHandoff() { calls.push("prepare"); return true; },
    abortHostedHandoff() { calls.push("abort"); },
    handle: unexpected,
  };
  const daemon = await serveDaemon(Object.assign({ paths, sessionDir: join(root, "cotal"), version: "0.0.0-hold", worker: async () => worker,
    stopAllowed: async () => ({ state: "owned" as const }) }, { retainPlatform: "win32" }));
  const socket = await openVerified({ paths });
  try {
    socket.write(`${JSON.stringify({ v: 1, id: "l1", op: "daemon-retain-stop" })}\n`);
    const answer = JSON.parse(await readLine(socket, 10_000)) as { ok: boolean; error?: { code: string } };
    check("L1: guard: a service whose worker cannot re-check a held handoff refuses the probe HANDOFF_UNAVAILABLE before any hold",
      answer.ok === false && answer.error?.code === "HANDOFF_UNAVAILABLE" && calls.length === 0, { answer, calls });
  } finally { socket.destroy(); await daemon.close().catch(() => {}); }
}

type Reply = { ok: boolean; error?: { code: string; message: string } };
type SeatCallbacks = { holdHandoffSeats?: () => Promise<void>; releaseHandoffSeats?: () => Promise<void> };

/** A live service over a recording worker with the given seat callbacks; `drive` asks it over one connection. */
async function retainHarness(label: string, seats: (calls: string[]) => SeatCallbacks,
  drive: (ask: (frame: Record<string, unknown>) => Promise<Reply>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), `retain-hold-${label}-`));
  for (const dir of ["home", "cotal"]) mkdirSync(join(root, dir), { mode: 0o700 });
  const paths = daemonPathsFor(join(root, "cotal"), { XDG_RUNTIME_DIR: mkdtempSync("/tmp/retain-hold-rt-") });
  const calls: string[] = [];
  const status = (): DaemonStatus => ({ state: "ready", protocol: 1, pid: process.pid, version: "0.0.0-hold", startedAt: "2026-12-20T00:00:00.000Z", uptimeMs: 0 });
  const unexpected = () => { throw new Error("unexpected call to the recording worker"); };
  const worker: DaemonRequestWorker & { verifyHeldHandoff(): Promise<boolean> } = {
    status, snapshotStatus: async () => status(), start() {}, settled: async () => {},
    async close(retain) { calls.push(`close:${retain()}`); },
    cancelLogin: unexpected, holdServiceAdmission: unexpected, generationSeats: unexpected,
    generationPending: () => {}, prepareGenerationRestart: unexpected, abortGenerationRestart: unexpected,
    async prepareHostedHandoff() { calls.push("prepare"); return true; },
    abortHostedHandoff() { calls.push("abort"); },
    async verifyHeldHandoff() { calls.push("verify"); return true; },
    ...seats(calls),
    handle: unexpected,
  };
  const daemon = await serveDaemon(Object.assign({ paths, sessionDir: join(root, "cotal"), version: "0.0.0-hold", worker: async () => worker,
    stopAllowed: async () => ({ state: "owned" as const }) }, { retainPlatform: "win32" }));
  const socket = await openVerified({ paths });
  const ask = async (frame: Record<string, unknown>): Promise<Reply> => {
    socket.write(`${JSON.stringify({ v: 1, ...frame })}\n`);
    return JSON.parse(await readLine(socket, 10_000)) as Reply;
  };
  try { await drive(ask); }
  finally { socket.destroy(); await daemon.close().catch(() => {}); }
  return calls;
}
const settle = () => new Promise(resolve => setTimeout(resolve, 150));
const recording = (hold: () => Promise<void> = async () => {}) => (calls: string[]): SeatCallbacks => ({
  async holdHandoffSeats() { calls.push("hold-seats"); await hold(); },
  async releaseHandoffSeats() { calls.push("release-seats"); },
});

if (process.platform === "linux") {
  // m15: a service that cannot both hold and release its Managers' new seats refuses the probe before the handoff check.
  const outcomes: Record<string, { probe?: Reply; calls: string[] }> = {};
  for (const [label, seats] of [
    ["both", recording()],
    ["hold-only", (calls: string[]): SeatCallbacks => ({ async holdHandoffSeats() { calls.push("hold-seats"); } })],
    ["release-only", (calls: string[]): SeatCallbacks => ({ async releaseHandoffSeats() { calls.push("release-seats"); } })],
    ["neither", (): SeatCallbacks => ({})],
  ] as const) {
    let probe: Reply | undefined;
    const calls = await retainHarness(`m15-${label}`, seats, async ask => { probe = await ask({ id: "probe", op: "daemon-retain-stop" }); });
    outcomes[label] = { probe, calls };
  }
  const refusedBeforeCheck = (label: string) => outcomes[label]?.probe?.ok === false && outcomes[label]?.probe?.error?.code === "HANDOFF_UNAVAILABLE"
    && !outcomes[label]!.calls.includes("prepare");
  check("m15: a service with only the seat hold, only the seat release, or neither, refuses the probe HANDOFF_UNAVAILABLE before the handoff check",
    refusedBeforeCheck("hold-only") && refusedBeforeCheck("release-only") && refusedBeforeCheck("neither"), outcomes);
  check("m15 control: a service with both seat callbacks holds the handoff and the seats",
    outcomes.both?.probe?.ok === true && outcomes.both.calls.includes("prepare") && outcomes.both.calls.includes("hold-seats"), outcomes.both);

  // m4: a verified commit keeps the seat holds.
  let probe: Reply | undefined, commit: Reply | undefined;
  const committed = await retainHarness("m4-placed", recording(), async ask => {
    probe = await ask({ id: "probe", op: "daemon-retain-stop" });
    commit = await ask({ id: "commit", op: "daemon-retain-stop", commit: true });
    await settle();
  });
  check("m4: the probe holds the seats after the handoff, and a verified commit keeps that hold: no release, no abort, a retaining close",
    probe?.ok === true && commit?.ok === true && committed.includes("prepare") && committed.indexOf("prepare") < committed.indexOf("hold-seats")
      && committed.includes("verify") && committed.indexOf("verify") < committed.indexOf("close:true")
      && !committed.includes("release-seats") && !committed.includes("abort") && committed.includes("close:true"), committed);

  // m4's control: the close itself gives back the seats the probe held. The op is driven directly, so the close is a
  // call this cell makes. Before it, the seats are held after the handoff check and nothing is given back; during it,
  // the handoff is aborted; in the microtasks right after it, the seats are released; one timer turn later, nothing
  // more. A give-back the op started on its own would show as a release before the close or as an extra one after.
  const closeCalls: string[] = [];
  const op = createRetainStop({
    prepare: async () => { closeCalls.push("prepare"); return true; },
    verify: async () => { closeCalls.push("verify"); return true; },
    holdSeats: async () => { closeCalls.push("hold-seats"); },
    releaseSeats: async () => { closeCalls.push("release-seats"); },
    abort: () => { closeCalls.push("abort"); },
    close: async () => { closeCalls.push("close"); },
    status: () => ({ state: "ready", protocol: 1, pid: process.pid, version: "0.0.0-hold", startedAt: "2026-12-20T00:00:00.000Z", uptimeMs: 0 }),
    refused: () => {}, log: () => {}, platform: "win32",
  });
  let held: DaemonResponse | undefined;
  const connection = op.connection({}, async () => ({ state: "owned" as const }), () => false, async frame => { held = frame; });
  connection.handle({ id: "probe" });
  for (let i = 0; i < 200 && held === undefined; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const count = (call: string) => closeCalls.filter(entry => entry === call).length;
  const beforeClose = { hold: count("hold-seats"), checkedFirst: closeCalls.includes("prepare") && closeCalls.indexOf("prepare") < closeCalls.indexOf("hold-seats"),
    release: count("release-seats"), abort: count("abort") };
  connection.closed();
  const duringClose = { abort: count("abort") - beforeClose.abort };
  await Promise.resolve();
  await Promise.resolve();
  const afterMicrotasks = { release: count("release-seats") };
  await new Promise(resolve => setTimeout(resolve, 0));
  const afterTimer = { release: count("release-seats"), abort: count("abort") };
  check("m4 control: closing the connection gives the seats back, from the close itself",
    held?.ok === true && beforeClose.hold === 1 && beforeClose.checkedFirst && beforeClose.release === 0 && beforeClose.abort === 0 && duringClose.abort === 1
      && afterMicrotasks.release === 1 && afterTimer.release === 1 && afterTimer.abort === 1,
    { held, beforeClose, duringClose, afterMicrotasks, afterTimer, calls: closeCalls });

  let refused: Reply | undefined;
  const refusedCalls = await retainHarness("m3s", recording(async () => { throw new Error("a hosted Manager in beta could not hold its seats: effect-in-flight"); }),
    async ask => { refused = await ask({ id: "probe", op: "daemon-retain-stop" }); await settle(); });
  check("m3s: a seat hold the probe cannot place is refused HANDOFF_UNAVAILABLE and gives the handoff back",
    refused?.ok === false && refused.error?.code === "HANDOFF_UNAVAILABLE" && refusedCalls.includes("hold-seats") && refusedCalls.includes("abort"), { refused, refusedCalls });
}

finish();
