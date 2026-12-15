/** Each agent's full logic port and manager-call seam, held for the package's own tool specs.
 *  Not exported from the package: a connector reaches the agent through `MeshAgent.eventPlane` only. */
import type { LogicPort } from "./agent-port.js";
import type { AgentManagerCalls } from "./manager-call.js";

const held = new WeakMap<object, LogicPort>();
const heldManager = new WeakMap<object, AgentManagerCalls>();

export function holdLogicPort(agent: object, port: LogicPort, managerCalls?: AgentManagerCalls): void {
  held.set(agent, port);
  if (managerCalls !== undefined) heldManager.set(agent, managerCalls);
}

export function logicPortOf(agent: object): LogicPort {
  const port = held.get(agent);
  if (!port) throw new Error("this agent holds no logic port");
  return port;
}

export function managerCallsOf(agent: object): AgentManagerCalls | undefined {
  return heldManager.get(agent);
}
