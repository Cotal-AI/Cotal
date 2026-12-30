import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { endPinnedProcess, pinnedProcessState, pinProcess, writeSecretFileAtomic, type AgentHandle, type PinnedProcess, type RuntimeReference } from "@cotal-ai/core";
import type { EndingNote } from "@cotal-ai/seat";
import { bootIdentity, isBootIdentity } from "@cotal-ai/workspace";
import { z } from "zod";
import { UNSAVED_STOP } from "./seat-ending.js";
import type { ManagerConfig } from "./manager-config.js";
import { readOwnedPrivateFile } from "./owned-private-file.js";
import { requireRuntimeReap, type ExecutionRuntime } from "./runtime/index.js";
import { processHost, processHostRefusal, stoppedOnEarlierBoot } from "./runtime/stopped-processes.js";

const ENDING = ".json";
const UID = /^[a-z0-9]{26,32}$/;
const pid = z.number().int().min(2).max(2 ** 31 - 1);
const boot = z.string().refine(isBootIdentity, "not a boot identity");

/** The program of an agent whose place was freed before the program was proved to have ended. One private file per lifecycle,
 *  beside the agent's retirement, so a Manager that starts later can tell whether that program still runs. It holds no secret,
 *  no path and no command line. It has a folder of its own, because an earlier version counts every file among the seat
 *  records before it starts a team again. */
const stoppedAgent = z.strictObject({
  version: z.literal("cotal-stopped-agent/v1"),
  lifecycleUid: z.string().regex(UID),
  /** The computer and its boot. On another computer, or where either can't be read, the file proves nothing. */
  host: z.string().min(1).max(256),
  boot,
  program: z.strictObject({ pid, group: pid, start: z.string().regex(/^\d+$/), boot }),
  /** The agent's terminal in another program, only where the agent was stopped on purpose. Without it nobody ends the program later. */
  reference: z.strictObject({ kind: z.string().min(1).max(128), id: z.string().min(1).max(512) }).optional(),
});
export type StoppedAgent = z.infer<typeof stoppedAgent>;

/** The program behind a handle. One that this Manager started itself is pinned here, only when it leads its own process group,
 *  as the program of a terminal does. So a number that the system gave away meanwhile is not taken for the agent. */
function programOf(handle: AgentHandle): PinnedProcess | undefined {
  if (handle.program || handle.pid === undefined || handle.exitInfo?.()) return handle.program;
  try {
    const pinned = pinProcess(handle.pid);
    return pinned?.group === pinned?.pid ? pinned : undefined;
  } catch {
    return undefined;
  }
}

/** What to write down about an agent whose place is freed, or undefined where its program can't be pinned or this computer
 *  can't be told from another one. `ordered` says that the agent was stopped on purpose. A program that this Manager started
 *  itself gets no terminal written down: that terminal ends with the Manager, and nobody ends the program later. */
export function stoppedAgentOf(lifecycleUid: string, handle: AgentHandle | undefined, ordered: boolean): StoppedAgent | undefined {
  const program = handle && programOf(handle);
  if (!program) return undefined;
  const host = processHost(), current = bootIdentity(), reference = ordered && handle.program ? handle.reference : undefined;
  if (host === undefined || current === undefined) return undefined;
  const parsed = stoppedAgent.safeParse({ version: "cotal-stopped-agent/v1", lifecycleUid, host, boot: current,
    program: { pid: program.pid, group: program.group, start: program.start, boot: program.boot }, ...(reference ? { reference: { kind: reference.kind, id: reference.id } } : {}) });
  return parsed.success ? parsed.data : undefined;
}

/** The files of one space's stopped agents. */
export class StoppedAgents {
  /** The Manager builds its parts before it has filled in this object, so the folder is worked out at each use. */
  constructor(private readonly config: Readonly<Pick<ManagerConfig, "workspaceRoot" | "space">>) {}
  private get dir(): string { return join(this.config.workspaceRoot, ".cotal", "stopped-agents", this.config.space); }
  private path(lifecycleUid: string): string { return join(this.dir, `${lifecycleUid}${ENDING}`); }

