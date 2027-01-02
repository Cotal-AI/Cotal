/**
 * Adopting a released custodied seat never reaps a live custodian when `runtime.adopt` throws,
 * and still reaps a seat whose custodian is proved gone (`implementations/manager/smoke/adopt-failure-keeps-seat.smoke.ts`).
 *
 * Cells:
 *  - C1 live-custodian-keeps-seat: `runtime.adopt` throws while the custodian answers -> no reap/signal, custodian and child stay live, seat record and `.runtime-ref` stay on disk.
 *  - C2 gone-custodian-reaped: custodian proved gone -> reaped as today, custody record removed, lifecycle retired.
 *  - C7 adopted-seat-names-its-start-mode: the record of an adopted Claude Code seat goes on naming the permission mode it was started in.
 *  - C8 unreadable-reference-waits: an agent whose released reference cannot be read counts as being taken over until it is read.
 *  - C9 held-record-waits: an agent whose process has custody here counts as being taken over while its seat record is held back.
 *  - C3 to C6: an ended record holds its exact released seat until custody exit is proved and retirement is recorded.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RuntimeReference } from "@cotal-ai/core";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { identityVerdict, readRecord, recordPath, SeatClient } from "@cotal-ai/seat";
import { Preservation, type PreservationDeps } from "../src/preservation.js";
import { checkSeatRecordLaunch, HeldSeatRecordError, readReleasedSeatReference, readSeatRecord, releasedSeatReferencePath, seatRecordPath, writeEndedSeatRecord, writeReleasedSeatReference, writeSeatRecord } from "../src/resume.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import { HostedPtyRuntime } from "../src/runtime/hosted-pty.js";
import type { ManagerConfig } from "../src/manager-config.js";
import type { ManagerStartState } from "../src/manager-start-state.js";
import type { ManagedAgent, ManagerResumeAgent } from "../src/manager.js";
import { retainedAccess } from "../src/retained-access.js";

if (process.platform !== "linux") skipSuite("linux-only");

const LINES = [
  "C1 live-custodian-keeps-seat",
  "C2 gone-custodian-reaped",
  "C3 ended-record-keeps-unresolved-custody",
  "C4 ended-record-retires-exact-proved-exit",
  "C5 ended-record-leaves-other-lifecycle-alone",
  "C6 ended-record-retries-when-custody-cannot-be-proved",
  "C7 adopted-seat-names-its-start-mode",
  "C8 unreadable-reference-waits",
  "C9 held-record-waits",
] as const;

type Line = (typeof LINES)[number];
const graded = new Map<Line, boolean>();

function grade(line: Line, ok: boolean, counts: Record<string, number | boolean>): void {
  graded.set(line, ok);
  const summary = Object.entries(counts)
    .map(([key, value]) => `${key}=${typeof value === "boolean" ? (value ? 1 : 0) : value}`)
    .join(" ");
  console.log(`${ok ? "PASS" : "FAIL"} ${line}${summary ? ` ${summary}` : ""}`);
}

const UID_LIVE = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const UID_GONE = "bbbbbbbbbbbbbbbbbbbbbbbbbb";
const DIGEST = createHash("sha256").update("adopt-guard").digest("hex");

function seatEntry(root: string, name: string, uid: string) {
  const persona = join(root, ".cotal", "personas", `${name}.yaml`);
  const credsDir = join(root, ".cotal", "agent-creds", "demo");
  const token = join(credsDir, `${name}-${uid}.token`);
  const sentinel = join(credsDir, `${name}-${uid}.sentinel`);
  const health = join(credsDir, `${name}-${uid}.health`);
  for (const file of [persona, token, sentinel]) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, "adopt-guard", { mode: 0o600 });
  }
  return {
    space: "demo",
    name,
    role: "worker",
    identity: {
      mode: "user" as const,
      owner: "owner1",
      actor: name,
      lifecycleUid: uid,
      actorToken: { kind: "file" as const, path: token, sha256: DIGEST },
      sentinelCredential: { kind: "file" as const, path: sentinel, sha256: DIGEST },
      health: { kind: "file" as const, path: health },
    },
    launch: {
      connector: "pi",
      runtime: "pty",
      cwd: root,
      source: { kind: "persona" as const, ref: name, configPath: persona, configSha256: DIGEST },
      allowSubscribe: ["general"],
      events: false,
    },
    dependencies: [persona],
    spawner: "owner1.cli",
    startedAt: "2026-12-14T00:00:00.000Z",
  };
}

async function until(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

async function custodianHealthy(seatRoot: string, id: string): Promise<boolean> {
  const file = recordPath(seatRoot, id);
  if (!existsSync(file)) return false;
  const client = new SeatClient(readRecord(file));
  try {
    await client.connect();
    const health = await client.health();
    return health.status === "running";
  } catch {
    return false;
  } finally {
    client.close();
  }
}

const savedSeatRoot = process.env.COTAL_SEAT_ROOT;
const seatRoot = mkdtempSync(join(tmpdir(), "cs-ag-"));
const wsRoot1 = mkdtempSync(join(tmpdir(), "cw-ag1-"));
const wsRoot2 = mkdtempSync(join(tmpdir(), "cw-ag2-"));
process.env.COTAL_SEAT_ROOT = seatRoot;

const rt = new CustodialPtyRuntime(seatRoot, { space: "demo", managerInstanceId: "inst" });
const ownedRefs: RuntimeReference[] = [];
const ownedPids: number[] = [];
let fatal = false;

function isHeld(run: () => void): boolean {
  try { run(); return false; }
  catch (error) { return error instanceof HeldSeatRecordError; }
}

/** A Manager whose runtime hands back the named seat as running. A hosted one also looks for seats by their custody. */
function adopting(root: string, space: string, name: string, instanceId: string, hosted = false) {
  const agents = new Map<string, ManagedAgent>();
  const runtime = { kind: "pty" as const, adopt: (reference: RuntimeReference) => ({ name, kind: "pty", reference, status: () => "running", stop: () => {}, release: () => {} }) };
  const deps = {
    agents: () => agents,
    recordedRuntime: async () => runtime,
    runtimeFor: () => Object.create(HostedPtyRuntime.prototype) as HostedPtyRuntime,
    fileDigest: (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex"),
    retirementPending: () => false,
    validateRetainedAuthority: async (entry: ManagerResumeAgent) => ({ access: retainedAccess(entry.launch) }),
    watchExit: () => {},
  } as unknown as PreservationDeps;
  const config = { workspaceRoot: root, space, ...(hosted ? { execution: "runtime", remoteAuthority: {} } : { execution: "local" }) } as unknown as ManagerConfig;
  const preservation = new Preservation(config, deps, { managerInstanceId: instanceId, userMode: true } as unknown as ManagerStartState, { seatStop: {} as never });
  return { agents, preservation };
}

async function checkUnreadableReference() {
  const root = wsRoot2, space = "demo", name = "unreadSeat", instanceId = "inst", uid = "dddddddddddddddddddddddddd";
  writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: [], agent: seatEntry(root, name, uid) });
  writeReleasedSeatReference(root, space, name, { version: "cotal-released-seat/v1", lifecycleUid: uid, kind: "pty", id: "d".repeat(32) });
  const file = releasedSeatReferencePath(root, space, name), bytes = readFileSync(file);
  writeFileSync(file, "{", { mode: 0o600 });
  const { agents, preservation } = adopting(root, space, name, instanceId);
  await preservation.adoptReleasedSeats();
  const waits = !agents.has(name) && preservation.takingOver(name, uid), othersDoNot = !preservation.takingOver("absentSeat", uid);
  writeFileSync(file, bytes, { mode: 0o600 });
  await preservation.adoptReleasedSeats();
  preservation.stopReleasedAdoptionRetry();
  const adopted = agents.has(name), settled = !preservation.takingOver(name, uid);
  grade(LINES[7], waits && othersDoNot && adopted && settled, { waits, othersDoNot, adopted, settled });
}

