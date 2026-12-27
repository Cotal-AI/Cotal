import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEV_OWNER, managedRetirementOpId, parsePrincipalKey, principalKey, rejectionText, spawnNameError, writeSecretFileAtomic, type AgentHandle } from "@cotal-ai/core";
import { z } from "zod";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerStartState } from "./manager-start-state.js";
import { RELEASED_REFUSAL_STEPS_MS, RELEASED_RETRY_STEPS_MS, retainedRetry, retryDelay } from "./released-adoption-retry.js";
import { readOwnedPrivateFile, readReleasedSeatReference, readSeatRecord } from "./resume.js";
import type { RetirementHold, TeardownTarget } from "./retirement.js";
import { exitProof } from "./runtime/index.js";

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
  /** Whether the agent's process was proved to have ended. Until then the file and the seat record stay. */
  exited: z.boolean(),
});
type PendingRetirement = z.infer<typeof pendingRetirement>;

interface Entry {
  record: PendingRetirement;
  target: TeardownTarget;
  /** Keeps the name while no other hold does. */
  hold: RetirementHold;
  /** The agent's process, where this Manager stopped it. */
  handle?: AgentHandle;
  retryAt: number;
  failures: number;
  /** The service answered the last attempt without confirming the retirement. */
  answered?: boolean;
  /** The service confirmed the retirement before the exit was proved. */
  confirmed?: boolean;
  /** The service confirmed a later agent of the same principal, so it holds this one as retired. */
  replaced?: boolean;
  /** What was already said about this retirement, so a repeat stays silent. */
  said: Set<string>;
}

export interface PendingRetirementsDeps {
  /** Counts one attempt as lifecycle work, or undefined while the Manager admits none. */
  beginLifecycle(): (() => void) | undefined;
  /** The agent this Manager runs under the name. */
  running(name: string): { lifecycleUid: string } | undefined;
  retire(target: TeardownTarget): Promise<void>;
  /** The process of the agent ended. */
  exited(target: TeardownTarget): void;
  /** The service holds the lifecycle as retired, because a later one took its principal. */
  replaced(target: TeardownTarget): void;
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
   *  only its user's intent retires it. The Manager goes on with one it could not write down, while it runs. */
  record(target: TeardownTarget, exited: boolean, handle?: AgentHandle): boolean {
    const principal = parsePrincipalKey(target.id);
    if (!principal || !this.state.userMode || !target.userOwner || target.delegated || target.delegatedHandle) return true;
    const record = {
      version: "cotal-pending-retirement/v1" as const, space: this.config.space, instanceId: this.state.managerInstanceId!, account: this.account,
      name: target.name, ...principal, lifecycleUid: target.lifecycleUid, exited,
    };
    const written = this.write(record);
    this.add(record, target, Date.now() + RELEASED_RETRY_STEPS_MS[0], handle);
    this.schedule();
    return written && exited;
  }

  private add(record: PendingRetirement, target: TeardownTarget, retryAt: number, handle?: AgentHandle): void {
    const { owner, actor, lifecycleUid } = record;
    this.entries.set(lifecycleUid, { record, target, handle, retryAt, failures: 0, said: new Set(),
      hold: { opId: managedRetirementOpId(lifecycleUid), owner, actor, target, startedAt: Date.now() } });
  }

  has(lifecycleUid: string): boolean { return this.entries.has(lifecycleUid); }
  holdOf(lifecycleUid: string): RetirementHold | undefined { return this.entries.get(lifecycleUid)?.hold; }

  /** The holds of the retirements owed, without those whose name a newer agent has. */
  *holds(): Generator<RetirementHold> {
    for (const { hold } of this.entries.values()) if (!this.succeeded(hold.target)) yield hold;
  }

  /** How many retirements keep the Manager from stopping: those of `retiring`, and those of the names held only here
   *  while the service has not answered. One that waits only for its process does not: the next Manager finds its file. */
  count(retiring: ReadonlyMap<string, RetirementHold>): number {
    const entry = ({ target }: RetirementHold) => this.entries.get(target.lifecycleUid);
    return [...retiring.values()].filter((hold) => !entry(hold)?.confirmed).length
      + [...this.holds()].filter((hold) => !retiring.has(hold.target.name) && !entry(hold)?.answered).length;
  }

  /** The process of a lifecycle written down earlier ended. Its target, and whether its seat record may go now. */
  exitProved(lifecycleUid: string): { target: TeardownTarget; confirmed: boolean; written: boolean } | undefined {
    const entry = this.entries.get(lifecycleUid);
    if (!entry || entry.record.exited) return undefined;
    entry.record.exited = true;
    return { target: entry.target, confirmed: entry.confirmed === true, written: this.write(entry.record) };
  }

