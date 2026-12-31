/**
 * A typed refusal of a released seat's lifecycle ends its wait, and so does a stop that a person asked for
 * (`implementations/manager/smoke/adopt-typed-refusal.smoke.ts`).
 *
 * At start, a Manager validates each released seat's lifecycle before it takes the seat back. When the host
 * answers that the lifecycle is revoked, retired or superseded, the seat can never come back: the Manager
 * claims it, stops it gracefully and retires it as a despawn does, and its seat record and released reference
 * are removed. `unknown-lifecycle` proves nothing of the kind, because a host restored from a backup has no
 * record of a younger agent. That seat stays held, untouched, for a later check, as it does after any untyped
 * failure, a read error or timeout included. A seat that a person ended while no Manager held it is retired the
 * same way, whatever its program still does when the Manager starts. A stop that was not meant for good, such as that of
 * a sleep that did not complete, ends nothing: that seat is taken back. The lines below start no process: the runtime
 * and the Manager's hooks are fakes, and the records live under a temporary workspace root. The cases of
 * `_released-seat-retries.ts` run first, through a real Manager; one of them starts two seats that end at once.
 * Those of `_ended-access-row.ts` follow: what the list says about an agent that this Manager runs.
 *
 * Lines (T1 to T3 one per final reason, S1 to S10, W1, P1, U1 to U3 guards):
 *  - Tn a final refusal: the seat is claimed, stopped, deprovisioned, and its record and reference removed;
 *  - S1 a seat with a recorded stop request is retired: its retirement is written down after its exit, it is
 *    deprovisioned, and its record, reference, token and credential file are removed;
 *  - S2 so is one whose program still runs, after it was stopped;
 *  - S3 so is one whose access was revoked as well, once;
 *  - S4 guard: one that the service does not know stays held, as in U3;
 *  - S5 a seat that still runs after a sleep that did not complete is taken back, not stopped, and its note says that it
 *    runs when it is claimed, because its custodian ends a program whose note asks for a stop;
 *  - S6 so is one that outlived the stop before an update;
 *  - S7 one that a person ended after such a sleep is retired once, though its note still names the sleep;
 *  - S8 so is one that a person stopped through its Manager after such a sleep, with its program still running or ended:
 *    a stop meant for good replaces the sleep in the note, and a later sleep does not replace that stop;
 *  - S9 so is one whose stop the custodian noted first and the Manager only on a later try;
 *  - S10 a refused seat is ended also when its note cannot be rewritten;
 *  - W1 a refused seat whose pending retirement cannot be written down is still cleaned up, once;
 *  - P1 a typed refusal of a seat with a live retained control endpoint sends that endpoint no request;
 *  - U1 guard: an untyped refusal leaves the seat unclaimed, running, and its record and reference on disk;
 *  - U2 guard: a timeout reading the authority does the same;
 *  - U3 guard: so does the typed answer that the service does not know the lifecycle.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROL_PROTOCOL_VERSION, REMOTE_RETAINED_AGENT_REFUSAL_REASONS, type AgentHandle, type ControlEndpoint, type RemoteRetainedAgentRefusalResult } from "@cotal-ai/core";
import { startControlServer, type MeshAgent } from "@cotal-ai/connector-core";
import { EndingNote } from "@cotal-ai/seat";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";
import { bootIdentity } from "@cotal-ai/workspace";
import { writeRetainedControlRecord } from "../src/control-custody.js";
import { Preservation, type PreservationDeps } from "../src/preservation.js";
import { RetainedAgentRefusalError } from "../src/remote-authority.js";
import { beginSeatEnding, bindSeatEnding, matchingSeatEnding, requestStop } from "../src/seat-ending.js";
import { processHost } from "../src/runtime/stopped-processes.js";
import { readReleasedSeatReference, readSeatRecord, removeReleasedSeatReference, removeSeatRecord, writeReleasedSeatReference, writeSeatRecord } from "../src/resume.js";
import type { ManagerConfig } from "../src/manager-config.js";
import type { ManagerStartState } from "../src/manager-start-state.js";
import type { ManagedAgent } from "../src/manager.js";
import { endedAccessRow } from "./_ended-access-row.js";
import { releasedSeatRetries } from "./_released-seat-retries.js";

await releasedSeatRetries();
await endedAccessRow();

const graded = new Map<string, boolean>();
const lines: string[] = [];
const grade = (line: string, ok: boolean, facts: Record<string, unknown>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};

const root = mkdtempSync(join(tmpdir(), "cotal-adopt-typed-refusal-"));
const custody = process.env.COTAL_SEAT_ROOT = join(root, "seats");
const space = "refusal-space";
const owner = `u_${"a".repeat(26)}`;
const MATERIAL = "retained-refusal-fixture";
const DIGEST = createHash("sha256").update(MATERIAL).digest("hex");
const fileRef = (path: string) => ({ kind: "file" as const, path, sha256: DIGEST });
const uidOf = (i: number) => String(i).padStart(26, "u");
const INSTANCE = uidOf(98);

function seed(name: string, lifecycleUid: string, id: string, kept: boolean): void {
  const configPath = join(root, `${name}.md`);
  const tokenPath = join(root, `${name}.actor-token`);
  const sentinelPath = join(root, `${name}.sentinel.creds`);
  for (const path of [configPath, tokenPath, sentinelPath]) writeFileSync(path, MATERIAL, { mode: 0o600 });
  writeSeatRecord(root, {
    version: "cotal-seat-record/v1",
    instanceId: INSTANCE,
    crashes: [],
    ...(kept ? { launchBoot: bootIdentity(), launchHost: processHost() } : {}),
    agent: {
      space, name,
      identity: { mode: "user", owner, actor: name, lifecycleUid,
        actorToken: fileRef(tokenPath),
        sentinelCredential: fileRef(sentinelPath),
        health: { kind: "file", path: join(root, `${name}.health`) } },
      launch: { connector: "pi", runtime: "pty", cwd: root,
        source: { kind: "persona", ref: name, configPath, configSha256: DIGEST },
        allowSubscribe: [], events: false },
      dependencies: [configPath], spawner: "operator", startedAt: "2026-12-14T00:00:00.000Z",
    },
  });
  writeReleasedSeatReference(root, space, name, { version: "cotal-released-seat/v1", lifecycleUid, kind: "pty", id });
}

type Seat = { claims: number; stops: number; running: boolean; noteAtClaim?: string };
function refusalOf(name: string, lifecycleUid: string, reason: (typeof REMOTE_RETAINED_AGENT_REFUSAL_REASONS)[number]): RetainedAgentRefusalError {
  return new RetainedAgentRefusalError({ v: 1, kind: "manager-retained-agent-refusal", space, owner, actor: name, instanceId: INSTANCE,
    managerLifecycleUid: uidOf(99), requestId: "r", registrationProof: "p", serveEpoch: 1, target: { owner, actor: name, lifecycleUid }, reason } as RemoteRetainedAgentRefusalResult);
}

/** One Manager start and a second check over one released seat, whose authority read fails with `failure`, if any. Its stop
 *  was `asked` for, with these causes in turn, or not; a `*` marks one that the custodian wrote. `locked` leaves the note
 *  read-only. `kept` records its launch, so that an exit nobody asked for keeps the agent. `endedHeld` is what custody records when a person ends a held seat. Its pending retirement can be written down only when `written`. The program ends a moment
 *  after its stop, and `retirements` says for each retirement written down whether it had ended by then. */
