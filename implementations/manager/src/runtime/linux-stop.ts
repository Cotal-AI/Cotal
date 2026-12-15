import { setTimeout as delay } from "node:timers/promises";
import type { AgentHandle } from "@cotal-ai/core";
import { GRACE_MS } from "@cotal-ai/seat";
import { ChildrenListUnreadable, extendRecorded, livingRecorded, recordPair, signalRecorded, type RecordedPair } from "./recorded-processes.js";

const POLL_MS = 50;
/** How long one stop keeps signalling and polling. The Manager's own bound decides when a stop is
 *  reported as unproved; a stop it has given up on goes on until every recorded process has ended or
 *  this passes. */
const SETTLE_LIMIT_MS = 60_000;

/** A handle whose stop records the seat's processes and can say which of them are still running. */
export interface RecordedStopHandle extends AgentHandle {
  /** The pids of the recorded processes still running with their recorded start field, or undefined
   *  on a platform whose stop does not record them. */
  unendedRecorded(): number[] | undefined;
}

/** The recorded processes of a handle's stop that are still running, or undefined for a runtime
 *  that stops by its launcher alone. */
export function unendedRecorded(handle: AgentHandle): number[] | undefined {
  const view = handle as Partial<RecordedStopHandle>;
  return typeof view.unendedRecorded === "function" ? view.unendedRecorded() : undefined;
}

/** Whether this handle's stop records the processes below its launcher and waits for them: a Linux
 *  in-process pty handle that can name them. Other runtimes stop the process they own. */
export function recordsItsStop(handle: AgentHandle): boolean {
  return process.platform === "linux" && handle.kind === "pty" && unendedRecorded(handle) !== undefined;
}

/**
 * The stop of an in-process Linux terminal seat. It records the launcher and the processes below it
 * before anything is signalled, signals only those recorded pairs, and settles once every one of
 * them has ended, so a stop is proved for the recorded processes and not for the launcher alone.
 *
 * It has the four calls {@link WindowsSeatStop} has, so the runtime drives both the same way. A role
 * whose parent ended before the stop is reparented and is not found: only an owned scope covers it.
 */
export class LinuxSeatStop {
  private readonly recorded = new Map<string, RecordedPair>();
  private launcher?: RecordedPair;
  private unreadable?: ChildrenListUnreadable;
  private pending?: Promise<void>;

  constructor(private readonly pid: () => number) {
    this.capture();
  }

  capture(): void {
    if (this.launcher) return;
    const pid = this.pid();
    const pair = pid > 1 ? recordPair(pid) : undefined;
    if (pair === undefined) return;
    this.launcher = pair;
    this.recorded.set(`${pair.pid}:${pair.start}`, pair);
  }

  onProcessExit(): void {}

  close(): void {}

  /** The pids of the recorded processes that are still running with their recorded start field. */
  recordedStillRunning(): number[] {
    return livingRecorded(this.recorded).map((pair) => pair.pid);
  }

  /**
   * Record, then signal, then wait. A graceMs of 0 is a forced stop. A repeated call joins the run
   * that is still going, or starts the next one over the same recorded pairs, which keep the time
   * their SIGTERM went out. The runtime's own limit for the wait is not used: the Manager bounds it.
   */
  stop(graceMs: number, _limitMs: number, ptyExit: () => Promise<void>): Promise<void> {
    if (this.pending) return this.pending;
    this.capture();
    if (this.launcher === undefined) return Promise.reject(new Error("the seat's launch process could not be recorded"));
    const run = this.settle(graceMs === 0, ptyExit);
    this.pending = run;
    void run.catch(() => {
      if (this.pending === run) this.pending = undefined;
    });
    return run;
  }

  private async settle(hard: boolean, ptyExit: () => Promise<void>): Promise<void> {
    const deadline = Date.now() + SETTLE_LIMIT_MS;
    this.unreadable = undefined;
    for (;;) {
      this.walk();
      const living = livingRecorded(this.recorded);
      if (living.length === 0) break;
      this.pass(living, hard);
      if (Date.now() >= deadline) throw new Error("recorded processes had not ended");
      await delay(POLL_MS);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ptyExit(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("the recorded processes ended but the PTY did not report exit")), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (this.unreadable) throw this.unreadable;
  }

  /** Add the children of the members still running. A children list that cannot be read is kept for
   *  the rest of this run, so the stop refuses by name once the recorded processes have ended. */
  private walk(): void {
    try {
      extendRecorded(this.recorded);
    } catch (error) {
      this.unreadable = error instanceof ChildrenListUnreadable ? error : new ChildrenListUnreadable("unreadable");
    }
  }

  /** The launcher is signalled first. The other recorded processes follow once it has ended or has
   *  had the grace, and a forced stop signals all of them at once. */
  private pass(living: RecordedPair[], hard: boolean): void {
    const launcher = this.launcher;
    const launcherEnding = launcher === undefined || !living.includes(launcher)
      || (launcher.termAt !== undefined && Date.now() - launcher.termAt >= GRACE_MS);
    for (const pair of living) {
      if (pair === launcher || hard || launcherEnding) signalRecorded(pair, hard);
    }
  }
}