  /** The service confirmed the retirement. While the exit is not proved, everything stays that leads to the process, and
   *  the answer is what is missing. */
  confirm({ name, lifecycleUid }: { name: string; lifecycleUid: string }): string | undefined {
    const entry = this.entries.get(lifecycleUid);
    if (!entry || entry.record.exited) return undefined;
    entry.confirmed = entry.answered = true;
    return `the service retired "${name}", but its process was not proved to have ended, so the name and the records of lifecycle ${lifecycleUid} stay. `
      + (entry.handle ? "NEXT: end the process; the Manager sees that by itself."
        : `NEXT: make sure that the process ended, delete ${lifecycleUid}${ENDING} and ${name}.json in .cotal/seat-records/${this.config.space}, and restart the Manager.`);
  }

  /** The service confirmed `target` as retired. It has one current lifecycle for a principal and admits the next one only
   *  after a retirement, so an earlier lifecycle of that principal is retired as well. */
  confirmedLater(target: { id: string; lifecycleUid: string }): void {
    for (const entry of this.entries.values()) {
      if (entry.target.id !== target.id || entry.target.lifecycleUid === target.lifecycleUid) continue;
      entry.replaced = true;
      if (Number.isFinite(entry.retryAt)) entry.retryAt = Date.now();
    }
    this.schedule();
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

  /** Read what an earlier Manager left, before this one accepts a start. */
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
    // The released seat of this lifecycle is taken back or ended first, and its end writes this down again.
    if (this.releasedSeat(name) === lifecycleUid) return;
    this.add(record, { id: principalKey(owner, actor).key, name, lifecycleUid, userOwner: owner }, 0);
    console.error(`• ${name}: the retirement of an agent stopped earlier (lifecycle ${lifecycleUid}) goes on${record.exited ? "" : "; its process was not proved to have ended"}`);
  }

  private releasedSeat(name: string): string | undefined {
    try {
      return readReleasedSeatReference(this.config.workspaceRoot, this.config.space, name)?.lifecycleUid;
    } catch {
      return "unreadable"; // the name may be in use
    }
  }

  /** Whether another agent has the name on this computer: one that runs, or one whose records say that it may. This
   *  decides who uses the name, and never that the earlier agent is retired. */
  private succeeded({ name }: TeardownTarget): boolean {
    let current = this.deps.running(name)?.lifecycleUid ?? this.releasedSeat(name);
    try {
      current ??= readSeatRecord(this.config.workspaceRoot, this.config.space, name)?.agent.identity.lifecycleUid;
    } catch {
      return true;
    }
    return current !== undefined && !this.entries.has(current);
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
    const release = this.deps.beginLifecycle();
    try {
      if (release && !entry.record.exited && entry.handle) await exitProof(entry.handle)?.then(() => this.deps.exited(entry.target), () => {});
      // One that is confirmed waits for its process only.
      if (release && !entry.confirmed) {
        entry.answered = false;
        await this.deps.retire(entry.target);
        if (entry.replaced && this.entries.get(entry.target.lifecycleUid) === entry) this.deps.replaced(entry.target);
      }
    } catch (e) {
      this.answeredWith(e, entry.target);
      const text = rejectionText(e);
      if (this.isNew(entry.target.lifecycleUid, text)) console.error(`! ${entry.target.name}: the retirement of lifecycle ${entry.target.lifecycleUid} did not finish and is tried again: ${text}`);
    } finally {
      release?.();
    }
    if (this.entries.get(entry.target.lifecycleUid) !== entry) return; // settled, or written down anew
    entry.retryAt = Date.now() + retryDelay(entry.answered && !entry.confirmed ? RELEASED_REFUSAL_STEPS_MS : RELEASED_RETRY_STEPS_MS, entry.failures++);
    this.schedule();
  }

  /** The service answered without confirming. The name stays held, and the pauses grow longer. */
  answered({ lifecycleUid }: { lifecycleUid: string }): void {
    const entry = this.entries.get(lifecycleUid);
    if (entry) entry.answered = true;
  }

  /** {@link answered}, when `error` is the service's refusal and not a fault on the way to it. */
  answeredWith(error: unknown, target: { lifecycleUid: string }): void {
    if (retainedRetry(new Error("", { cause: error }), this.config.space) === "refused") this.answered(target);
  }

  /** Whether a failure of this lifecycle's retirement was not said before. */
  isNew(lifecycleUid: string, text: string): boolean {
    const said = this.entries.get(lifecycleUid)?.said;
    if (said?.has(text)) return false;
    said?.add(text);
    return true;
  }

  /** The retirement is confirmed and cleaned up: nothing is owed for this lifecycle any more. */
  settle(lifecycleUid: string): void {
    try {
      rmSync(this.path(lifecycleUid), { force: true });
      this.entries.delete(lifecycleUid);
    } catch (e) {
      if (this.isNew(lifecycleUid, "file")) console.error(`! pending retirement ${this.path(lifecycleUid)} could not be removed: ${rejectionText(e)}`);
    }
  }
}
