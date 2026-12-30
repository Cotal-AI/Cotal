/**
 * Whether a launch may start in the mode where its harness asks for nothing and has no terminal to
 * say so in ({@link Connector.needsFullAccess}). This computer's setting decides (`cotal host
 * full-access`). While nobody has decided, a start that an agent or a workflow run of this Manager
 * asks for goes ahead, and any other is refused.
 *
 * Every launch asks again, with the setting and the caller of that moment. What an earlier launch was
 * allowed, a flag of a request, a persona or an accepted folder counts for nothing here.
 */
import { principalKey, rejectionText, type EpCaller, type FullAccessLaunch, type LaunchOpts } from "@cotal-ai/core";
import { fullAccessChoice, fullAccessRefusal } from "@cotal-ai/workspace";
import type { ExecutionConnector } from "./execution-connector.js";
import type { Manager, ManagerResumeAgent } from "./manager.js";
import { readRetainedSource } from "./retained-source.js";

/** Who asked for a launch. `preflight` says that nothing starts on the answer: the launch itself asks once more.
 *  `again` says that it starts a stopped agent as it was started before, so nobody chose the mode now. */
export interface LaunchCaller { readonly caller: EpCaller | undefined; readonly preflight?: true; readonly again?: true }

/** The agent or workflow run of this Manager that `caller` is right now, or undefined. An identity
 *  alone proves neither: the agent has to run and still hold what it was issued, and the run must not
 *  be revoked. A caller this Manager can't place, like a person, an operator, or an agent, a run or a
 *  schedule of another computer, is none, and an open mesh doesn't prove who asks. An agent that this
 *  Manager handed to a runtime runs on another computer too, though this Manager keeps its row. */
async function provenStarter(m: Manager, { caller }: LaunchCaller): Promise<string | undefined> {
  if (caller === undefined || m["meshMode"] === "open") return undefined;
  const principal = principalKey(caller.owner, caller.actor).key;
  const agent = [...m["agents"].values()].find((a) => m["managedPrincipal"](a) === principal && a.lifecycleUid === caller.uid);
  if (agent !== undefined) {
    if (agent.handedOff) return undefined;
    if ((await m["staticSpawnBound"](caller, undefined)).kind === "none") return undefined;
    return agent.handle.status() === "running" && !agent.terminalizing ? `agent ${agent.name}` : undefined;
  }
  // Asked without a run id, so only a run that this Manager drives itself is found.
  const run = await m["spawnRun"](caller, undefined);
  if (run === undefined || "refused" in run || !run.hosted) return undefined;
  // Its admission answers from memory, and a revocation may be newer than that.
  if ((await m["runHosting"]!.admission(run.admission.runId)).revoked !== undefined) return undefined;
  return `workflow run ${run.admission.runId}`;
}

/** `true` where this launch needs Full access and may have it, `undefined` where it needs none.
 *  Throws the reason where it may not. A recovery has no caller, so it needs the person's yes. */
export async function decideFullAccess(m: Manager, connector: ExecutionConnector, launch: FullAccessLaunch & Pick<LaunchOpts, "name">, asked: LaunchCaller = { caller: undefined }): Promise<true | undefined> {
  if (await connector.needsFullAccess?.(launch) !== true) return undefined;
  // Who asks is read before the setting, so a Never that arrives meanwhile still counts.
  const starter = await provenStarter(m, asked).catch(() => undefined);
  const choice = fullAccessChoice();
  if (choice !== "allowed" && (choice !== "undecided" || starter === undefined))
    throw new Error(`${asked.again ? "it was started with Full access, and this computer doesn't allow that now. " : ""}${fullAccessRefusal(choice)}`);
  if (!asked.preflight) console.error(`- ${launch.name}: starts with Full access, ${choice === "allowed" ? "allowed on this computer" : `started by ${starter}, under the automation rule for this computer`}`);
  return true;
}

/** Which of these seats a resume could not start again as far as Full access goes, and why. That is read
 *  from each seat's own source, as the resume reads it, and not from how this Manager started the seat: one
 *  it took over from an earlier Manager, or never restarts, comes back in the same way. A seat whose need
 *  can't be read is one of them. Nobody asks for a resume, so it needs the person's yes, and that is read last. */
export async function resumesRefusedFullAccess(m: Manager, entries: readonly ManagerResumeAgent[]): Promise<ReadonlyMap<string, string>> {
  const { workspaceRoot, space } = m["config"], refused = new Map<string, string>();
  const unread = (entry: ManagerResumeAgent, why: string) => refused.set(entry.name, `the Manager can't tell whether it needs Full access (${why})`);
  for (const entry of entries) {
    try {
      const connector = await m["resolveConnector"](entry.launch.connector);
      if (connector.needsFullAccess === undefined) continue;
      const source = readRetainedSource(workspaceRoot, space, entry);
      if ("refusal" in source) unread(entry, source.refusal);
      else if (await connector.needsFullAccess({ cwd: entry.launch.cwd, launchOptions: source.launchOptions }) === true) refused.set(entry.name, "it needs Full access");
    } catch (error) { unread(entry, rejectionText(error)); }
  }
  return refused.size === 0 || fullAccessChoice() === "allowed" ? new Map() : refused;
}
