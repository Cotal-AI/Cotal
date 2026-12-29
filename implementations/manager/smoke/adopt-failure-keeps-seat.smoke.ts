/**
 * Adopting a released custodied seat never reaps a live custodian when `runtime.adopt` throws,
 * and still reaps a seat whose custodian is proved gone (`implementations/manager/smoke/adopt-failure-keeps-seat.smoke.ts`).
 *
 * Cells:
 *  - C1 live-custodian-keeps-seat: `runtime.adopt` throws while the custodian answers -> no reap/signal, custodian and child stay live, seat record and `.runtime-ref` stay on disk.
 *  - C2 gone-custodian-reaped: custodian proved gone -> reaped as today, custody record removed, lifecycle retired.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RuntimeReference } from "@cotal-ai/core";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { identityVerdict, readRecord, recordPath, SeatClient } from "@cotal-ai/seat";
import { Preservation, type PreservationDeps } from "../src/preservation.js";
import { readReleasedSeatReference, readSeatRecord, writeReleasedSeatReference, writeSeatRecord } from "../src/resume.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import type { ManagerConfig } from "../src/manager-config.js";
import type { ManagerStartState } from "../src/manager-start-state.js";
import type { ManagedAgent, ManagerResumeAgent } from "../src/manager.js";
import { retainedAccess } from "../src/retained-access.js";

if (process.platform !== "linux") skipSuite("linux-only");

const LINES = [
  "C1 live-custodian-keeps-seat",
  "C2 gone-custodian-reaped",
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

const rt = new CustodialPtyRuntime(seatRoot);
const ownedRefs: RuntimeReference[] = [];
const ownedPids: number[] = [];
let fatal = false;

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