async function checkHeldRecord() {
  const root = wsRoot2, space = "demo", name = "heldSeat", instanceId = "inst", uid = "eeeeeeeeeeeeeeeeeeeeeeeeee";
  const handle = rt.spawn(name, { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } }, root);
  const ref = handle.reference!;
  ownedRefs.push(ref);
  const custodyFile = recordPath(seatRoot, ref.id), custodyBytes = readFileSync(custodyFile), rec = readRecord(custodyFile);
  ownedPids.push(rec.custodianPid, rec.childPid);
  handle.release?.();
  writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: [], agent: seatEntry(root, name, uid) });
  const file = seatRecordPath(root, space, name), bytes = readFileSync(file);
  const { agents, preservation } = adopting(root, space, name, instanceId, true);
  try {
    writeFileSync(custodyFile, JSON.stringify({ ...rec, lifecycleUid: uid }), { mode: 0o600 });
    writeFileSync(file, JSON.stringify({ ...JSON.parse(bytes.toString("utf8")), version: "cotal-seat-record/v9" }), { mode: 0o600 });
    const held = isHeld(() => readSeatRecord(root, space, name));
    await preservation.adoptReleasedSeats();
    const waits = !agents.has(name) && preservation.takingOver(name, uid), othersDoNot = !preservation.takingOver(name, UID_GONE);
    writeFileSync(file, bytes, { mode: 0o600 });
    await preservation.adoptReleasedSeats();
    const settled = !preservation.takingOver(name, uid);
    grade(LINES[8], held && waits && othersDoNot && settled, { held, waits, othersDoNot, settled });
  } finally {
    preservation.stopReleasedAdoptionRetry();
    writeFileSync(custodyFile, custodyBytes, { mode: 0o600 });
  }
}

