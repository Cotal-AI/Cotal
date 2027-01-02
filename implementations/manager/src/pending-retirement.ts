import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEV_OWNER, isDerivedOwner, managedRetirementOpId, parsePrincipalKey, principalKey, rejectionText, spawnNameError, writeSecretFileAtomic, type AgentHandle } from "@cotal-ai/core";
import { EndingNote } from "@cotal-ai/seat";
import { z } from "zod";
import { matchingSeatEnding, requestStop } from "./seat-ending.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerStartState } from "./manager-start-state.js";
import { RELEASED_REFUSAL_STEPS_MS, RELEASED_RETRY_STEPS_MS, retainedRetry, retryDelay } from "./released-adoption-retry.js";
import { checkV2SeatRecordLaunch, readOwnedPrivateFile, readReleasedSeatReference, readSeatRecord, releasedSeatNames, releasedSeatReference, seatRecordPath } from "./resume.js";
import type { RetirementHold, TeardownTarget } from "./retirement.js";
import { exitProof, type ExecutionRuntime } from "./runtime/index.js";
import { isSameAgent, isSameReference, settleStoppedAgent, StoppedAgents, stoppedAgentOf, type StoppedAgent } from "./stopped-agents.js";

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
  provedReleasedSeat: releasedSeatReference.optional(),
}).refine((record) => !record.provedReleasedSeat || (record.exited && record.provedReleasedSeat.lifecycleUid === record.lifecycleUid), {
  path: ["provedReleasedSeat"], message: "requires proved exit of this lifecycle",
});
type PendingRetirement = z.infer<typeof pendingRetirement>;

interface Entry {
  record: PendingRetirement;
  target: TeardownTarget;
  /** Keeps the name while no other hold does. */
  hold: RetirementHold;
  /** The agent's process, where this Manager stopped it. */
  handle?: AgentHandle;
  /** What the next Manager needs to tell whether that process still runs. */
  stopped?: StoppedAgent;
  /** An earlier Manager wrote that down, and each attempt looks again whether the process ended. */
  watched?: boolean;
  retryAt: number;
  failures: number;
  /** The service answered the last attempt without confirming the retirement. */
  answered?: boolean;
  /** The service confirmed the retirement. */
  confirmed?: boolean;
  /** The file does not say yet what `record` says. */
  unsaved?: boolean;
  /** It begins later, or when the next Manager reads its file. */
  later?: boolean;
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
  /** The seat record of the agent may go. */
  recorded(target: TeardownTarget): void;
  /** The service confirmed the retirement and the process ended. */
  finish(target: TeardownTarget): void;
  /** The handles of the agents this Manager runs. */
  handles(): AgentHandle[];
  /** The runtime that opened a terminal, by its kind. */
  runtimeOf(kind: string): Promise<ExecutionRuntime>;
}

