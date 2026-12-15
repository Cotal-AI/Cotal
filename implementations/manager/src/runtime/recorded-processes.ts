import { readdirSync, readFileSync } from "node:fs";
import { GRACE_MS, processStatFields } from "@cotal-ai/seat";

/**
 * The processes a stopped seat started, recorded as (pid, start field) pairs. A pid alone can be
 * reused by an unrelated process, so every read and every signal compares the start field of
 * `/proc/<pid>/stat` with the recorded one. Linux only: the caller gates on the platform.
 *
 * Nothing here scans `/proc`, matches a name, command line or environment, or signals a group.
 */
export interface RecordedPair {
  readonly pid: number;
  readonly start: string;
  /** When the SIGTERM went out, in ms since the epoch; absent until it has. */
  termAt?: number;
  /** When the SIGKILL went out; absent until it has. */
  killAt?: number;
}

export type ChildrenFailure = "malformed" | "missing" | "unreadable" | "too-many";

/** A recorded process's children could not be read, so what it started cannot be proved ended. The
 *  message is fixed text: it carries no pid, path or file content. */
export class ChildrenListUnreadable extends Error {
  constructor(readonly failure: ChildrenFailure) {
    super(`the children of a recorded process could not be read (${failure})`);
    this.name = "ChildrenListUnreadable";
  }
}

/** The most processes one stop records. A seat past it is refused by name, not truncated. */
const MAX_RECORDED = 4096;

const keyOf = (pair: RecordedPair): string => `${pair.pid}:${pair.start}`;

/** Parse the content of one `/proc/<pid>/task/<tid>/children` file: pids separated by spaces, empty
 *  when there are none. Anything else is refused. */
export function parseChildren(text: string): number[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  const pids: number[] = [];
  for (const word of trimmed.split(/\s+/)) {
    if (!/^[1-9]\d*$/.test(word) || !Number.isSafeInteger(Number(word))) throw new ChildrenListUnreadable("malformed");
    pids.push(Number(word));
  }
  return pids;
}

/** The pair for `pid` as it runs now, or undefined when it has no readable entry. */
export function recordPair(pid: number): RecordedPair | undefined {
  const fields = processStatFields(pid);
  return fields === undefined ? undefined : { pid, start: fields[19]! };
}

function isLive(pair: RecordedPair): boolean {
  const fields = processStatFields(pair.pid);
  return fields !== undefined && fields[19] === pair.start && fields[0] !== "Z" && fields[0] !== "X";
}

/** The recorded pairs that are still running with their recorded start field. */
export function livingRecorded(recorded: ReadonlyMap<string, RecordedPair>): RecordedPair[] {
  return [...recorded.values()].filter(isLive);
}

/** The children of one live process, from the files of its own threads. A missing task folder means
 *  the process ended and it has none. A children file that cannot be read while the thread is there
 *  refuses by name: nothing else stands in for it. */
function childrenOf(pid: number): number[] {
  let tasks: string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ChildrenListUnreadable("unreadable");
  }
  const children: number[] = [];
  for (const task of tasks) {
    if (!/^[1-9]\d*$/.test(task)) throw new ChildrenListUnreadable("malformed");
    let text: string;
    try {
      text = readFileSync(`/proc/${pid}/task/${task}/children`, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (readTaskGone(pid, task)) continue;
        throw new ChildrenListUnreadable("missing");
      }
      throw new ChildrenListUnreadable("unreadable");
    }
    children.push(...parseChildren(text));
  }
  return children;
}

/** A thread that ended after the folder was listed has no entry of its own any longer. */
function readTaskGone(pid: number, task: string): boolean {
  try {
    readdirSync(`/proc/${pid}/task/${task}`);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Add to `recorded` every child of each member that is still running, and their children in turn. A
 * child is taken only when its own stat names that member as its parent. Members that have ended are
 * never walked from, so a role whose parent is already gone is not found here.
 */
export function extendRecorded(recorded: Map<string, RecordedPair>): void {
  const queue = livingRecorded(recorded);
  for (let member = queue.shift(); member !== undefined; member = queue.shift()) {
    for (const child of childrenOf(member.pid)) {
      const fields = processStatFields(child);
      if (fields === undefined || fields[1] !== String(member.pid)) continue;
      const pair: RecordedPair = { pid: child, start: fields[19]! };
      if (recorded.has(keyOf(pair))) continue;
      if (recorded.size >= MAX_RECORDED) throw new ChildrenListUnreadable("too-many");
      recorded.set(keyOf(pair), pair);
      queue.push(pair);
    }
  }
}

export type SignalOutcome = "terminated" | "killed" | "waiting" | "gone" | "start-changed" | "refused";

/**
 * Signal one recorded pair, and only it: one `process.kill` to one pid above 1, after reading its
 * stat again just now and finding the recorded start field. No group, no negative pid, no pid 0.
 *
 * A recorded pair keeps the time its SIGTERM was sent; a repeated stop sends it no second SIGTERM
 * and sends SIGKILL once that time plus GRACE_MS has passed. Until then the answer is "waiting".
 * A forced stop (`hard`) sends SIGKILL at once. A SIGKILL is not sent again within GRACE_MS.
 *
 * "gone" is a missing entry or a zombie, "start-changed" is a pid that now belongs to another
 * process (never signalled) and "refused" is a pid that may not be signalled or a refused signal.
 * Between the read and the kill the pid can still be reused: node offers no handle that closes it.
 */
export function signalRecorded(pair: RecordedPair, hard = false): SignalOutcome {
  if (!Number.isSafeInteger(pair.pid) || pair.pid <= 1) return "refused";
  const fields = processStatFields(pair.pid);
  if (fields === undefined || fields[0] === "Z" || fields[0] === "X") return "gone";
  if (fields[19] !== pair.start) return "start-changed";
  const killing = hard || pair.termAt !== undefined;
  if (pair.killAt !== undefined && Date.now() - pair.killAt < GRACE_MS) return "waiting";
  if (!hard && pair.termAt !== undefined && Date.now() - pair.termAt < GRACE_MS) return "waiting";
  try {
    process.kill(pair.pid, killing ? "SIGKILL" : "SIGTERM");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "refused";
  }
  if (killing) pair.killAt = Date.now();
  else pair.termAt = Date.now();
  return killing ? "killed" : "terminated";
}
