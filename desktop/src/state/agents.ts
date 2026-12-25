import { agentInventory, shownAgentName, type AgentInventory, type LocalAgent } from "../agents";
import { DaemonRefusal } from "../model";
import type { Context } from "./context";
import type { Service } from "./service";

export const agentKey = (agent: LocalAgent): string => `agent:${agent.lifecycleUid ?? agent.name}`;

/** The agents that run on this computer, and the two things the person can do with one. */
export class Agents {
  constructor(private readonly app: Context, private readonly service: Service) {}

  inventory(): AgentInventory | undefined {
    const { status } = this.service.get();
    try { return status && agentInventory(status); } catch { return undefined; }
  }

  stop(agent: LocalAgent): Promise<void> {
    const name = shownAgentName(agent.name);
    return this.app.operations.run(agentKey(agent), { label: `Stopping ${name}…`, failure: `${name} is still running`, way: "leave" }, async () => {
      await this.app.bridge.request({ op: "agent-stop", space: agent.space, lifecycleUid: agent.lifecycleUid });
      await this.service.read();
    });
  }

  terminal(agent: LocalAgent): Promise<void> {
    return this.app.operations.run(agentKey(agent), { label: "Opening a terminal…", failure: "The terminal didn't open", way: "leave" }, async () => {
      const result = await this.app.bridge.request({ op: "agent-terminal", space: agent.space, lifecycleUid: agent.lifecycleUid });
      if (result.started !== true) throw new DaemonRefusal("OPERATION_FAILED", "Cotal couldn't confirm that the terminal opened.");
    });
  }
}
