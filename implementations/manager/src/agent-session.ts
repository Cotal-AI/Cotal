/** `agent-session`: the harness's own ID of the conversation one agent holds now, for a caller who may stop that agent.
 *
 *  The answer holds for this moment. Nothing keeps it or logs it. The caller is checked before the agent is asked and
 *  again after, so no refusal says whether there is an ID, and whatever is uncertain leaves the ID out. */
import type { Connector } from "@cotal-ai/core";
import { confirmedSession } from "./control-session.js";
import type { AsleepSeatRecord } from "./resume.js";
import type { ManagedAgent } from "./seat-types.js";
import { wakeConversation } from "./sleep-relaunch.js";

export interface AgentSessionDeps {
  /** The agent the request names, running or asleep. Throws when this Manager doesn't hold that lifecycle. */
  held(): ManagedAgent;
  running(name: string): ManagedAgent | undefined;
  asleep(name: string): AsleepSeatRecord | undefined;
  connector(name: string): Promise<Pick<Connector, "confirmsSession">>;
  /** Throws unless the caller may stop this agent now. */
  authorize(agent: ManagedAgent): Promise<void>;
}

export async function readAgentSession(deps: AgentSessionDeps): Promise<{ name: string; lifecycleUid: string; sessionId?: string }> {
  const agent = deps.held();
  await deps.authorize(agent);
  const { name, lifecycleUid, handle, control } = agent;
  const runs = (): boolean => deps.running(name) === agent && agent.handle === handle && handle.status() === "running";
  const asked = runs();
  const live = asked && control ? await confirmedSession(control) : undefined;
  const confirms = !asked && (await deps.connector(agent.agent).catch(() => undefined))?.confirmsSession === true;
  await deps.authorize(deps.held());
  deps.held();
  const sessionId = asked ? (runs() ? live : undefined) : confirms ? conversationWakeOpens(deps, name, lifecycleUid) : undefined;
  return { name, lifecycleUid, ...(sessionId === undefined ? {} : { sessionId }) };
}

function conversationWakeOpens(deps: AgentSessionDeps, name: string, lifecycleUid: string): string | undefined {
  const record = deps.running(name) ? undefined : deps.asleep(name);
  if (record?.state !== "asleep" || record.agent.identity.lifecycleUid !== lifecycleUid) return undefined;
  const opens = wakeConversation(record, false);
  return "conversation" in opens && opens.conversation === "same" ? record.sleep.sessionId : undefined;
}