async function checkAdoptedStartMode() {
  const root = wsRoot2, space = "demo", name = "modeSeat", instanceId = "inst", uid = "cccccccccccccccccccccccccc";
  const file = join(root, ".cotal", "run", "inline", `${uid}.claude-permission-mode.auto`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, "", { mode: 0o600 });
  const { launch, dependencies, ...rest } = seatEntry(root, name, uid);
  writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: [],
    agent: { ...rest, launch: { ...launch, connector: "claude", unresolvedLaunchOptionKeys: ["permission-mode"] }, dependencies: [...dependencies, file] } });
  writeReleasedSeatReference(root, space, name, { version: "cotal-released-seat/v1", lifecycleUid: uid, kind: "pty", id: "c".repeat(32) });
  const { agents, preservation } = adopting(root, space, name, instanceId);
  await preservation.adoptReleasedSeats();
  preservation.stopReleasedAdoptionRetry();
  const adopted = agents.has(name), named = agents.get(name)?.launch.claudePermissionMode === "auto";
  grade(LINES[6], adopted && named, { adopted, named });
}

async function checkEndedRelease() {
  const root = wsRoot1, space = "demo", name = "endedSeat", instanceId = "inst";
  const handle = rt.spawn(name, { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } }, root);
  const ref = handle.reference!;
  ownedRefs.push(ref);
  const custodyFile = recordPath(seatRoot, ref.id);
  const custodyBytes = readFileSync(custodyFile);
  const rec = readRecord(custodyFile);
  ownedPids.push(rec.custodianPid, rec.childPid);
  handle.release?.();

  const agent = seatEntry(root, name, UID_LIVE);
  const pointer = { version: "cotal-released-seat/v1" as const, lifecycleUid: UID_LIVE, kind: "pty", id: ref.id };
  writeReleasedSeatReference(root, space, name, pointer);
  writeEndedSeatRecord(root, instanceId, agent);
  const path = seatRecordPath(root, space, name);
  const endedBytes = readFileSync(path);
  const pointerKept = () => readReleasedSeatReference(root, space, name)?.id === ref.id;

  let adoptCalls = 0;
  let reapCalls = 0;
  let retirementAttempts = 0;
  let journalAllowed = false;
  let exactJournal = false;
  const agents = new Map<string, ManagedAgent>();
  const runtime = {
    kind: "pty" as const,
    adopt: () => { adoptCalls++; throw new Error("fixture does not adopt ended seats"); },
    reap: () => { reapCalls++; throw new Error("fixture does not reap ended seats"); },
  };
  const config = { workspaceRoot: root, space, execution: "local" } as unknown as ManagerConfig;
  const state = { managerInstanceId: instanceId, userMode: true } as ManagerStartState;
  const deps = {
    agents: () => agents,
    runtimeFor: () => runtime,
    retirementPending: () => false,
    recordPendingRetirement: (target: { name: string; id: string; lifecycleUid: string }, exited: boolean) => {
      retirementAttempts++;
      exactJournal = target.name === name && target.id === `owner1.${name}` && target.lifecycleUid === UID_LIVE && exited && pointerKept();
      return journalAllowed;
    },
  } as unknown as PreservationDeps;
  async function scansAgain(): Promise<boolean> {
    const preservation = new Preservation(config, deps, state, { seatStop: {} as never });
    try {
      const next = await preservation["scanReleasedSeats"](false);
      return Number.isFinite(next) && preservation["releasedAdoptions"].has(name);
    } finally { preservation.stopReleasedAdoptionRetry(); }
  }

  const liveRetry = await scansAgain();
  const launchHeld = isHeld(() => checkSeatRecordLaunch(root, space, name));
  const successor = { ...agent, identity: { ...agent.identity, lifecycleUid: UID_GONE } };
  const liveWriteHeld = isHeld(() => writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: [], agent: successor }));
  writeFileSync(path, endedBytes, { mode: 0o600 });
  const endedWriteHeld = isHeld(() => writeEndedSeatRecord(root, instanceId, successor));
  writeFileSync(path, endedBytes, { mode: 0o600 });
  const stillRunning = await custodianHealthy(seatRoot, ref.id);
  grade(LINES[2], liveRetry && launchHeld && liveWriteHeld && endedWriteHeld && pointerKept() && stillRunning &&
    adoptCalls === 0 && reapCalls === 0 && retirementAttempts === 0 && agents.size === 0,
  { liveRetry, launchHeld, liveWriteHeld, endedWriteHeld, stillRunning, adoptCalls, reapCalls, retirementAttempts });

  writeReleasedSeatReference(root, space, name, { ...pointer, lifecycleUid: UID_GONE });
  const otherRetried = await scansAgain();
  const otherKept = readReleasedSeatReference(root, space, name)?.lifecycleUid === UID_GONE;
  grade(LINES[4], !otherRetried && otherKept && retirementAttempts === 0 && adoptCalls === 0 && reapCalls === 0,
    { otherRetried, otherKept, retirementAttempts, adoptCalls, reapCalls });
  writeReleasedSeatReference(root, space, name, pointer);

  const foreignBoot = rec.bootId === "11111111-1111-4111-8111-111111111111"
    ? "22222222-2222-4222-8222-222222222222" : "11111111-1111-4111-8111-111111111111";
  rmSync(custodyFile);
  try {
    const missingRetry = await scansAgain();
    writeFileSync(custodyFile, JSON.stringify({ ...rec, managerInstanceId: "another-manager" }), { mode: 0o600 });
    const mismatchedCustodyRetry = await scansAgain();
    writeFileSync(custodyFile, JSON.stringify({ ...rec, bootId: foreignBoot }), { mode: 0o600 });
    const unverifiedBootRetry = await scansAgain();
    const kept = pointerKept();
    grade(LINES[5], missingRetry && mismatchedCustodyRetry && unverifiedBootRetry && kept && retirementAttempts === 0 && adoptCalls === 0 && reapCalls === 0,
      { missingRetry, mismatchedCustodyRetry, unverifiedBootRetry, kept, retirementAttempts, adoptCalls, reapCalls });
  } finally { writeFileSync(custodyFile, custodyBytes, { mode: 0o600 }); }

  const ending = rt.adopt(ref);
  ending.stop({ graceful: false });
  await ending.waitForExit!();
  ending.release?.();
  const gone = await until(() => rec.custodianStart !== undefined && rec.childStart !== undefined &&
    identityVerdict(rec.custodianPid, rec.custodianStart) === "gone" && identityVerdict(rec.childPid, rec.childStart) === "gone", 10_000);
  const refusedRetry = await scansAgain();
  const keptBeforeJournal = pointerKept();
  journalAllowed = true;
  const retriedAfterJournal = await scansAgain();
  const pointerRemoved = readReleasedSeatReference(root, space, name) === undefined;
  const endedRetained = readSeatRecord(root, space, name)?.state === "ended";
  const reusable = !isHeld(() => checkSeatRecordLaunch(root, space, name));
  grade(LINES[3], gone && refusedRetry && keptBeforeJournal && !retriedAfterJournal && exactJournal &&
    retirementAttempts === 2 && pointerRemoved && endedRetained && reusable && adoptCalls === 0 && reapCalls === 0,
  { gone, refusedRetry, keptBeforeJournal, retriedAfterJournal, exactJournal, retirementAttempts, pointerRemoved, endedRetained, reusable, adoptCalls, reapCalls });
}

