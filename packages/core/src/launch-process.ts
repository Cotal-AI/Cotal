/**
 * The process one launch started, pinned so that a later manager can tell whether it still runs.
 *
 * A runtime that opens agents in another program's tabs (Herdr, Orca, cmux) does not own their processes, and a
 * tab id alone proves nothing about them: the program can restart, and a process can outlive its tab. So the
 * launch writes the agent's pid to a private file ({@link LaunchPidFile}), the runtime pins that process once,
 * and the handle's reference carries the pin. Nothing on disk has to outlive the start.
 *
 * A pin holds the pid, the process's start time and the boot it runs under. Any other process that later gets the
 * same pid differs in one of them. A pin is only read on the computer that made it.
 *
 * The agent's program can start others: the OpenCode, Codex, Jcode and Hermes hosts run a server and a terminal page,
 * and one of those can outlive its host. So a pin also holds the process group, which they are all in, and an agent
 * has only ended when that group is empty too. A program that moved to a group of its own (Jcode's server, a tool
 * that an agent started detached) is outside this proof, as it is for a seat in the manager's own terminal.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStatFields } from "./proc-stat.js";
import type { RuntimeKind, RuntimeReference } from "./runtime.js";
import { hardenPrivate } from "./secret-fs.js";

export interface PinnedProcess {
  readonly pid: number;
  /** Its process group when it was pinned. */
  readonly group: number;
  /** When the process started: clock ticks since boot on Linux, seconds since 1970 on macOS. */
  readonly start: string;
  readonly boot: string;
}

/** `ended` only on proof: the pid is free, a zombie, or another process's, and nothing runs in the group any more, or
 *  the computer has booted since. `left`: the process itself has ended, and something still runs in its group. */
export type PinnedProcessState = "running" | "left" | "ended" | "unknown";

const PROBE_MS = 2_000;
const POLL_MS = 100;
/** How long a launch may take to write its pid. A terminal's shell runs its startup files first. */
const PID_WAIT_MS = 30_000;
const TAB_CHECK_MS = 1_000;
/** How long an agent gets to end after it was asked to, before it is killed. A host ends its own programs in that time,
 *  so this is longer than Codex's takes at most (`SHUTDOWN_GRACE_MS`, 5s), the longest limit a host sets itself.
 *  OpenCode's kills a program after 3s, Hermes's after 1.5s, and Jcode's after 3s for each of its steps. */
const END_GRACE_MS = 6_000;
const KILL_WAIT_MS = 5_000;
/** A stop's own 2s, {@link END_GRACE_MS} and the kill, within the 10s a manager waits for a stop. */
const EXIT_WAIT_MS = 9_000;

const BOOT = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/** `<tab>.<pid>.<group>.<start>.<boot>`. The tab part is the runtime's own. */
const REFERENCE = new RegExp(`^([^\\s]+)\\.([1-9]\\d{0,9})\\.([1-9]\\d{0,9})\\.(\\d+)\\.(${BOOT})$`);

let bootRead: { id: string | undefined } | undefined;

