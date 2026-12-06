import {
  AUTH_ENDPOINT, DISPLAY_LABEL_COMMANDS, EpEnvelopeError, TAGS_CAPABILITY,
  registryListingCaller, resolveDisplayLabelCall,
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
      throw new EpEnvelopeError("permission-denied", "Display labels require a user-auth connection with the tags permission.", undefined, "not-executed");
    if (!this.agent.transportConnected || !nc || nc.isClosed() || !bearer)
      throw new EpEnvelopeError("unavailable", "The agent has no live display label credential.", undefined, "not-executed");
    // The pinned nats.js implementation retains the CONNECT name that scoped this listing row.
    const connId = (nc as NatsConnection & { options?: { name?: string } }).options?.name;
    if (!connId) throw new EpEnvelopeError("failed-precondition", "The agent connection has no display label credential binding.", undefined, "not-executed");
    return { nc, bearer, connId, caller: this.agent.ep.serviceRailCaller() };
  }

  async offersLabels(): Promise<boolean> {
    if (!this.agent.config.userAuth) return false;
    const { nc, bearer, connId, caller } = this.credential();
    const claims = JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString("utf8")) as { exp?: number; act?: { scope?: string[] } };
    if (!claims.act?.scope?.includes(TAGS_CAPABILITY)) return false;
    // A fetched renewal can precede its CONNECT. Match its accepted generation to the one on the wire.
    const listing = await registryListingCaller(nc, this.agent.config.space, caller, { connId, exp: claims.exp });
    return listing !== undefined && listing.generation === (await this.agent.ep.listingCaller())?.generation &&
      nc === this.connection && bearer === this.bearer && this.agent.transportConnected;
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