  write(agent: StoppedAgent): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeSecretFileAtomic(this.path(agent.lifecycleUid), `${JSON.stringify(stoppedAgent.parse(agent))}\n`);
  }

  /** Undefined where nothing usable is written down: no file, a damaged one, or one that is not this lifecycle's. */
  read(lifecycleUid: string): StoppedAgent | undefined {
    try {
      const text = readOwnedPrivateFile(this.path(lifecycleUid));
      const agent = text === undefined ? undefined : stoppedAgent.parse(JSON.parse(text));
      return agent?.lifecycleUid === lifecycleUid ? agent : undefined;
    } catch {
      return undefined;
    }
  }

  remove(lifecycleUid: string): void { rmSync(this.path(lifecycleUid), { force: true }); }

  /** Remove each file whose retirement is gone: an earlier Manager ended between the two. */
  sweep(retirement: (lifecycleUid: string) => string): void {
    let files: string[];
    try {
      files = readdirSync(this.dir);
    } catch {
      return; // nothing to sweep, or a later start does it
    }
    for (const file of files) {
      const lifecycleUid = file.slice(0, -ENDING.length);
      if (!file.endsWith(ENDING) || !UID.test(lifecycleUid)) continue;
      try {
        if (lstatSync(retirement(lifecycleUid), { throwIfNoEntry: false }) === undefined) this.remove(lifecycleUid);
      } catch { /* Whether its retirement is there could not be read, so the file stays. */ }
    }
  }
}

/** `ended`: proved. `finished`: it still ran, and it was ended here, because its stop had been ordered. `open`: something of it
 *  still runs, and a later look can prove its end. `unknown`: this computer can't tell. */
export type StoppedOutcome = "ended" | "finished" | "open" | "unknown";

/** Settle an agent that an earlier Manager stopped. The program decides before any terminal does: one that has ended, or whose
 *  number belongs to another program now, is proved without touching a tab. One that still runs is ended only where its stop was
 *  ordered, and only while `requestEnd` records the request after the final ownership check. Throws when it can't be ended. */
export async function settleStoppedAgent(agent: StoppedAgent, runtimeOf: (kind: string) => Promise<ExecutionRuntime>, requestEnd: () => EndingNote | undefined): Promise<StoppedOutcome> {
  if (stoppedOnEarlierBoot(agent)) return "ended";
  if (processHostRefusal(agent) || bootIdentity() !== agent.boot) return "unknown";
  const { program, reference } = agent, state = pinnedProcessState(program);
  if (state === "ended" || state === "unknown") return state;
  // Something else in its group can be left over, and what it is nobody wrote down. So its tab stays open too.
  if (state !== "running" || !reference) return "open";
  if (reference.kind === "tmux") {
    // tmux closes the pane when its program ends. Closing the window here would also close a pane that a person opened in it.
    const note = requestEnd();
    if (!note) return "open";
    await endPinnedProcess(program);
    if (!note.confirmed) throw new Error(UNSAVED_STOP);
  } else {
    const runtime = await runtimeOf(reference.kind);
    const note = requestEnd();
    if (!note) return "open";
    await requireRuntimeReap(runtime, reference, note);
    if (pinnedProcessState(program) !== "ended") throw new Error(`its program ${program.pid} is not proved to have ended after its ${reference.kind} tab was closed`);
  }
  return "finished";
}

/** Whether `handle` stands for the program, or for the terminal, of a stopped agent. */
export function isSameAgent(agent: StoppedAgent, handle: AgentHandle): boolean {
  return handle.pid === agent.program.pid || handle.program?.pid === agent.program.pid || isSameReference(agent.reference, handle.reference);
}

export function isSameReference(a: RuntimeReference | undefined, b: RuntimeReference | undefined): boolean {
  return a !== undefined && b !== undefined && a.kind === b.kind && a.id === b.id;
}