/** The current boot. It cannot change while this process lives, so it is read once. */
function bootId(): string | undefined {
  if (bootRead) return bootRead.id;
  let id: string | undefined;
  try {
    const raw = process.platform === "linux" ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
      : process.platform === "darwin" ? probe("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]) : "";
    const value = raw.trim().toLowerCase();
    if (new RegExp(`^${BOOT}$`).test(value)) id = value;
  } catch {
    // Unread, so no pin can be made or judged.
  }
  bootRead = { id };
  return id;
}

/** A fixed locale and time zone, so the same process always reads the same. */
function probe(command: string, args: string[]): string {
  return execFileSync(command, args, {
    encoding: "utf8", windowsHide: true, timeout: PROBE_MS, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
}

type Live = { kind: "live"; start: string; group: number };
type Seen = Live | { kind: "gone" } | { kind: "unknown" };
type Entry = { state: string; start: string; group: number };

/** A zombie runs nothing. It only waits for its parent to collect it. */
const runs = (state: string): boolean => !/^[ZX]/.test(state);

function look(pid: number): Seen {
  const seen = process.platform === "linux" ? linuxProcess(pid) : darwinProcess(pid);
  if (seen) return runs(seen.state) ? { kind: "live", start: seen.start, group: seen.group } : { kind: "gone" };
  try {
    process.kill(pid, 0);
    return { kind: "unknown" };
  } catch (err) {
    return { kind: (err as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown" };
  }
}

function linuxProcess(pid: number): Entry | undefined {
  const fields = processStatFields(pid);
  const start = fields?.[19];
  return start !== undefined && /^\d+$/.test(start) ? { state: fields![0]!, start, group: Number(fields![2]) } : undefined;
}

function darwinProcess(pid: number): Entry | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const match = /^\s*(\S+)\s+(\d+)\s+(\S.*\S)\s*$/.exec(probe("/bin/ps", ["-o", "stat=,pgid=,lstart=", "-p", String(pid)]));
    const start = match ? Date.parse(`${match[3]} UTC`) : NaN;
    return Number.isNaN(start) ? undefined : { state: match![1]!, start: String(start / 1000), group: Number(match![2]) };
  } catch {
    return undefined;
  }
}

/** The processes listed in `group`, zombies too. */
function groupEntries(group: number): { pid: number; state: string }[] {
  if (process.platform === "linux")
    return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).flatMap((entry) => {
      const fields = processStatFields(Number(entry));
      return fields && Number(fields[2]) === group ? [{ pid: Number(entry), state: fields[0]! }] : [];
    });
  return probe("/bin/ps", ["-A", "-o", "pid=,pgid=,stat="]).split("\n").flatMap((line) => {
    const [pid, pgid, state] = line.trim().split(/\s+/);
    return state !== undefined && Number(pgid) === group ? [{ pid: Number(pid), state }] : [];
  });
}

/** What still runs in the group of a pinned process that has ended, or undefined when this computer cannot tell. */
function leftInGroup(pinned: PinnedProcess): number[] | undefined {
  // A group's number is given to no new process while the group has a member. So a later process with that number
  // proves that the group was empty before.
  const leader = look(pinned.group);
  if (leader.kind === "live" && Number(leader.start) > Number(pinned.start)) return [];
  try {
    process.kill(-pinned.group, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return [];
  }
  try {
    const entries = groupEntries(pinned.group);
    // The group has a member. When none is listed, this process may not see it.
    return entries.length ? entries.filter((entry) => runs(entry.state)).map((entry) => entry.pid) : undefined;
  } catch {
    return undefined;
  }
}

function ownGroup(): number | undefined {
  const own = look(process.pid);
  return own.kind === "live" ? own.group : undefined;
}

/** Pin the running process `pid`, or undefined when it has ended. Throws when this computer cannot tell, and for a
 *  process in this process's own group, whose end could never be told from ours. */
export function pinProcess(pid: number): PinnedProcess | undefined {
  const boot = bootId();
  const seen = look(pid);
  if (seen.kind === "gone") return undefined;
  if (boot === undefined || seen.kind === "unknown") throw new Error(`process ${pid} could not be identified on this computer`);
  // Signalling group 1 would reach every process, and 0 is a group outside this process's view.
  if (!(seen.group > 1) || seen.group === ownGroup()) throw new Error(`process ${pid} does not run in a process group of its launch's own`);
  return { pid, group: seen.group, start: seen.start, boot };
}

type Judged = { state: "running"; group: number } | { state: "left"; left: number[] } | { state: "ended" | "unknown" };

function judge(pinned: PinnedProcess): Judged {
  const boot = bootId();
  if (boot === undefined) return { state: "unknown" };
  if (boot !== pinned.boot) return { state: "ended" };
  const seen = look(pinned.pid);
  if (seen.kind === "unknown") return { state: "unknown" };
  if (seen.kind === "live" && seen.start === pinned.start) return { state: "running", group: seen.group };
  const left = leftInGroup(pinned);
  return left?.length ? { state: "left", left } : { state: left ? "ended" : "unknown" };
}

export function pinnedProcessState(pinned: PinnedProcess): PinnedProcessState {
  return judge(pinned).state;
}

/** Why the agent is not proved to have ended. */
function unproved(pinned: PinnedProcess, seen: Judged): string {
  if (seen.state === "running") return `the agent's process ${pinned.pid} is still running`;
  if (seen.state === "left")
    return `the agent's process ${pinned.pid} has ended, but its process group ${pinned.group} still runs ${seen.left.join(", ")}; group ownership is unproved for absent process ${pinned.pid}; custody retained`;
  return `the agent's process ${pinned.pid} could not be checked, so it is not proved to have ended`;
}

/** End the pinned process and everything in its group. It is asked with SIGTERM, so that it can end what it started.
 *  When it outlives `graceMs`, its whole group is killed, because until then it proves that the group is its own. Once
 *  it has ended, nothing in the group is signalled any more. Resolves only on proof that all of it ended. */
export async function endPinnedProcess(pinned: PinnedProcess, graceMs = END_GRACE_MS): Promise<void> {
  if (judge(pinned).state === "running") signal(pinned.pid, "SIGTERM");
  let seen = await endedWithin(pinned, graceMs);
  if (seen.state === "running") {
    signal(seen.group === pinned.group && seen.group !== ownGroup() ? -seen.group : pinned.pid, "SIGKILL");
    seen = await endedWithin(pinned, KILL_WAIT_MS);
  }
  if (seen.state !== "ended") throw new Error(unproved(pinned, seen));
}

function signal(target: number, name: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(target, name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
  }
}

/** What was seen last: the end, or what there was after `ms` without it. */
async function endedWithin(pinned: PinnedProcess, ms: number): Promise<Judged> {
  const deadline = Date.now() + ms;
  while (true) {
    const seen = judge(pinned);
    if (seen.state === "ended" || Date.now() >= deadline) return seen;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** The private file a launch writes its agent's pid to, as decimal digits and a newline. */
export class LaunchPidFile {
  readonly path: string;
  readonly #dir: string;

  constructor() {
    this.#dir = mkdtempSync(join(tmpdir(), "cotal-launch-pid-"));
    hardenPrivate(this.#dir, "dir");
    this.path = join(this.#dir, "pid");
  }

  /** Pin the agent once its launch has written the pid, and remove the file. Undefined when the agent, or the tab
   *  that `open` asks about, has already ended. Throws when neither happened in time. */
  async pin(open: () => boolean, waitMs = PID_WAIT_MS): Promise<PinnedProcess | undefined> {
    const deadline = Date.now() + waitMs;
    let nextCheck = Date.now() + TAB_CHECK_MS;
    try {
      while (true) {
        const pid = this.#read();
        if (pid !== undefined) return pinProcess(pid);
        if (Date.now() >= deadline) throw new Error(`the agent did not start within ${waitMs / 1000}s`);
        if (Date.now() >= nextCheck) {
          if (!open()) return undefined;
          nextCheck = Date.now() + TAB_CHECK_MS;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    } finally {
      this.discard();
    }
  }

  #read(): number | undefined {
    try {
      const match = /^([1-9]\d*)\n$/.exec(readFileSync(this.path, "utf8"));
      return match ? Number(match[1]) : undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  discard(): void {
    rmSync(this.#dir, { recursive: true, force: true });
  }
}

/** The pid file of a new launch, or undefined on Windows, where a process cannot be pinned here. */
export function launchPidFile(): LaunchPidFile | undefined {
  return process.platform === "win32" ? undefined : new LaunchPidFile();
}

/** The agent a runtime opened in another program's tab, for as long as a handle follows it. Without a pid file it is
 *  never pinned, and carries no reference. */
export class TabAgent {
  #pinned: PinnedProcess | undefined;

  constructor(private readonly kind: RuntimeKind, private readonly tab: string, private readonly source: LaunchPidFile | PinnedProcess | undefined) {
    if (source && !(source instanceof LaunchPidFile)) this.#pinned = source;
  }

  /** The handle's `program`. */
  get program(): PinnedProcess | undefined { return this.#pinned; }

  get reference(): RuntimeReference | undefined {
    const p = this.#pinned;
    return p && { kind: this.kind, id: `${this.tab}.${p.pid}.${p.group}.${p.start}.${p.boot}` };
  }

  /** The handle's `referenceReady`. A launch that cannot be pinned has its tab closed before this throws. */
  async ready(open: () => boolean, close: () => void): Promise<void> {
    if (!(this.source instanceof LaunchPidFile) || this.#pinned) return;
    try {
      this.#pinned = await this.source.pin(open);
    } catch (err) {
      try {
        close();
      } catch (closeErr) {
        throw new Error(`${(err as Error).message}, and its tab could not be closed: ${(closeErr as Error).message}`, { cause: err });
      }
      throw err;
    }
  }

  /** The handle's `status`: the process and its group decide, and `tab` only for an agent that is not pinned. */
  status(tab: () => "running" | "exited"): "running" | "exited" {
    if (this.#pinned) return pinnedProcessState(this.#pinned) === "ended" ? "exited" : "running";
    return tab();
  }

  /** The handle's `waitForExit`, decided as {@link status} is. */
  async waitForExit(tab: () => Promise<void>): Promise<void> {
    if (!this.#pinned) return tab();
    const seen = await endedWithin(this.#pinned, EXIT_WAIT_MS);
    if (seen.state !== "ended") throw new Error(unproved(this.#pinned, seen));
  }

  /** End the agent itself, after its tab was closed or could not be. */
  async end(): Promise<void> {
    if (this.#pinned) await endPinnedProcess(this.#pinned);
  }
}

/** The tab and the process a {@link TabAgent} reference names. */
function parseReference(kind: RuntimeKind, reference: RuntimeReference): { tab: string; pinned: PinnedProcess } {
  if (reference.kind !== kind) throw new Error(`cannot address runtime kind "${reference.kind}" with ${kind}`);
  const match = REFERENCE.exec(reference.id);
  if (!match || match[3] === "1") throw new Error(`${kind} runtime: malformed reference ${JSON.stringify(reference.id)}`);
  return { tab: match[1]!, pinned: { pid: Number(match[2]), group: Number(match[3]), start: match[4]!, boot: match[5]! } };
}

/** Take back an agent an earlier manager started. Its running process is the whole proof: a tab's program can be
 *  closed, slow or have given the tab a new id, and none of that says the agent ended. */
export function adoptTabAgent(kind: RuntimeKind, reference: RuntimeReference): { tab: string; agent: TabAgent } {
  const { tab, pinned } = parseReference(kind, reference);
  const seen = judge(pinned);
  if (seen.state !== "running")
    throw new Error(`${kind} runtime: ${seen.state === "ended" ? `the agent's process ${pinned.pid} has ended` : unproved(pinned, seen)}`);
  return { tab, agent: new TabAgent(kind, tab, pinned) };
}

/** Close the tab of an agent that an earlier manager started, and prove the agent ended. One that has already ended
 *  needs nothing from the tab's program. A tab that cannot be closed does not keep the agent running. Throws when
 *  the end is not proved. */
export async function reapTabAgent(kind: RuntimeKind, reference: RuntimeReference, closeTab: (tab: string) => void): Promise<{ outcome: "reaped"; detail: string }> {
  const { tab, pinned } = parseReference(kind, reference);
  if (pinnedProcessState(pinned) === "ended") return { outcome: "reaped", detail: `process ${pinned.pid} had already ended` };
  let closed = "its tab was closed";
  try {
    closeTab(tab);
  } catch (err) {
    closed = `its tab could not be closed: ${(err as Error).message}`;
  }
  await endPinnedProcess(pinned);
  return { outcome: "reaped", detail: `process ${pinned.pid} ended; ${closed}` };
}
