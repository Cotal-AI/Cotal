import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEV_OWNER, managedRetirementOpId, parsePrincipalKey, principalKey, rejectionText, spawnNameError, writeSecretFileAtomic } from "@cotal-ai/core";
import { z } from "zod";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerStartState } from "./manager-start-state.js";
import { RELEASED_REFUSAL_STEPS_MS, RELEASED_RETRY_STEPS_MS, retainedRetry, retryDelay } from "./released-adoption-retry.js";
import { readOwnedPrivateFile, readReleasedSeatReference, readSeatRecord } from "./resume.js";
import type { RetirementHold, TeardownTarget } from "./retirement.js";

const ENDING = ".retirement";
const token = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** A stopped agent whose retirement the auth plane has not confirmed. One private file per lifecycle, beside the
 *  seat records, so a Manager that starts later finishes the retirement. It names the lifecycle only: no secret,
 *  no path, and no seat is ever taken back from it. A Manager without this reader ignores the file. */
const pendingRetirement = z.strictObject({
  version: z.literal("cotal-pending-retirement/v1"),
  space: token,
  /** The Manager that ran the agent, and the account it asks the service with. */
  instanceId: token,
  account: token,
  // The agent's local secret files are derived from its name, so the name keeps the rule a start has.
  name: z.string().refine((name) => spawnNameError(name, { userMode: true }) === undefined, "not an agent name"),
  owner: token,
  actor: token,
  lifecycleUid: z.string().regex(/^[a-z0-9]{26,32}$/),
  /** Whether the agent's process was proved to have ended. Until then its seat record stays too. */
  exited: z.boolean(),
});
type PendingRetirement = z.infer<typeof pendingRetirement>;

interface Entry {
  record: PendingRetirement;
  target: TeardownTarget;
  retryAt: number;
  failures: number;
  /** The service answered the last attempt without confirming the retirement. */
  answered?: boolean;
  /** Found at this Manager's start, with the name held since then. */
  loaded?: boolean;
  /** What was already said about this retirement, so a repeat stays silent. */
  said: Set<string>;
}

export interface PendingRetirementsDeps {
  /** Counts one attempt as lifecycle work, or undefined while the Manager admits none. */
  beginLifecycle(): (() => void) | undefined;
  /** The agent this Manager runs under the name. */
  running(name: string): { id: string; lifecycleUid: string } | undefined;
  retire(target: TeardownTarget): Promise<void>;
  hold(name: string, hold: RetirementHold): void;
  held(name: string): RetirementHold | undefined;
  release(name: string): void;
}

