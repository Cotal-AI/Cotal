/** The seat hold behind `daemon-retain-stop`. A retaining probe asks every hosted Manager to hold new lifecycle work
 *  (`hold-service`), each under its own attempt; every path that gives the handoff back aborts those attempts, and a
 *  verified commit leaves them in place for the next service, whose adoption releases them. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as admission from "../daemon/manager-admission.js";
import { GenerationRefusalError, parseGenerationRefusalReason } from "../daemon/manager-children.js";
import { createHostedManagers, type Live } from "../daemon/manager.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { processBirth } from "../daemon/lifetime.js";
import { openVerified, readLine } from "../daemon/client.js";
import type { DaemonStatus } from "../daemon/protocol.js";
import { serveDaemon, type DaemonRequestWorker } from "../daemon/server.js";
import { parentGenerationHandler } from "../../implementations/manager/src/parent-generation.js";
import { Manager } from "../../implementations/manager/src/manager.js";
import { createSuite } from "./sentinel.mjs";

const { check, finish } = createSuite();

type Child = { readonly name: string };
type Call = (child: Child, attemptId: string, op: string) => Promise<unknown>;
type SeatHold = (live: Map<string, Live>, attempts: Map<Child, string>, call: Call) => Promise<void>;
// Looked up by name, so each cell fails by itself while the hold does not exist yet.
const lookup = admission as unknown as Record<string, unknown>;
const holdRetainedSeats = lookup.holdRetainedSeats as SeatHold | undefined;
const releaseRetainedSeats = lookup.releaseRetainedSeats as SeatHold | undefined;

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
  const call = async (attemptId: string, op: string) => {
    reply = {};
    await handle({ kind: "machine-generation", attemptId, op });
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

type Reply = { ok: boolean; error?: { code: string; message: string } };
if (process.platform === "linux") {
  for (const [label, seats] of [["placed", async () => {}], ["refused", async () => { throw new Error("a hosted Manager in beta could not hold its seats: effect-in-flight"); }]] as const) {
    const root = mkdtempSync(join(tmpdir(), `retain-hold-${label}-`));
    for (const dir of ["home", "cotal"]) mkdirSync(join(root, dir), { mode: 0o700 });
    const paths = daemonPathsFor(join(root, "cotal"), { XDG_RUNTIME_DIR: mkdtempSync("/tmp/retain-hold-rt-") });
    const calls: string[] = [];
    const status = (): DaemonStatus => ({ state: "ready", protocol: 1, pid: process.pid, version: "0.0.0-hold", startedAt: "2026-12-20T00:00:00.000Z", uptimeMs: 0 });
    const unexpected = () => { throw new Error("unexpected call to the recording worker"); };
    const worker: DaemonRequestWorker & { verifyHeldHandoff(): Promise<boolean>; holdHandoffSeats(): Promise<void> } = {
      status, snapshotStatus: async () => status(), start() {}, settled: async () => {},
      async close(retain) { calls.push(`close:${retain()}`); },
      cancelLogin: unexpected, holdServiceAdmission: unexpected, generationSeats: unexpected,
      generationPending: () => {}, prepareGenerationRestart: unexpected, abortGenerationRestart: unexpected,
      async prepareHostedHandoff() { calls.push("prepare"); return true; },
      abortHostedHandoff() { calls.push("abort"); },
      async verifyHeldHandoff() { calls.push("verify"); return true; },
      async holdHandoffSeats() { calls.push("hold-seats"); await seats(); },
      handle: unexpected,
    };
    const daemon = await serveDaemon({ paths, sessionDir: join(root, "cotal"), version: "0.0.0-hold", worker: async () => worker, stopAllowed: async () => ({ state: "owned" }) });
    const socket = await openVerified({ paths });
    const ask = async (frame: Record<string, unknown>): Promise<Reply> => {
      socket.write(`${JSON.stringify({ v: 1, ...frame })}\n`);
      return JSON.parse(await readLine(socket, 10_000)) as Reply;
    };
    try {
      const probe = await ask({ id: "probe", op: "daemon-retain-stop" });
      if (label === "placed") {
        const commit = await ask({ id: "commit", op: "daemon-retain-stop", commit: true });
        await new Promise(resolve => setTimeout(resolve, 150));
        check("m4: the probe holds the seats after the handoff, and a verified commit keeps that hold: no abort, a retaining close",
          probe.ok && commit.ok && calls.indexOf("prepare") < calls.indexOf("hold-seats") && !calls.includes("abort") && calls.includes("close:true"), calls);
      } else {
        check("m3s: a seat hold the probe cannot place is refused HANDOFF_UNAVAILABLE and gives the handoff back",
          probe.ok === false && probe.error?.code === "HANDOFF_UNAVAILABLE" && calls.includes("hold-seats") && calls.includes("abort"), { probe, calls });
      }
    } finally { socket.destroy(); await daemon.close().catch(() => {}); }
  }
}

finish();