/** The retirements this Manager still owes, on disk and in memory, and their retries. */
export class PendingRetirements {
  private readonly entries = new Map<string, Entry>();
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private stopped = false;
  private readonly files: StoppedAgents;

  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: PendingRetirementsDeps, private readonly state: ManagerStartState) {
    this.files = new StoppedAgents(config);
  }

  private get dir(): string { return join(this.config.workspaceRoot, ".cotal", "seat-records", this.config.space); }
  private get account(): string { return this.config.remoteAuthority?.owner ?? DEV_OWNER; }
  private path(lifecycleUid: string): string { return join(this.dir, `${lifecycleUid}${ENDING}`); }

  /** Write down a retirement before the seat's own record goes. True when that record may go: the exit is proved
   *  and the retirement is on disk, or this lifecycle has none to write down. A delegated agent has none, since
   *  only its user's intent retires it. The Manager goes on with one it could not write down, and each retry writes again.
   *  `ordered` says that the agent was stopped on purpose, so that the next Manager may finish that stop. */
  record(target: TeardownTarget, exited: boolean, handle?: AgentHandle, ordered = false): boolean {
    const principal = parsePrincipalKey(target.id);
    if (!principal || !this.state.userMode || !target.userOwner || target.delegated || target.delegatedHandle) {
      if (target.provedReleasedSeat) throw new Error(`cannot journal the proved released custody of ${target.name} in this Manager`);
      return true;
    }
    const record = {
      version: "cotal-pending-retirement/v1" as const, space: this.config.space, instanceId: this.state.managerInstanceId!, account: this.account,
      name: target.name, ...principal, lifecycleUid: target.lifecycleUid, exited,
      provedReleasedSeat: target.provedReleasedSeat,
    };
    const entry = this.add(record, target, Date.now() + RELEASED_RETRY_STEPS_MS[0], handle);
    if (!exited) entry.stopped = stoppedAgentOf(target.lifecycleUid, handle, ordered);
    const mayGo = this.save(entry);
    this.schedule();
    return mayGo;
  }

  /** Write down the retirement of a session transfer's name (SPEC 13.22) while the name is still used. It begins at `at`,
   *  with {@link begin}, or when a Manager that starts later reads it. */
  recordAt(target: TeardownTarget, at: number): void {
    this.record(target, true);
    const entry = this.entries.get(target.lifecycleUid);
    if (!entry) return;
    Object.assign(entry, { retryAt: at, later: true });
    this.schedule();
  }

  /** Begin a retirement that {@link recordAt} wrote down. */
  begin(lifecycleUid: string): void {
    const entry = this.entries.get(lifecycleUid);
    if (!entry?.later) return;
    Object.assign(entry, { retryAt: 0, later: false });
    this.schedule();
  }

  private add(record: PendingRetirement, target: TeardownTarget, retryAt: number, handle?: AgentHandle): Entry {
    const { owner, actor, lifecycleUid } = record;
    const entry: Entry = { record, target, handle, retryAt, failures: 0, said: new Set(),
      hold: { opId: managedRetirementOpId(lifecycleUid), owner, actor, target, startedAt: Date.now() } };
    this.entries.set(lifecycleUid, entry);
    return entry;
  }

  has(lifecycleUid: string): boolean { return this.entries.has(lifecycleUid); }
  holdOf(lifecycleUid: string): RetirementHold | undefined { return this.entries.get(lifecycleUid)?.hold; }
  targetOf(lifecycleUid: string): TeardownTarget | undefined { return this.entries.get(lifecycleUid)?.target; }

  /** The hold on a name, unless another agent has that name on this computer. */
  held(name: string): RetirementHold | undefined {
    if (this.succeeded(name)) return undefined;
    return [...this.entries.values()].find(({ target }) => target.name === name)?.hold;
  }
  /** The hold of a principal, or of one lifecycle of it, whoever has the name now. */
  heldPrincipal(principal: string, lifecycleUid?: string): RetirementHold | undefined {
    return [...this.entries.values()].find(({ target }) => target.id === principal && (lifecycleUid ?? target.lifecycleUid) === target.lifecycleUid)?.hold;
  }

  /** How many retirements keep the Manager from stopping: those of `retiring`, each one whose file does not say yet what
   *  is known, and each other one until the service has answered. One that waits only for its process or for its time does not,
   *  since the next Manager finds its file. One that is done and whose file is still there does. */
  count(retiring: ReadonlyMap<string, RetirementHold>): number {
    const waits = ({ confirmed, record, unsaved, later }: Entry) => (later || (confirmed && !record.exited)) && !unsaved;
    const owed = new Set([...this.entries.values()].filter((entry) => !waits(entry) && (entry.confirmed || entry.unsaved || !entry.answered)).map(({ target }) => target.lifecycleUid));
    for (const { target: { lifecycleUid } } of retiring.values()) {
      const entry = this.entries.get(lifecycleUid);
      if (!entry || !waits(entry)) owed.add(lifecycleUid);
    }
    return owed.size;
  }

  /** Whether the service confirmed the retirement. It is not asked again then. */
  isConfirmed(lifecycleUid: string): boolean { return this.entries.get(lifecycleUid)?.confirmed === true; }

  /** The process of a lifecycle written down earlier ended. Its target, and whether its seat record may go now. */
  exitProved(lifecycleUid: string): { target: TeardownTarget; confirmed: boolean; mayGo: boolean } | undefined {
    const entry = this.entries.get(lifecycleUid);
    if (!entry || entry.record.exited) return undefined;
    entry.record.exited = true;
    return { target: entry.target, confirmed: this.isConfirmed(lifecycleUid), mayGo: this.save(entry) };
  }

  /** The service confirmed the retirement. While the exit is not proved, everything stays that leads to the process, and
   *  the answer is what is missing. */
  confirm({ name, lifecycleUid }: { name: string; lifecycleUid: string }): string | undefined {
    const entry = this.entries.get(lifecycleUid);
    if (!entry) return undefined;
    entry.confirmed = entry.answered = true;
    if (entry.record.exited) return undefined;
    return `the service retired "${name}", but its process was not proved to have ended, so the name and the records of lifecycle ${lifecycleUid} stay. `
      + (entry.handle?.waitForExit || entry.watched ? "NEXT: end the process; the Manager sees that by itself."
        : `NEXT: use another name, or, once you know that the process of this lifecycle ended, stop the Manager, delete ${lifecycleUid}${ENDING} in .cotal/seat-records/${this.config.space}, and start it again. `
          + `Delete ${name}.json there only if its instanceId is ${this.state.managerInstanceId} and its agent.identity.lifecycleUid is ${lifecycleUid}, and ${name}.runtime-ref only if its lifecycleUid is that one; leave them otherwise.`);
  }

  /** Write down what the entry says now. True when the seat's own record may go. What leads to the agent's program is written
   *  before its retirement, and goes after the retirement says that the program ended. So a Manager that is killed in between
   *  leaves no retirement without it. What it leaves without a retirement goes at the next start ({@link load}). */
  private save(entry: Entry): boolean {
    const { record } = entry, path = this.path(record.lifecycleUid);
    if (!record.exited) this.saveStopped(entry);
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeSecretFileAtomic(path, `${JSON.stringify(pendingRetirement.parse(record))}\n`);
      entry.unsaved = false;
    } catch (e) {
      entry.unsaved = true;
      if (this.isNew(record.lifecycleUid, "unsaved")) console.error(`! ${record.name}: its pending retirement could not be written down and is written again later (${rejectionText(e)}); its seat record stays`);
    }
    if (record.exited && !entry.unsaved) this.saveStopped(entry);
    return !entry.unsaved && record.exited;
  }

  /** Without this file the next Manager can't tell whether the process ended, and it keeps the name. So a failure is only said. */
  private saveStopped({ record, stopped }: Entry): void {
    try {
      if (record.exited) this.files.remove(record.lifecycleUid);
      else if (stopped) this.files.write(stopped);
    } catch (e) {
      if (this.isNew(record.lifecycleUid, "stopped")) console.error(`! ${record.name}: what leads to the process of lifecycle ${record.lifecycleUid} could not be ${record.exited ? "removed" : "written down"} (${rejectionText(e)})`);
    }
  }

  /** Read what an earlier Manager left, before this one accepts a start. */
  load(): void {
    this.files.sweep((lifecycleUid) => this.path(lifecycleUid));
    let files: string[];
    try {
      files = readdirSync(this.dir).filter((file) => file.endsWith(ENDING)).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`! the pending retirements could not be listed: ${rejectionText(e)}`);
      return;
    }
    for (const file of files) {
      try {
        const record = this.read(join(this.dir, file));
        if (`${record.lifecycleUid}${ENDING}` !== file) throw new Error("it names another lifecycle than its file name");
        if (record.space !== this.config.space || record.instanceId !== this.state.managerInstanceId || record.account !== this.account)
          throw new Error("another Manager or account wrote it");
        if (record.actor !== record.name || !isDerivedOwner(record.owner)) throw new Error("its name, actor and owner are not those of one agent");
        this.resume(record);
      } catch (e) {
        console.error(`! pending retirement ${join(this.dir, file)} was left as it is: ${rejectionText(e)}`);
      }
    }
  }

  private read(path: string): PendingRetirement {
    const text = readOwnedPrivateFile(path);
    if (text === undefined) throw new Error("it is not a private file of this user");
    return pendingRetirement.parse(JSON.parse(text));
  }

  private resume(record: PendingRetirement): void {
    const { name, owner, actor, lifecycleUid, provedReleasedSeat } = record;
    this.add(record, { id: principalKey(owner, actor).key, name, lifecycleUid, userOwner: owner, provedReleasedSeat }, 0);
    console.error(`• ${name}: the retirement of an agent stopped earlier (lifecycle ${lifecycleUid}) goes on${record.exited ? "" : "; its process was not proved to have ended"}`);
  }

  /** Whether another agent has the name on this computer: one that runs, one that sleeps, or one that a stop released and
   *  whose reference this Manager can take it back by. Nothing else frees the name: a start record alone is what a Manager
   *  that ended leaves. This decides who uses the name, and never that the earlier agent is retired. */
  private succeeded(name: string): boolean {
    const running = this.deps.running(name);
    if (running) return !this.entries.has(running.lifecycleUid);
    try {
      const { workspaceRoot, space } = this.config;
      const path = seatRecordPath(workspaceRoot, space, name);
      if (readOwnedPrivateFile(path) === undefined) return false;
      const record = readSeatRecord(workspaceRoot, space, name);
      if (!record || record.state === "ended" || record.instanceId !== this.state.managerInstanceId) return false;
      const { agent } = record, { mode, lifecycleUid } = agent.identity;
      if (mode !== "user" || agent.space !== space || agent.name !== name || this.entries.has(lifecycleUid)) return false;
      if (record.state !== "live") return true;
      if (record.version === "cotal-seat-record/v2") checkV2SeatRecordLaunch(path, record, lifecycleUid);
      return readReleasedSeatReference(workspaceRoot, space, name)?.lifecycleUid === lifecycleUid;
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
    entry.later = false;
    const release = this.deps.beginLifecycle();
    try {
      if (release && !entry.record.exited) await (entry.handle ? exitProof(entry.handle)?.then(() => this.deps.exited(entry.target), () => {}) : this.finishEarlierStop(entry));
      // The proof of the exit may have settled it.
      if (release && this.entries.get(entry.target.lifecycleUid) === entry) {
        if (entry.unsaved && this.save(entry)) this.deps.recorded(entry.target);
        if (!entry.confirmed) {
          entry.answered = false;
          await this.deps.retire(entry.target);
        } else if (entry.record.exited) this.deps.finish(entry.target);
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

  /** Settle the exit of an agent that an earlier Manager stopped, from what that Manager wrote down. */
  private async finishEarlierStop(entry: Entry): Promise<void> {
    const { name, lifecycleUid } = entry.target, stopped = this.files.read(lifecycleUid);
    if (!stopped) return;
    try {
      const outcome = await settleStoppedAgent(stopped, (kind) => this.deps.runtimeOf(kind), () => {
        if (!this.mayEnd(entry, stopped)) return;
        const ending = matchingSeatEnding(this.config.workspaceRoot, this.config.space, name, entry.record.instanceId, lifecycleUid);
        return ending ? requestStop(ending.target, "stopped-agent-finish") : EndingNote.unrecordedRequest();
      });
      entry.watched = outcome === "open";
      if (outcome === "open" || outcome === "unknown") return;
      if (outcome === "finished") console.error(`• ${name}: an earlier Manager ended before its stop of this agent did, so the stop was finished now; the agent's program in ${stopped.reference!.kind} ended (lifecycle ${lifecycleUid})`);
    } catch (e) {
      const text = rejectionText(e);
      if (this.isNew(lifecycleUid, text)) console.error(`! ${name}: the stop of lifecycle ${lifecycleUid} that an earlier Manager began was not finished and is tried again: ${text}`);
      return;
    }
    this.deps.exited(entry.target);
  }

  /** Whether the program of a stopped agent may be ended now: its retirement is still there and unproved, and neither an agent
   *  that this Manager runs nor one that a stop released has the same program or terminal. */
  private mayEnd(entry: Entry, stopped: StoppedAgent): boolean {
    const { lifecycleUid } = entry.target;
    if (this.entries.get(lifecycleUid) !== entry) return false;
    let record: PendingRetirement;
    try {
      record = this.read(this.path(lifecycleUid));
    } catch {
      return false; // it is gone, or it is not this Manager's any more
    }
    if (record.lifecycleUid !== lifecycleUid || record.exited) return false;
    if (this.deps.handles().some((handle) => isSameAgent(stopped, handle))) return false;
    const { workspaceRoot, space } = this.config;
    return !releasedSeatNames(workspaceRoot, space).some((name) => isSameReference(stopped.reference, readReleasedSeatReference(workspaceRoot, space, name)));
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

  /** The retirement is confirmed and cleaned up. It is over when its file is gone, and the answer is why it is not. */
  settle(lifecycleUid: string): string | undefined {
    if (!this.entries.has(lifecycleUid)) return undefined;
    try {
      this.files.remove(lifecycleUid);
      rmSync(this.path(lifecycleUid), { force: true });
      this.entries.delete(lifecycleUid);
      return undefined;
    } catch (e) {
      return `the service retired the agent, but the file of its retirement could not be removed, which is tried again: ${rejectionText(e)}`;
    }
  }
}