try {
  // C1: runtime.adopt throws while the custodian answers -> no reap/signal, custodian and child stay live, record and .runtime-ref kept.
  {
    const handle = rt.spawn(
      "liveSeat",
      { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } },
      wsRoot1,
    );
    const ref = handle.reference!;
    ownedRefs.push(ref);
    const rec = readRecord(recordPath(seatRoot, ref.id));
    ownedPids.push(rec.custodianPid, rec.childPid);
    handle.release?.();

    const healthyBefore = await custodianHealthy(seatRoot, ref.id);
    writeSeatRecord(wsRoot1, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(wsRoot1, "liveSeat", UID_LIVE) });
    writeReleasedSeatReference(wsRoot1, "demo", "liveSeat", { version: "cotal-released-seat/v1", lifecycleUid: UID_LIVE, kind: "pty", id: ref.id });

    const agents = new Map<string, ManagedAgent>();
    let adoptCalls = 0;
    let reapCalls = 0;
    let watchCalls = 0;
    const runtime = {
      kind: "pty" as const,
      adopt: () => { adoptCalls++; throw new Error("custodian claim refused transiently"); },
      reap: (target: RuntimeReference) => {
        reapCalls++;
        return rt.reap(target);
      },
    };
    const config = { workspaceRoot: wsRoot1, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
    const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
    const deps = {
      agents: () => agents,
      recordedRuntime: async () => runtime,
      fileDigest: (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex"),
      retirementPending: () => false,
      validateRetainedAuthority: async (entry: ManagerResumeAgent) => ({ access: retainedAccess(entry.launch) }),
      watchExit: () => { watchCalls++; },
    } as unknown as PreservationDeps;
    const preservation = new Preservation(config, deps, state, { seatStop: {} as never });

    await preservation.adoptReleasedSeats();

    const custodianLive = rec.custodianStart !== undefined && identityVerdict(rec.custodianPid, rec.custodianStart) === "live";
    const childLive = rec.childStart !== undefined && identityVerdict(rec.childPid, rec.childStart) === "live";
    const healthyAfter = await custodianHealthy(seatRoot, ref.id);
    const recordKept = readSeatRecord(wsRoot1, "demo", "liveSeat") !== undefined;
    const refKept = readReleasedSeatReference(wsRoot1, "demo", "liveSeat") !== undefined;
    const ok =
      healthyBefore &&
      adoptCalls === 1 &&
      reapCalls === 0 &&
      custodianLive &&
      childLive &&
      healthyAfter &&
      recordKept &&
      refKept &&
      agents.size === 0 &&
      watchCalls === 0;
    grade(LINES[0], ok, {
      healthyBefore,
      adoptCalls,
      reapCalls,
      custodianLive,
      childLive,
      healthyAfter,
      recordKept,
      refKept,
      agents: agents.size,
      watchCalls,
    });
  }

  // C2: custodian proved gone -> reaped as today, custody record removed, lifecycle retired.
  {
    const handle = rt.spawn(
      "goneSeat",
      { command: process.execPath, args: ["-e", "process.exit(0)"], env: { PATH: process.env.PATH ?? "" } },
      wsRoot2,
    );
    const ref = handle.reference!;
    ownedRefs.push(ref);
    const recFile = recordPath(seatRoot, ref.id);
    const rec = readRecord(recFile);
    ownedPids.push(rec.custodianPid, rec.childPid);
    handle.release?.();

    const custodianGone = await until(
      () =>
        rec.custodianStart !== undefined &&
        identityVerdict(rec.custodianPid, rec.custodianStart) === "gone" &&
        (rec.childStart === undefined || identityVerdict(rec.childPid, rec.childStart) === "gone"),
      10_000,
    );
    // Remove exit.json once the custodian process itself is proved gone so this cell exercises the custodian-gone branch.
    rmSync(join(dirname(recFile), "exit.json"), { force: true });

    writeSeatRecord(wsRoot2, { version: "cotal-seat-record/v1", instanceId: "inst", crashes: [], agent: seatEntry(wsRoot2, "goneSeat", UID_GONE) });
    writeReleasedSeatReference(wsRoot2, "demo", "goneSeat", { version: "cotal-released-seat/v1", lifecycleUid: UID_GONE, kind: "pty", id: ref.id });

    const agents = new Map<string, ManagedAgent>();
    let reapCalls = 0;
    let watchCalls = 0;
    const runtime = {
      kind: "pty" as const,
      adopt: (target: RuntimeReference) => rt.adopt(target),
      reap: (target: RuntimeReference) => {
        reapCalls++;
        return rt.reap(target);
      },
    };
    const config = { workspaceRoot: wsRoot2, space: "demo", execution: "local", preserveStopTimeoutMs: 5_000 } as unknown as ManagerConfig;
    const state = { managerInstanceId: "inst", userMode: true } as unknown as ManagerStartState;
    const deps = {
      agents: () => agents,
      recordedRuntime: async () => runtime,
      fileDigest: (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex"),
      retirementPending: () => false,
      validateRetainedAuthority: async (entry: ManagerResumeAgent) => ({ access: retainedAccess(entry.launch) }),
      watchExit: () => { watchCalls++; },
    } as unknown as PreservationDeps;
    const preservation = new Preservation(config, deps, state, { seatStop: {} as never });

    await preservation.adoptReleasedSeats();

    const recordRemoved = !existsSync(recFile);
    const retired = agents.get("goneSeat")?.handle.status() === "exited";
    const ok = custodianGone && reapCalls === 1 && recordRemoved && retired && watchCalls === 1;
    grade(LINES[1], ok, {
      custodianGone,
      reapCalls,
      recordRemoved,
      retired,
      watchCalls,
    });
  }
  await checkEndedRelease();
  await checkAdoptedStartMode();
  await checkUnreadableReference();
  await checkHeldRecord();
} catch {
  fatal = true;
  console.log("FATAL adopt-failure-keeps-seat aborted");
} finally {
  // Clean up only the exact seats started by this run; never signal by pattern.
  for (const ref of ownedRefs) {
    if (!existsSync(recordPath(seatRoot, ref.id))) continue;
    try {
      const cleanup = rt.adopt(ref);
      cleanup.stop({ graceful: false });
      await cleanup.waitForExit?.().catch(() => {});
    } catch {
      /* seat already exited or custodian gone; reap cleans the record */
    }
    await rt.reap(ref).catch(() => {});
  }
  if (savedSeatRoot === undefined) delete process.env.COTAL_SEAT_ROOT;
  else process.env.COTAL_SEAT_ROOT = savedSeatRoot;
  rmSync(seatRoot, { recursive: true, force: true });
  rmSync(wsRoot1, { recursive: true, force: true });
  rmSync(wsRoot2, { recursive: true, force: true });
}

let passed = 0;
let failed = 0;
let notReached = 0;
for (const line of LINES) {
  const result = graded.get(line);
  if (result === undefined) {
    notReached++;
    console.log(`NOT REACHED ${line}`);
  } else if (result) {
    passed++;
  } else {
    failed++;
  }
}
console.log(`adopt-failure-keeps-seat: ${passed} passed, ${failed} failed, ${notReached} not reached (trackedPids=${ownedPids.length})`);
emitSentinel({ passed, failed: failed + notReached });
process.exit(failed === 0 && notReached === 0 && !fatal ? 0 : 1);
