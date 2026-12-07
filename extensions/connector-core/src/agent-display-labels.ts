import {
  AUTH_ENDPOINT, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_PERMISSION_DENIED, EpEnvelopeError,
  resolveDisplayLabelCall, resolveService,
} from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";

type Action = keyof typeof DISPLAY_LABEL_COMMANDS;

export function displayLabelAction(endpoint: string, command: string): Action | undefined {
  if (endpoint !== AUTH_ENDPOINT) return undefined;
  return (Object.keys(DISPLAY_LABEL_COMMANDS) as Action[]).find(action => DISPLAY_LABEL_COMMANDS[action] === command);
}

export function isDisplayLabelToolCall(tool: string, args: unknown): boolean {
  const name = /^mcp__.+__(cotal_[a-z0-9_]+)$/.exec(tool)?.[1] ?? tool;
  if (name === "cotal_tags") return true;
  if (name !== "cotal_invoke" || typeof args !== "object" || args === null) return false;
  const { endpoint, command } = args as { endpoint?: unknown; command?: unknown };
  return typeof endpoint === "string" && typeof command === "string" && displayLabelAction(endpoint, command) !== undefined;
}

export class AgentDisplayLabels {
  constructor(private readonly agent: MeshAgent) {}

  async offersLabels(): Promise<boolean> {
    return this.describe().then(result => result !== undefined, () => false);
  }

  async describe(instanceId?: string) {
    if (!this.agent.transportConnected) return undefined;
    const wire = this.agent.ep.presentedUserConnection();
    if (!wire) return undefined;
    const listing = await this.agent.ep.listingCaller();
    if (!listing || !wire.isCurrent()) return undefined;
    const { space } = this.agent.config;
    const commands = Object.values(DISPLAY_LABEL_COMMANDS);
    const service = await resolveService(wire.nc, space, AUTH_ENDPOINT, listing, {
      deadlineMs: 3000, commands, optionalCommands: commands, requireScoped: true,
      ...(instanceId !== undefined ? { classInstanceId: instanceId } : {}),
    });
    if (!wire.isCurrent() || !commands.every(command => service.commands.has(command))) return undefined;
    return service;
  }

  async invoke(action: Action, args: Record<string, unknown> | undefined, deadlineMs?: number) {
    if (!this.agent.config.userAuth)
      throw new EpEnvelopeError("permission-denied", DISPLAY_LABEL_PERMISSION_DENIED, undefined, "not-executed");
    const wire = this.agent.transportConnected ? this.agent.ep.presentedUserConnection() : undefined;
    if (!wire)
      throw new EpEnvelopeError("unavailable", "The agent has no live display label credential.", undefined, "not-executed");
    const call = await resolveDisplayLabelCall(wire.nc, this.agent.config.space, wire, action, deadlineMs);
    try { return await call(args ?? {}); }
    catch (error) {
      if (action === "list" || (error instanceof EpEnvelopeError && error.outcome === "not-executed")) throw error;
      throw new EpEnvelopeError("unavailable", "The display label change could not be confirmed.", undefined, "unknown");
    }
  }
}
