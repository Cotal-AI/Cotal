import {
  AUTH_ENDPOINT, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_PERMISSION_DENIED, EpEnvelopeError,
  resolveDisplayLabelCall, resolveService,
} from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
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
  connection?: NatsConnection;
  bearer?: string;

  constructor(private readonly agent: MeshAgent) {}

  private credential() {
    const nc = this.connection;
    const bearer = this.bearer;
    if (!this.agent.config.userAuth)
      throw new EpEnvelopeError("permission-denied", DISPLAY_LABEL_PERMISSION_DENIED, undefined, "not-executed");
    if (!this.agent.transportConnected || !nc || nc.isClosed() || !bearer)
      throw new EpEnvelopeError("unavailable", "The agent has no live display label credential.", undefined, "not-executed");
    // The pinned nats.js implementation retains the CONNECT name that scoped this listing row.
    const connId = (nc as NatsConnection & { options?: { name?: string } }).options?.name;
    if (!connId) throw new EpEnvelopeError("failed-precondition", "The agent connection has no display label credential binding.", undefined, "not-executed");
    return { nc, bearer, connId, caller: this.agent.ep.serviceRailCaller() };
  }

  async offersLabels(): Promise<boolean> {
    return this.describe().then(result => result !== undefined, () => false);
  }

  async describe(instanceId?: string) {
    if (!this.agent.config.userAuth || !this.agent.transportConnected || !this.connection || !this.bearer) return undefined;
    const nc = this.connection;
    const bearer = this.bearer;
    const listing = await this.agent.ep.listingCaller();
    if (!listing) return undefined;
    const { space } = this.agent.config;
    const commands = Object.values(DISPLAY_LABEL_COMMANDS);
    const service = await resolveService(nc, space, AUTH_ENDPOINT, listing, {
      deadlineMs: 3000, commands, optionalCommands: commands, requireScoped: true,
      ...(instanceId !== undefined ? { classInstanceId: instanceId } : {}),
    });
    if (!commands.every(command => service.commands.has(command))) return undefined;
    const current = await this.agent.ep.listingCaller();
    if (listing.generation !== current?.generation || nc !== this.connection || bearer !== this.bearer || !this.agent.transportConnected) return undefined;
    return service;
  }

  async invoke(action: Action, args: Record<string, unknown> | undefined, deadlineMs?: number) {
    const { nc, ...credential } = this.credential();
    const call = await resolveDisplayLabelCall(nc, this.agent.config.space, credential, action, deadlineMs);
    if (nc !== this.connection || credential.bearer !== this.bearer || !this.agent.transportConnected)
      throw new EpEnvelopeError("unavailable", "The agent connection changed before the display label request was sent.", undefined, "not-executed");
    try { return await call(args ?? {}); }
    catch (error) {
      if (action === "list" || (error instanceof EpEnvelopeError && error.outcome === "not-executed")) throw error;
      throw new EpEnvelopeError("unavailable", "The display label change could not be confirmed.", undefined, "unknown");
    }
  }
}