/** The retirements this Manager still owes, on disk and in memory, and their retries. */
export class PendingRetirements {
  private readonly entries = new Map<string, Entry>();
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private stopped = false;

  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: PendingRetirementsDeps, private readonly state: ManagerStartState) {}

  private get dir(): string { return join(this.config.workspaceRoot, ".cotal", "seat-records", this.config.space); }
  private get account(): string { return this.config.remoteAuthority?.owner ?? DEV_OWNER; }
  private path(lifecycleUid: string): string { return join(this.dir, `${lifecycleUid}${ENDING}`); }

  /** Write down a retirement before the seat's own record goes. True when that record may go: the exit is proved
   *  and the retirement is on disk, or this lifecycle has none to write down. A delegated agent has none, since
   *  only its user's intent retires it. */
  record(target: TeardownTarget, exited: boolean): boolean {
    const principal = parsePrincipalKey(target.id);
    if (!principal || !this.state.userMode || !target.userOwner || target.delegated || target.delegatedHandle) return true;
    const record = {
      version: "cotal-pending-retirement/v1" as const, space: this.config.space, instanceId: this.state.managerInstanceId!, account: this.account,
      name: target.name, ...principal, lifecycleUid: target.lifecycleUid, exited,
    };
    if (!this.write(record)) return false;
    this.entries.set(target.lifecycleUid, { record, target, retryAt: Date.now() + RELEASED_RETRY_STEPS_MS[0], failures: 0, said: new Set() });
    this.schedule();
    return exited;
  }

  /** The process of a lifecycle written down earlier ended. True when its seat record may go now. */
  exitProved(lifecycleUid: string): boolean {
    const entry = this.entries.get(lifecycleUid);
    if (!entry || !this.write({ ...entry.record, exited: true })) return false;
    entry.record.exited = true;
    return true;
  }

  private write(record: PendingRetirement): boolean {
    const path = this.path(record.lifecycleUid);
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeSecretFileAtomic(path, `${JSON.stringify(pendingRetirement.parse(record))}\n`);
      return true;
    } catch (e) {
      console.error(`! ${record.name}: its pending retirement could not be written down (${rejectionText(e)}); its seat record stays`);
      return false;
    }
  }

  /** Read what an earlier Manager left, before this one accepts a start, and hold the names no newer agent uses. */
  load(): void {
    let files: string[];
    try {
      files = readdirSync(this.dir).filter((file) => file.endsWith(ENDING)).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`! the pending retirements could not be listed: ${rejectionText(e)}`);
      return;
    }
    for (const file of files) {
      try {
        const text = readOwnedPrivateFile(join(this.dir, file));
        if (text === undefined) throw new Error("it is not a private file of this user");
        const record = pendingRetirement.parse(JSON.parse(text));
        if (`${record.lifecycleUid}${ENDING}` !== file) throw new Error("it names another lifecycle than its file name");
        if (record.space !== this.config.space || record.instanceId !== this.state.managerInstanceId || record.account !== this.account)
          throw new Error("another Manager or account wrote it");
        this.resume(record);
      } catch (e) {
        console.error(`! pending retirement ${join(this.dir, file)} was left as it is: ${rejectionText(e)}`);
      }
    }
  }

  private resume(record: PendingRetirement): void {
    const { name, owner, actor, lifecycleUid } = record;
    let free: boolean;
    try {
      const released = readReleasedSeatReference(this.config.workspaceRoot, this.config.space, name)?.lifecycleUid;
      // The released seat of this lifecycle is taken back or ended first, and its end writes this down again.
      if (released === lifecycleUid) return;
      free = released === undefined && (this.current(name)?.lifecycleUid ?? lifecycleUid) === lifecycleUid;
    } catch {
      free = false; // the name may be in use
    }
    const target: TeardownTarget = { id: principalKey(owner, actor).key, name, lifecycleUid, userOwner: owner };
    this.entries.set(lifecycleUid, { record, target, retryAt: 0, failures: 0, loaded: true, said: new Set() });
    if (free && !this.deps.held(name)) this.deps.hold(name, { opId: managedRetirementOpId(lifecycleUid), owner, actor, target, startedAt: Date.now() });
    console.error(`• ${name}: the retirement of an agent stopped earlier (lifecycle ${lifecycleUid}) goes on${record.exited ? "" : "; its process was not proved to have ended"}`);
  }

  /** The agent that has the name on this computer: the one that runs, or the one its seat record names. */
  private current(name: string): { id: string; lifecycleUid: string } | undefined {
    const running = this.deps.running(name);
    if (running) return running;
    const seat = readSeatRecord(this.config.workspaceRoot, this.config.space, name)?.agent.identity;
    return seat && { id: seat.mode === "user" ? principalKey(seat.owner, seat.actor).key : seat.id, lifecycleUid: seat.lifecycleUid };
  }

  /** Whether a newer agent has this one's principal. The service admits it only once the earlier agent is retired. */
  private replaced({ id, name, lifecycleUid }: TeardownTarget): boolean {
    try {
      const current = this.current(name);
      return current?.id === id && current.lifecycleUid !== lifecycleUid;
    } catch {
      return false;
    }
  }

  /** Begin the retries, once this Manager is registered. */
  start(): void {
    this.started = true;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.started || this.stopped || !this.entries.size) return;
    const next = Math.min(...[...this.entries.values()].map((entry) => entry.retryAt));
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => {
      for (const entry of this.entries.values()) if (entry.retryAt <= Date.now()) void this.attempt(entry);
      this.schedule();
    }, Math.max(1, next - Date.now()));
    this.timer.unref?.();
  }

  private async attempt(entry: Entry): Promise<void> {
    entry.retryAt = Infinity; // one attempt at a time
    entry.answered = false;
    const release = this.deps.beginLifecycle();
    let cleaned = false;
    try {
      if (release) {
        await this.deps.retire(entry.target);
        cleaned = true;
      }
    } catch (e) {
      this.answeredWith(e, entry.target);
      const text = rejectionText(e);
      if (this.isNew(entry.target.lifecycleUid, text)) console.error(`! ${entry.target.name}: the retirement of lifecycle ${entry.target.lifecycleUid} did not finish and is tried again: ${text}`);
    } finally {
      release?.();
    }
    if (this.entries.get(entry.target.lifecycleUid) !== entry) return; // confirmed, or written down anew
    if (cleaned && entry.answered && this.replaced(entry.target)) {
      console.error(`retire ${entry.target.name}: lifecycle ${entry.target.lifecycleUid} was replaced by a newer agent; nothing is left to retire`);
      this.settle(entry.target.lifecycleUid);
      if (!this.entries.has(entry.target.lifecycleUid)) return;
    }
    entry.retryAt = Date.now() + retryDelay(entry.answered ? RELEASED_REFUSAL_STEPS_MS : RELEASED_RETRY_STEPS_MS, entry.failures++);
    this.schedule();
  }

  /** The service answered without confirming. It decides now whether the name may be used, so a name held only since
   *  this Manager's start is free again. */
  answered({ name, lifecycleUid }: { name: string; lifecycleUid: string }): void {
    const entry = this.entries.get(lifecycleUid);
    if (!entry) return;
    entry.answered = true;
    if (entry.loaded && this.deps.held(name)?.target.lifecycleUid === lifecycleUid) this.deps.release(name);
  }

  /** {@link answered}, when `error` is the service's refusal and not a fault on the way to it. */
  answeredWith(error: unknown, target: { name: string; lifecycleUid: string }): void {
    if (retainedRetry(new Error("", { cause: error }), this.config.space) === "refused") this.answered(target);
  }

  /** Whether a failure of this lifecycle's retirement was not said before. */
  isNew(lifecycleUid: string, text: string): boolean {
    const said = this.entries.get(lifecycleUid)?.said;
    if (said?.has(text)) return false;
    said?.add(text);
    return true;
  }

  /** The retirement is confirmed: nothing is owed for this lifecycle any more. */
  settle(lifecycleUid: string): void {
    try {
      rmSync(this.path(lifecycleUid), { force: true });
      this.entries.delete(lifecycleUid);
    } catch (e) {
      if (this.isNew(lifecycleUid, "file")) console.error(`! pending retirement ${this.path(lifecycleUid)} could not be removed: ${rejectionText(e)}`);
    }
  }
}
