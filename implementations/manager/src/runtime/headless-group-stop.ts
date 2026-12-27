import { setTimeout as delay } from "node:timers/promises";
import { GRACE_MS, processStatFields } from "@cotal-ai/seat";
import { processGroupMembers } from "@cotal-ai/workspace";
import type { AgentHandle } from "@cotal-ai/core";

const POLL_MS = 200;
const KEPT_GROUP_POLL_MS = 2_000;
const STOP_TIMEOUT_MS = 9_000;
export const headlessGroupStop = Symbol("headlessGroupStop");
type HeadlessHandle = AgentHandle & { [headlessGroupStop]?: HeadlessGroupStop };

export function trackHeadlessGroup(handle: HeadlessHandle): (() => void) | undefined {
  return handle[headlessGroupStop]?.track();
}

export class UnverifiedHeadlessGroup extends Error {}

/** A Linux headless controller's process group. After the controller exits, retain member
 * identities so a later stop cannot adopt a group just because it has the same number. */
export class HeadlessGroupStop {
  private members: Map<number, string> | undefined;
  private gone = false;
  private killed = false;
  private pending?: Promise<void>;

  constructor(private readonly pid: number) {}

  onExit(): void {
    try { this.members = this.readMembers(); }
    catch { this.members = new Map(); }
  }

  track(): (() => void) | undefined {
    if (this.gone) return undefined;
    const timer = setInterval(() => {
      try { if (!this.refresh()) clearInterval(timer); }
      catch { clearInterval(timer); }
    }, KEPT_GROUP_POLL_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  stop(graceful: boolean, terminateController: () => void): Promise<void> {
    if (this.pending) {
      if (!graceful && !this.killed) this.kill();
      return this.pending;
    }
    this.killed = false;
    if (!graceful) this.kill();
    if (graceful && !this.killed) {
      if (this.members === undefined) terminateController();
      else if (this.refresh()) this.signal("SIGTERM");
    }
    const stop = this.settle();
    this.pending = stop;
    void stop.catch(() => { if (this.pending === stop) this.pending = undefined; });
    return stop;
  }

  private async settle(): Promise<void> {
    const started = performance.now();
    while (this.refresh()) {
      const elapsed = performance.now() - started;
      if (!this.killed && elapsed >= GRACE_MS) this.kill();
      if (elapsed >= STOP_TIMEOUT_MS) throw new Error("the headless process group has not ended");
      if (this.gone) break;
      await delay(POLL_MS);
    }
  }

  private kill(): void {
    if (this.refresh()) this.signal("SIGKILL");
    this.killed = true;
  }

  private signal(signal: NodeJS.Signals): void {
    try { process.kill(-this.pid, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      this.gone = true;
    }
  }

  private refresh(): boolean {
    if (this.gone) return false;
    if (this.members === undefined) return true;
    for (;;) {
      let current: Map<number, string>;
      try { current = this.readMembers(); }
      catch { throw new UnverifiedHeadlessGroup("the original headless process group could not be verified"); }
      if (this.gone) return false;
      const known = [...this.members].filter(([pid, start]) => current.get(pid) === start);
      if (known.some(([pid, start]) => this.memberStart(pid) === start)) {
        this.members = current;
        return true;
      }
      if (known.length === 0) throw new UnverifiedHeadlessGroup("the original headless process group could not be verified");
      // The last known members ended after they were read, so the group is read again.
    }
  }

  private readMembers(): Map<number, string> {
    for (;;) {
      const pids = processGroupMembers(this.pid, true);
      if (pids.length === 0) this.gone = true;
      const members = new Map<number, string>();
      for (const pid of pids) {
        const start = this.memberStart(pid);
        if (start !== undefined) members.set(pid, start);
      }
      // Every listed process can end before its start time is read. Only a new list then shows whether the group is empty.
      if (this.gone || members.size > 0) return members;
    }
  }

  private memberStart(pid: number): string | undefined {
    const fields = processStatFields(pid);
    return fields && fields[0] !== "Z" && fields[0] !== "X" && fields[2] === String(this.pid) ? fields[19] : undefined;
  }
}
