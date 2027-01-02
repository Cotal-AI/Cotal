import { agentInventory, shownAgentName, type AgentInventory, type LocalAgent } from "../agents";
import { uncertain } from "../lib/bridge";
import { DaemonRefusal } from "../model";
import { accountsOf } from "../space-rows";
import type { Context } from "./context";
import type { Service } from "./service";

export const agentKey = ({ space, lifecycleUid, name, startedAt }: LocalAgent): string => `agent:${space}:${lifecycleUid ?? `${name}@${startedAt}`}`;

/** `kept` are agents that nobody says run now: the service or their space doesn't answer, or they are on no list any more while something the
 *  person did with them still runs or failed. */
export interface ShownAgents extends AgentInventory { readonly kept: readonly LocalAgent[] }

/** The agents that run on this computer, and the two things the person can do with one. */
export class Agents {
  /** The agents the person did something with, by the key of that. */
  private readonly acted = new Map<string, LocalAgent>();
  /** What each space last listed. */
  private readonly known = new Map<string, readonly LocalAgent[]>();
  constructor(private readonly app: Context, private readonly service: Service) { service.subscribe(() => this.remember()); }

  private remember(): void {
    const { phase, status } = this.service.get();
    if (!status) return this.known.clear();
    if (phase !== "ready") return;
    let read: AgentInventory;
    try { read = agentInventory(status); } catch { return; }
    if (!read.available) return;
    // A space keeps its place, so the rows don't change theirs.
    for (const space of this.known.keys()) if (!read.unreadable.includes(space)) this.known.set(space, []);
    for (const agent of read.agents) this.known.set(agent.space, [...(this.known.get(agent.space) ?? []), agent]);
  }

  /** What the service last said, or nothing before it said anything. A space that is being removed takes its agents along, so they aren't
   *  offered any more. */
  inventory(): ShownAgents | undefined {
    const { phase, status } = this.service.get();
    if (!status) return undefined;
    let read: AgentInventory;
    try { read = agentInventory(status); } catch { read = { agents: [], unreadable: [], starting: [], available: false }; }
    const leaving = new Set(accountsOf(status).filter(account => account.mode === "account").flatMap(account => account.spaces ?? []).filter(row => row.desired === false).map(row => row.space));
    const stays = (space: string) => !leaving.has(space), agents = phase === "ready" ? read.agents.filter(agent => stays(agent.space)) : [], listed = new Set(agents.map(agentKey)), { all } = this.app.operations.get();
    const before = [...this.known].filter(([space]) => stays(space) && (phase !== "ready" || !read.available || read.unreadable.includes(space))).flatMap(([, list]) => list), kept = new Map([...this.acted].filter(([key]) => all[key] && !listed.has(key)));
    for (const agent of before) kept.set(agentKey(agent), agent);
    const liveNames = new Set(agents.filter(agent => agent.state === "running" && !read.unreadable.includes(agent.space)).map(spaceAndName));
    const supersededFailure = (agent: LocalAgent) => all[agentKey(agent)]?.state === "failed" && liveNames.has(spaceAndName(agent));
    return { ...read, agents: agents.filter(agent => agent.state !== "exited" || !supersededFailure(agent)), unreadable: read.unreadable.filter(stays), starting: read.starting.filter(stays), kept: [...kept.values()].filter(agent => !supersededFailure(agent)) };
  }

  /** What a sign-out of an app asks about. The service counts every space there, also one that is being removed. Its agents aren't offered any
   *  more, so while one of this app still runs in it, or nobody can say so, that space counts as one that can't be read. */
  review(application: string): ShownAgents {
    const shown = this.inventory(), { status } = this.service.get(), nothing: ShownAgents = { agents: [], unreadable: [], starting: [], kept: [], available: false };
    if (!shown || !status) return nothing;
    let read: AgentInventory;
    try { read = agentInventory(status); } catch { return nothing; }
    const offered = new Set(shown.agents.map(agentKey)), left = read.agents.filter(agent => agent.application === application && agent.state === "running" && !offered.has(agentKey(agent))).map(agent => agent.space);
    return { ...shown, unreadable: [...new Set([...read.unreadable, ...left])], starting: read.starting };
  }

  /** Whether the service's own list has the agent running, or nothing where the list of its space can't be read. */
  private listed(agent: LocalAgent): boolean | undefined {
    try {
      const { available, unreadable, agents } = agentInventory(this.service.get().status ?? {});
      return available && !unreadable.includes(agent.space) ? agents.some(item => agentKey(item) === agentKey(agent) && item.state === "running") : undefined;
    } catch { return undefined; }
  }

  /** The service was asked just now and has the agent on no list any more, or as ended. */
  private async gone(agent: LocalAgent): Promise<boolean> { return await this.service.read() && this.listed(agent) === false; }

  /** The service says now that it runs, so there is something to do with it. */
  runs(agent: LocalAgent): boolean { return this.inventory()?.agents.some(item => agentKey(item) === agentKey(agent) && item.state === "running") === true; }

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

  /** Where nobody saw the end, or nobody says that the agent runs, the list is read first. It says whether there is something to do. */
  private again(agent: LocalAgent, redo: () => Promise<void>): (error: unknown) => void { return error => void (uncertain(error) || !this.runs(agent) ? this.check(agent) : redo()); }
  check(agent: LocalAgent): Promise<void> {
    return this.app.operations.run(agentKey(agent), { label: "Checking…", failure: `Cotal couldn't check ${shownAgentName(agent.name)}`, look: true }, async ({ signal }) => {
      await this.service.fresh(signal);
      if (this.listed(agent) === undefined) throw new DaemonRefusal("OPERATION_UNKNOWN", "The agents in its space can't be read now, so Cotal can't tell whether it still runs.");
    });
  }

  terminal(agent: LocalAgent): Promise<void> {
    this.acted.set(agentKey(agent), agent);
    return this.app.operations.run(agentKey(agent), { label: "Opening a terminal…", failure: "The terminal didn't open", way: "leave", again: this.again(agent, () => this.terminal(agent)) }, async () => {
      const result = await this.app.bridge.request({ op: "agent-terminal", space: agent.space, lifecycleUid: agent.lifecycleUid });
      if (result.started !== true) throw new DaemonRefusal("OPERATION_FAILED", "Cotal couldn't confirm that the terminal opened.");
      // The computer was asked to open one. Nobody sees whether it did.
      this.app.tell(`Cotal is opening a terminal for ${shownAgentName(agent.name)}.`);
    });
  }
}

const spaceAndName = ({ space, name }: LocalAgent): string => JSON.stringify([space, name]);