async function start(name: string, lifecycleUid: string, failure: Error | undefined, { written = true, asked = [], endedHeld = false, running = true, locked = false, kept = false }: { written?: boolean; asked?: readonly string[]; endedHeld?: boolean; running?: boolean; locked?: boolean; kept?: boolean } = {}): Promise<{ seat: Seat; exitsKept: number; retirements: boolean[]; deprovisions: number; adopted: boolean; authorityChecks: number }> {
  const id = `${"c".repeat(31)}${lifecycleUid.slice(-1)}`;
  seed(name, lifecycleUid, id, kept);
  const seat: Seat = { claims: 0, stops: 0, running };
  if (asked.length) {
    const ending = beginSeatEnding(root, space, INSTANCE, lifecycleUid, false);
    if (!ending) throw new Error("the stop note could not be written");
    bindSeatEnding(ending, root, space, name, lifecycleUid);
    for (const cause of asked) if (cause.startsWith("*")) EndingNote.requested(ending, cause.slice(1)); else requestStop(ending, cause);
    if (locked) chmodSync(ending.path, 0o400);
  }
  if (endedHeld) {
    mkdirSync(join(custody, id), { recursive: true, mode: 0o700 });
    writeFileSync(join(custody, id, "exit.json"), JSON.stringify({ code: 0, requested: true }), { mode: 0o600 });
  }
  const exits = new Set<() => void>();
  const handle = (): AgentHandle => ({
    name, kind: "pty", reference: { kind: "pty", id },
    status: () => (seat.running ? "running" : "exited"),
    stop: () => { seat.stops++; setTimeout(() => { seat.running = false; for (const fn of exits) fn(); }, 25); },
    waitForExit: () => seat.running ? new Promise<void>((resolve) => exits.add(resolve)) : Promise.resolve(),
    release: () => {},
    interrupt: () => {},
    attach: () => { throw new Error("no attach"); },
  });
  const agents = new Map<string, ManagedAgent>();
  const retirements: boolean[] = [];
  let deprovisions = 0;
  let authorityChecks = 0;
  let pending = false;
  let exitsKept = 0;
  const runtime = { kind: "pty" as const, adopt: () => { seat.claims++; seat.noteAtClaim = matchingSeatEnding(root, space, name, INSTANCE, lifecycleUid)?.row.state; return handle(); }, reap: async () => ({ outcome: "reaped", detail: "fake" }) };
  const deps = {
    agents: () => agents,
    recordedRuntime: async () => runtime,
    fileDigest: (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex"),
    validateRetainedAuthority: async (entry: { name: string; identity: { lifecycleUid: string } }) => {
      if (entry.name === name && entry.identity.lifecycleUid === lifecycleUid) authorityChecks++;
      if (failure) throw failure;
      return { access: {} };
    },
    watchExit: () => {},
    watchAdoptedExit: () => {},
    keepAdoptedExit: async () => { exitsKept++; return true; },
    recordContinuityAtStop: () => {},
    stopHandle: (a: ManagedAgent) => { a.handle.stop({ graceful: true }); return undefined; },
    dropSeatRecord: (a: { name: string; lifecycleUid: string }) => {
      removeSeatRecord(root, space, a.name, a.lifecycleUid);
      removeReleasedSeatReference(root, space, a.name, a.lifecycleUid);
    },
    recordPendingRetirement: () => { pending = true; retirements.push(!seat.running); return written; },
    retirementPending: () => pending,
    logSeatReaped: () => {},
    serveBound: () => true,
    shredUserSecrets: async (_failures: unknown, paths: { actorToken?: string; sentinelCreds?: string }) => {
      for (const path of [paths.actorToken, paths.sentinelCreds]) if (path) rmSync(path);
    },
    dropInlineSnapshot: () => true,
    deprovision: async () => { deprovisions++; },
  } as unknown as PreservationDeps;
  const config = { workspaceRoot: root, space, execution: "local", preserveStopTimeoutMs: 2_000 } as unknown as ManagerConfig;
  const state = { managerInstanceId: INSTANCE, userMode: true } as unknown as ManagerStartState;
  const preservation = new Preservation(config, deps, state, { seatStop: { teardownTarget: (a: ManagedAgent) => ({ name: a.name, lifecycleUid: a.lifecycleUid }) } } as never);
  const quiet = console.error;
  console.error = () => {};
  try {
    await preservation.adoptReleasedSeats();
    if (!written) await preservation.adoptReleasedSeats();
  } finally { console.error = quiet; }
  return { seat, exitsKept, retirements, deprovisions, adopted: agents.has(name), authorityChecks };
}

const secretsLeft = (name: string) => ["actor-token", "sentinel.creds"].filter((file) => existsSync(join(root, `${name}.${file}`))).length;
const onDisk = (name: string) => ({ record: readSeatRecord(root, space, name) !== undefined, reference: readReleasedSeatReference(root, space, name) !== undefined });

let fatal = false;
try {
  let i = 1;
  for (const reason of REMOTE_RETAINED_AGENT_REFUSAL_REASONS.filter((r) => r !== "unknown-lifecycle")) {
    const name = `typed_${reason.replace(/-/g, "_")}`, uid = uidOf(i++);
    const line = `T${i - 1} a typed ${reason} refusal: the seat is claimed, stopped, deprovisioned, and its record and reference removed`;
    lines.push(line);
    const { seat, deprovisions, adopted } = await start(name, uid, refusalOf(name, uid, reason));
    const disk = onDisk(name);
    grade(line, seat.claims === 1 && seat.stops === 1 && !seat.running && deprovisions === 1 && !disk.record && !disk.reference && !adopted,
      { claims: seat.claims, stops: seat.stops, deprovisions, ...disk, adopted });
  }
  for (const [n, running, revoked] of [[1, false, false], [2, true, false], [3, true, true]] as const) {
    const line = `S${n} a seat with a recorded stop request whose program ${running ? "still runs" : "ended"}${revoked ? " and whose access was revoked" : ""} is retired once, after its exit, and its record, reference and secret files are removed`;
    lines.push(line);
    const name = `asked_${n}`, uid = uidOf(i++);
    const { seat, retirements, deprovisions, adopted } = await start(name, uid, revoked ? refusalOf(name, uid, "revoked") : undefined, { asked: ["held-seat-stop"], running });
    const disk = onDisk(name), secrets = secretsLeft(name);
    grade(line, !seat.running && retirements.length === 1 && retirements[0] === true && deprovisions === 1 && !disk.record && !disk.reference && secrets === 0 && !adopted,
      { claims: seat.claims, stops: seat.stops, running: seat.running, exitedBeforeRetirement: retirements, deprovisions, ...disk, secrets, adopted });
  }
  {
    const line = "S4 guard: a seat with a recorded stop request that the service does not know stays held, with its record, reference and secret files";
    lines.push(line);
    const name = "asked_4", uid = uidOf(i++);
    const { seat, retirements, deprovisions, adopted } = await start(name, uid, refusalOf(name, uid, "unknown-lifecycle"), { asked: ["held-seat-stop"] });
    const disk = onDisk(name), secrets = secretsLeft(name);
    grade(line, seat.claims === 0 && seat.stops === 0 && seat.running && retirements.length === 0 && deprovisions === 0 && disk.record && disk.reference && secrets === 2 && !adopted,
      { claims: seat.claims, stops: seat.stops, retirements: retirements.length, deprovisions, ...disk, secrets, adopted });
    removeSeatRecord(root, space, name, uid);
    removeReleasedSeatReference(root, space, name, uid);
  }
  for (const [n, cause, what] of [[5, "sleep", "a sleep that did not complete"], [6, "preservation", "the stop before an update"]] as const) {
    const line = `S${n} a seat that still runs after ${what} is taken back and not stopped, with its record and secret files, and its note says that it runs when it is claimed`;
    lines.push(line);
    const name = `outlived_${n}`, uid = uidOf(i++);
    const { seat, retirements, deprovisions, adopted } = await start(name, uid, undefined, { asked: [cause] });
    const disk = onDisk(name), secrets = secretsLeft(name);
    grade(line, seat.claims === 1 && seat.stops === 0 && seat.running && seat.noteAtClaim === "running" && retirements.length === 0 && deprovisions === 0 && disk.record && secrets === 2 && adopted,
      { claims: seat.claims, stops: seat.stops, running: seat.running, noteAtClaim: seat.noteAtClaim, retirements: retirements.length, deprovisions, ...disk, secrets, adopted });
    removeSeatRecord(root, space, name, uid);
    removeReleasedSeatReference(root, space, name, uid);
  }
  if (process.platform === "linux") {
    const line = "S7 a seat that a person ended after a sleep that did not complete is retired once, and its record, reference and secret files are removed";
    lines.push(line);
    const name = "outlived_7", uid = uidOf(i++);
    const { seat, exitsKept, retirements, deprovisions, adopted } = await start(name, uid, undefined, { asked: ["sleep"], endedHeld: true, running: false, kept: true });
    const disk = onDisk(name), secrets = secretsLeft(name);
    grade(line, exitsKept === 0 && retirements.length === 1 && deprovisions === 1 && !disk.record && !disk.reference && secrets === 0 && !adopted,
      { claims: seat.claims, stops: seat.stops, exitsKept, retirements: retirements.length, deprovisions, ...disk, secrets, adopted });
  } else console.log(`S7 not run on ${process.platform}: custody records an ended seat only on Linux`);
  for (const [n, asked, running, what] of [
    ["8a", ["sleep", "stopped-requested", "sleep"], true, "after a sleep that did not complete, and whose program still runs"],
    ["8b", ["sleep", "stopped-requested"], false, "after a sleep that did not complete, and whose program ended"],
    ["9", ["*custodian-stop", "stopped-requested"], false, "while its note was busy, so that its custodian noted a stop first"],
  ] as const) {
    const line = `S${n} a seat that a person stopped ${what}, is retired once and not kept, and its record, reference and secret files are removed`;
    lines.push(line);
    const name = `stopped_${n}`, uid = uidOf(i++);
    const { seat, exitsKept, retirements, deprovisions, adopted } = await start(name, uid, undefined, { asked, running, kept: true });
    const disk = onDisk(name), secrets = secretsLeft(name);
    grade(line, !seat.running && exitsKept === 0 && retirements.length === 1 && retirements[0] === true && deprovisions === 1 && !disk.record && !disk.reference && secrets === 0 && !adopted,
      { claims: seat.claims, stops: seat.stops, running: seat.running, exitsKept, exitedBeforeRetirement: retirements, deprovisions, ...disk, secrets, adopted });
  }
  {
    const line = "S10 a refused seat whose note names a sleep and cannot be rewritten is ended all the same, and its record, reference and secret files are removed";
    lines.push(line);
    const name = "refused_10", uid = uidOf(i++);
    const { seat, retirements, deprovisions, adopted } = await start(name, uid, refusalOf(name, uid, "revoked"), { asked: ["sleep"], locked: true });
    const disk = onDisk(name), secrets = secretsLeft(name);
    grade(line, seat.claims === 1 && seat.stops === 1 && !seat.running && retirements.length === 1 && deprovisions === 1 && !disk.record && !disk.reference && secrets === 0 && !adopted,
      { claims: seat.claims, stops: seat.stops, running: seat.running, retirements: retirements.length, deprovisions, ...disk, secrets, adopted });
  }
  {
    const line = "W1 a refused seat whose retirement cannot be written down is cleaned up once and keeps its record, and the next check leaves it to that retirement";
    lines.push(line);
    const name = `unwritten_${i}`, uid = uidOf(i++);
    const { seat, deprovisions, authorityChecks } = await start(name, uid, refusalOf(name, uid, "revoked"), { written: false });
    const disk = onDisk(name);
    grade(line, authorityChecks === 1 && seat.claims === 1 && seat.stops === 1 && deprovisions === 1 && disk.record && disk.reference,
      { authorityChecks, claims: seat.claims, stops: seat.stops, deprovisions, ...disk });
  }
  if (process.platform === "linux") {
    const line = "P1 a typed refusal of a seat with a live retained control endpoint sends that endpoint no request";
    lines.push(line);
    const name = `probed_${i}`, uid = uidOf(i++);
    const socketDir = makeSeatRoot("cotal-atr-ctl-");
    const control: ControlEndpoint = { path: join(socketDir, "c.sock"), token: "p1-control-key", version: CONTROL_PROTOCOL_VERSION };
    let connections = 0, sessionReads = 0;
    const server = startControlServer({} as MeshAgent, control, async () => ({}), { onSession: () => { sessionReads++; return "p1-session"; } });
    server.on("connection", () => { connections++; });
    await new Promise<void>((resolve, reject) => { server.once("listening", () => resolve()); server.once("error", reject); });
    try {
      writeRetainedControlRecord(root, { version: 1, space, name, lifecycleUid: uid, instanceId: INSTANCE, control });
      const { seat, deprovisions, adopted } = await start(name, uid, refusalOf(name, uid, "revoked"));
      grade(line, connections === 0 && seat.stops === 1 && deprovisions === 1 && !adopted,
        { connections, sessionReads, stops: seat.stops, deprovisions, adopted });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(socketDir, { recursive: true, force: true });
    }
  } else console.log(`P1 not run on ${process.platform}: the control endpoint is a Linux socket here`);
  const guards: Array<[string, Error | "unknown-lifecycle"]> = [
    ["U1 guard: an untyped refusal leaves the seat unclaimed, running, and its record and reference on disk", new Error("agent exchange refused: unknown agent or wrong secret")],
    ["U2 guard: a timeout reading the authority does the same", Object.assign(new Error("the retained-agent validation timed out"), { code: "ETIMEDOUT" })],
    ["U3 guard: the answer that the service does not know the lifecycle does the same", "unknown-lifecycle"],
  ];
  for (const [line, failure] of guards) {
    lines.push(line);
    const name = `untyped_${i}`, uid = uidOf(i++);
    const { seat, deprovisions, adopted, authorityChecks } = await start(name, uid, failure === "unknown-lifecycle" ? refusalOf(name, uid, failure) : failure);
    const disk = onDisk(name);
    grade(line, authorityChecks === 1 && seat.claims === 0 && seat.stops === 0 && seat.running && deprovisions === 0 && disk.record && disk.reference && !adopted,
      { authorityChecks, claims: seat.claims, stops: seat.stops, deprovisions, ...disk, adopted });
  }
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? `${error.name}: ${error.message.slice(0, 160)}` : "error"}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

let passed = 0, failed = 0;
for (const line of lines) { if (graded.get(line)) passed++; else failed++; }
console.log(`adopt typed refusal: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 && !fatal && lines.length === REMOTE_RETAINED_AGENT_REFUSAL_REASONS.length + 13 + (process.platform === "linux" ? 2 : 0) ? 0 : 1;
