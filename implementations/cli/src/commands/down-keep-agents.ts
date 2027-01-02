/** `cotal down --keep-agents`: every running agent goes to sleep before the stack stops, and the next `cotal up` wakes
 *  them in their conversations. How they rest and the record they leave are those of an update ({@link restAgents}). */
import type { ParsedArgs } from "@cotal-ai/core";
import { canonicalRoot, codeSpan, CommandFailure, ConfirmationRequired, oneLine, presentationOf } from "@cotal-ai/workspace";
import { yesRequired } from "../lib/confirmation-required.js";
import * as prompts from "../lib/prompts.js";
import { displayCmd } from "../lib/self-exec.js";
import { cliVersion } from "../lib/version.js";
import { canPrompt } from "./meshes-wizard.js";
import { askerOver, signIn, waitForAgents } from "./update-legacy-cutover-live.js";
import { holderLines, named, readRestRecord, reopensAfterSleep, restAgents, type RestDeps, type RestHost, type RestOutcome } from "./update-rest.js";
import { listedAgents } from "./update-stay.js";
import { selectUpdateManagers } from "./update-target.js";

const wakes = (asleep: readonly string[]): string => `\`cotal up\` wakes ${asleep.length > 1 ? "them in their conversations" : "it in its conversation"}`;

/** `hidden`: the agent host shows this sign-in only its own agents, so another person's agent could run unnamed. */
type Rest = RestOutcome | { readonly kind: "hidden" };

/** Whether this stop can see every agent. In a space with sign-in the host lists a person without `admin` only their own, and
 *  then leaves its limits out of its status. A host for a remote space never leaves them out, but it counts every agent, so
 *  the count has to match the list. */
async function agentsHidden(ask: RestDeps["ask"]): Promise<Rest | undefined> {
  const listed = await ask("ps", undefined, 30_000), status = await ask("managerStatus", undefined, 30_000);
  const seen = listed.ok ? listedAgents(listed.data) : undefined;
  if (!seen || !status.ok) return { kind: "unread" };
  const { slotLimit, agentCount } = (status.data ?? {}) as { slotLimit?: unknown; agentCount?: unknown };
  return slotLimit !== undefined && agentCount === seen.running.length + seen.ended.length ? undefined : { kind: "hidden" };
}

/** Put every running agent to sleep. A person's sign-in has to show them all, before the first sleep and after the last: a
 *  right that ended during the wait also hid the agents that started since. */
export async function restAllSeen(host: RestHost, deps: RestDeps, personal: boolean): Promise<Rest> {
  const hidden = async (): Promise<Rest | undefined> => personal ? await agentsHidden(deps.ask) : undefined;
  const rest = await hidden() ?? await restAgents(host, deps);
  return notAllAsleep(host, rest, []) ? rest : await hidden() ?? rest;
}

