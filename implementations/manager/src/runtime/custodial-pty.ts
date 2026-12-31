import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { discardLaunchArtifacts, type AgentHandle, type AttachSession, type LaunchSpec, type RuntimeReference } from "@cotal-ai/core";
import type { CustodialRuntime, RuntimeReapEvidence } from "./index.js";
import { adoptSeatSync, launchSeat, loadSeat, readRecord, readRecordedSeatExit, reapSeat, recordPath, seatId, unsupportedTransport, type LaunchSeatOpts, type SeatHandle, type SeatRecord } from "@cotal-ai/seat";
import { withTimeout } from "../manager-timeout.js";
import { runEnding, type EndingLaunch } from "../seat-ending.js";
import { withOriginalGroup } from "./stopped-processes.js";

/** Where custodial pty seats keep their records: `COTAL_SEAT_ROOT`, else `~/.cotal/seats`. */
export function custodyRoot(): string {
  return process.env.COTAL_SEAT_ROOT ?? join(homedir(), ".cotal", "seats");
}

/**
 * Linux custodial pty: a one-shot launcher starts a detached per-seat
 * custodian, then this process holds only a proxy AgentHandle.
 * `createRuntime("pty")` no longer spawns through this class (#1391); it uses
 * it only to adopt and reap seats a pre-repair manager left running. Spawn and
 * adopt throw the named transport error off Linux.
 */
export class CustodialPtyRuntime implements CustodialRuntime {
  readonly kind = "pty" as const;
  readonly streamsTerminal = true;
  readonly supportsRelease = true;
  readonly sleepPolicy = "stop" as const;
  /**
   * Private cache of active SeatRecords keyed by custody reference id, populated on spawn and adopt
   * and pruned on reap or release. Custody records are retained on disk across seat exit so that
   * reapSeat can verify kernel start identities and ensure the process group is gone even after a
   * manager process restarts. An unadopted reference without a pinned or on-disk record falls back
   * to fail-closed absent handling (RuntimeReapUnproven).
   */
  private readonly records = new Map<string, SeatRecord>();

  /** `assignment` names the space and Manager instance every seat this runtime launches serves, so
   *  its custodian accepts that Manager's protocol 2 claim. Without one, seats speak protocol 1. */
  constructor(
    private readonly root: string = custodyRoot(),
    private readonly assignment?: { space: string; managerInstanceId: string },
  ) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  /** Mint the custody id for a seat about to be launched. Nothing is written here: the id names a
   *  directory the custodian creates at launch, so a reserved id that is never spawned reaps as
   *  `absent`. The manager records this reference durably before it calls {@link spawn}. */
  reserve(): RuntimeReference {
    if (process.platform !== "linux") throw unsupportedTransport();
    return { kind: this.kind, id: seatId() };
  }

  spawn(name: string, spec: LaunchSpec, cwd: string, reference?: RuntimeReference): AgentHandle {
    return this.spawnWrapped(name, spec, cwd, reference, undefined);
  }

  /** {@link spawn}, with the custodian started through `wrapper` (see `LaunchSeatOpts.wrapper`), and held
   *  for the next claim after its holder releases it when `holdLifecycleUid` is given. */
  spawnWrapped(name: string, spec: EndingLaunch, cwd: string, reference: RuntimeReference | undefined, wrapper: LaunchSeatOpts["wrapper"], holdLifecycleUid?: string, workScope?: LaunchSeatOpts["workScope"]): AgentHandle {
    try {
      if (spec.headless) throw new Error("The custodial terminal runtime cannot supervise a headless connector.");
      if (process.platform !== "linux") throw unsupportedTransport();
      if (reference !== undefined && reference.kind !== "pty")
        throw new Error(`cannot spawn under runtime kind "${reference.kind}" with pty`);
    } catch (e) {
      // Refused before any process exists, so no child will read the launch's files (core
      // launch-artifacts). Every later refusal is launchSeat's, which removes them the same way.
      discardLaunchArtifacts(spec.artifacts);
      throw e;
    }
    const rec = launchSeat({
      root: this.root,
      name,
      spec: { command: spec.command, args: spec.args, env: spec.env ?? {}, confirm: spec.confirm, confirmBefore: spec.confirmBefore, confirmReady: spec.confirmReady, confirmBlockers: spec.confirmBlockers, artifacts: spec.artifacts },
      cwd,
      ...(reference ? { id: reference.id } : {}),
      ...this.assignment,
      ...(wrapper ? { wrapper } : {}),
      workScope,
      ending: spec[runEnding],
      ...(holdLifecycleUid === undefined ? {} : { holdLifecycleUid }),
    });
    return this.claimRecord(rec);
  }

