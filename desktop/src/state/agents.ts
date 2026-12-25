import { agentInventory, shownAgentName, type AgentInventory, type LocalAgent } from "../agents";
import { uncertain } from "../lib/bridge";
import { DaemonRefusal } from "../model";
import { accountsOf } from "../space-rows";
import type { Context } from "./context";
import type { Service } from "./service";

export const agentKey = (agent: LocalAgent): string => `agent:${agent.lifecycleUid ?? agent.name}`;

/** `kept` are agents that are on no list any more while something the person did with them still runs or failed. */
export interface ShownAgents extends AgentInventory { readonly kept: readonly LocalAgent[] }

/** The agents that run on this computer, and the two things the person can do with one. */
export class Agents {
  /** The agents the person did something with, by the key of that. */
  private readonly acted = new Map<string, LocalAgent>();
  constructor(private readonly app: Context, private readonly service: Service) {}

  /** What the service last said, or nothing before it said anything. A space that is being removed takes its agents along, so they aren't
   *  offered any more. */
  inventory(): ShownAgents | undefined {
    const { status } = this.service.get();
    if (!status) return undefined;
    let read: AgentInventory;
    try { read = agentInventory(status); } catch { read = { agents: [], unreadable: [], starting: [], available: false }; }
    const leaving = new Set(accountsOf(status).filter(account => account.mode === "account").flatMap(account => account.spaces ?? []).filter(row => row.desired === false).map(row => row.space));
    const stays = (space: string) => !leaving.has(space), agents = read.agents.filter(agent => stays(agent.space)), listed = new Set(agents.map(agentKey)), { all } = this.app.operations.get();
    return { ...read, agents, unreadable: read.unreadable.filter(stays), starting: read.starting.filter(stays), kept: [...this.acted].filter(([key]) => all[key] && !listed.has(key)).map(([, agent]) => agent) };
  }

  /** The service was asked just now and has the agent on no list any more, or as ended. */
  private async gone(agent: LocalAgent): Promise<boolean> {
    if (!await this.service.read()) return false;
    const { status } = this.service.get();
    try {
      const { available, unreadable, agents } = agentInventory(status ?? {});
      return available && !unreadable.includes(agent.space) && !agents.some(item => agentKey(item) === agentKey(agent) && item.state === "running");
    } catch { return false; }
  }

  stop(agent: LocalAgent): Promise<void> {
    const name = shownAgentName(agent.name);
    this.acted.set(agentKey(agent), agent);
    return this.app.operations.run(agentKey(agent), { label: `Stopping ${name}…`, failure: `${name} is still running`, way: "leave", again: this.again(agent, () => this.stop(agent)) }, async () => {
      try { await this.app.bridge.request({ op: "agent-stop", space: agent.space, lifecycleUid: agent.lifecycleUid }); }
      // However the request ended, an agent that is gone has stopped.
      catch (error) { if (!await this.gone(agent)) throw error; return; }
      await this.service.read();
    });
  }

  /** Where nobody saw the end, the list says whether the agent still runs, and so whether there is something to do. */
  private again(agent: LocalAgent, redo: () => Promise<void>): (error: unknown) => void { return error => void (uncertain(error) ? this.check(agent) : redo()); }
  private check(agent: LocalAgent): Promise<void> {
    return this.app.operations.run(agentKey(agent), { label: "Checking…", failure: `Cotal couldn't check ${shownAgentName(agent.name)}` }, ({ signal }) => this.service.fresh(signal));
  }

  terminal(agent: LocalAgent): Promise<void> {
    this.acted.set(agentKey(agent), agent);
    return this.app.operations.run(agentKey(agent), { label: "Opening a terminal…", failure: "The terminal didn't open", way: "leave", again: this.again(agent, () => this.terminal(agent)) }, async () => {
      const result = await this.app.bridge.request({ op: "agent-terminal", space: agent.space, lifecycleUid: agent.lifecycleUid });
      if (result.started !== true) throw new DaemonRefusal("OPERATION_FAILED", "Cotal couldn't confirm that the terminal opened.");
    });
  }
}
