/** Each agent's full logic port, held for the package's own tool specs. Not exported from the
 *  package: a connector reaches the agent through `MeshAgent.eventPlane` only. */
import type { LogicPort } from "./agent-port.js";

const held = new WeakMap<object, LogicPort>();

export function holdLogicPort(agent: object, port: LogicPort): void {
  held.set(agent, port);
}

export function logicPortOf(agent: object): LogicPort {
  const port = held.get(agent);
  if (!port) throw new Error("this agent holds no logic port");
  return port;
}