  adopt(reference: RuntimeReference): AgentHandle {
    if (process.platform !== "linux") throw unsupportedTransport();
    if (reference.kind !== "pty") throw new Error(`cannot adopt runtime kind "${reference.kind}" with pty`);
    const rec = loadSeat(this.root, reference.id);
    return this.claimRecord(rec);
  }

  async claimRunning(record: SeatRecord): Promise<AgentHandle & Pick<SeatHandle, "close" | "onSuperseded">> {
    const handle = this.claimRecord(record);
    try {
      const claim = await withTimeout(handle.custody(), 4_000, "the custodian did not confirm the seat claim in time");
      if (claim.protocol !== 2 || handle.status() !== "running") throw new Error("the custodian did not confirm a running seat under this Manager's claim");
      return handle;
    } catch (error) {
      handle.close();
      throw error;
    }
  }

  private claimRecord(rec: SeatRecord) {
    const seat = adoptSeatSync(rec);
    this.records.set(rec.id, rec);
    return withOriginalGroup({
      ...seat,
      close: () => {
        if (this.records.get(rec.id) === rec) this.records.delete(rec.id);
        seat.close();
      },
      release: () => {
        this.records.delete(rec.id);
        seat.release();
      },
      releaseConfirmed: (timeoutMs?: number) => {
        this.records.delete(rec.id);
        return seat.releaseConfirmed(timeoutMs);
      },
    }, rec.childPid);
  }

  async reap(reference: RuntimeReference): Promise<RuntimeReapEvidence> {
    if (process.platform !== "linux") throw unsupportedTransport();
    if (reference.kind !== "pty") throw new Error(`cannot reap runtime kind "${reference.kind}" with pty`);
    const pinnedRecord = this.records.get(reference.id);
    const evidence = await reapSeat(this.root, reference.id, { pinnedRecord });
    if (evidence.outcome === "reaped") {
      this.records.delete(reference.id);
    }
    return evidence.outcome === "absent" ? { outcome: "absent" } : { outcome: "reaped", detail: evidence.detail };
  }
}

export type { AttachSession };

export function custodyStopWasRequested(reference: RuntimeReference | undefined): boolean {
  return process.platform === "linux" && reference?.kind === "pty" && /^[a-f0-9]{32}$/.test(reference.id) &&
    readRecordedSeatExit(custodyRoot(), reference.id)?.requested === true;
}

export function observedCustodyExit(reference: RuntimeReference, assignment: { name: string; space: string; instanceId: string }): AgentHandle | undefined {
  if (process.platform !== "linux" || reference.kind !== "pty") return undefined;
  try {
    const root = custodyRoot();
    const record = readRecord(recordPath(root, reference.id));
    if (record.name !== assignment.name || record.space !== assignment.space || record.managerInstanceId !== assignment.instanceId) return undefined;
    const exit = readRecordedSeatExit(root, reference.id);
    if (!exit || exit.requested) return undefined;
    return withOriginalGroup({
      kind: "pty", reference, name: record.name, pid: record.childPid,
      status: () => "exited", exitInfo: () => exit, stop: () => {}, interrupt: () => {},
      waitForExit: async () => {}, attach: () => { throw new Error("the original process exited"); },
    }, record.childPid);
  } catch { return undefined; }
}