/** Why the stack is not stopped, or undefined when every agent sleeps. Those that sleep by now stay asleep and in the record. */
export function notAllAsleep({ root, space }: RestHost, rest: Rest, asleep: readonly string[]): CommandFailure | undefined {
  const again = `run ${codeSpan(`${displayCmd()} down --keep-agents`)} again`;
  const why = ((): [string, string] | undefined => {
    switch (rest.kind) {
      case "unread": return ["the agents of this stack could not be read", `run \`cotal ps\` to see whether the agent host answers, then ${again}`];
      case "hidden": return ["your sign-in does not show every agent of this stack, so an agent of another person could end without being asked",
        `${again} with a sign-in that has the \`admin\` scope. If all agents are yours, run \`cotal sleep <name>\` for each before \`cotal down\`, and \`cotal wake <name>\` for each after the next \`cotal up\``];
      case "older": return ["this stack's agent host is from a version that cannot say whether an agent could sleep",
        "run `cotal sleep <name>` for each agent before `cotal down`, and `cotal wake <name>` for each after the next `cotal up`"];
      case "inside": return [`${rest.agent} runs this command and would have to go to sleep for it`, "run it in a terminal outside the agents of this stack"];
      case "cannot": return ["not every agent can go to sleep and wake again",
        `let those agents finish or end them with \`cotal stop <name>\`, then ${again}. To stop the stack without keeping them, run ${codeSpan(`${displayCmd()} down`)}`];
      case "busy": return ["not every agent is asleep",
        `${again} when they are done. A \`--now\` line ends what that agent is doing and keeps its conversation. ${asleep.length > 0 ? "The next `cotal up` wakes it with the others" : "It then sleeps until you run `cotal wake <name>`"}`];
      default: return undefined;
    }
  })();
  if (!why) return undefined;
  const left = asleep.length > 0 ? `. Asleep already: ${named(asleep)}. ${wakes(asleep)}` : "";
  return new CommandFailure(asleep.length > 0 ? "partial" : "refused", asleep.length > 0 ? "OPERATION_PARTIAL" : "LIFECYCLE_BLOCKED", `${why[0]}; the stack was not stopped`, {
    target: { root, space, asleep, ...("holders" in rest ? { waitingFor: rest.holders.map(({ reason }) => reason) } : {}) }, remedy: `${why[1]}${left}`,
  });
}

/** Put the agents of the stack in `root` to sleep, then run `stop`. A person confirms both at once. */
export async function stopWithAgentsAsleep({ root, space }: { readonly root: string; readonly space: string }, values: ParsedArgs["values"], stop: () => Promise<void>): Promise<void> {
  const target = { root, space }, command = `${displayCmd()} down --keep-agents`;
  const { managers, census } = await selectUpdateManagers({ space }), manager = managers.find((own) => canonicalRoot(own.root) === canonicalRoot(root));
  // Agents that an earlier run put to sleep need no agent host for the rest of the stop, once none is known to run.
  if (!manager && (census === "unreadable" || readRestRecord(target)?.by !== "stop")) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "--keep-agents needs the stack's running agent host, and none was found; nothing was stopped", {
    target, remedy: `run ${codeSpan(`${displayCmd()} down`)} to stop the stack without it`,
  });
  if (values.yes !== true) {
    const json = presentationOf(values) === "json";
    if (json || !canPrompt()) throw new ConfirmationRequired(yesRequired("putting the agents to sleep and stopping the whole stack", json), { target, remedy: `run ${codeSpan(`${command} --yes`)}` });
    const answer = await prompts.confirm({ message: `Put the running agents of ${oneLine(space)} to sleep, then stop its whole local stack?`, initialValue: false });
    if (prompts.isCancel(answer) || !answer) return console.log("Cancelled; no agent was put to sleep and no process was stopped.");
  }
  const host: RestHost = { space, root, targetVersion: cliVersion(), by: "stop" }, out = (line: string): void => console.error(line);
  const sleepers = (): string[] => readRestRecord(host)?.agents.map(({ name }) => name) ?? [];
  if (manager) {
    const signedIn = await signIn(manager), { ask, end } = askerOver(manager, signedIn), wait = waitForAgents();
    const asking: RestDeps = { ask, watched: wait.watched, pause: wait.pause, out, self: process.env.COTAL_LIFECYCLE_UID, reopens: reopensAfterSleep };
    const rest = await restAllSeen(host, asking, Boolean(signedIn.auth.bearer)).finally(() => { wait.close(); end(); });
    const refused = notAllAsleep(host, rest, sleepers());
    if (refused) {
      // A person who waited has read what holds the stop.
      if ("holders" in rest && !(rest.kind === "busy" && wait.watched)) for (const line of holderLines(space, rest.holders)) out(line);
      throw refused;
    }
  }
  const asleep = sleepers();
  try { await stop(); }
  finally { out(asleep.length > 0 ? `Asleep: ${named(asleep)}. ${wakes(asleep)}, also with other start options.` : "No agent was running, so none was put to sleep."); }
}
