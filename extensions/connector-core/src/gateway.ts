/**
 * The Cotal tool surface for a REMOTE MCP server: one server, many conversations.
 *
 * A stdio connector is one process per session, so its tools reach the mesh through the one
 * {@link MeshAgent} that process owns. A remote server has no such anchor. A hosted MCP client such
 * as Claude pools one OAuth bearer and one MCP transport session across every conversation of an
 * account, so nothing on a request says which conversation sent it. Each conversation therefore
 * opens its own connection with `cotal_connect` and names it on each connection-scoped call. A
 * missing or foreign handle refuses and runs nothing. No call falls back to another connection,
 * because that would put one conversation's words under another's identity.
 *
 * The embedder owns everything account-shaped through {@link GatewayHost}: authentication,
 * credential issuance and revocation, and durable records. This module owns the surface, the name
 * rule and, through {@link handleGatewayRequest}, the MCP server itself, so an embedder never needs
 * an MCP SDK of its own.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { McpError, ErrorCode, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { assertValidName, CONVERSATION_BASELINE, conversationSelection, MAX_NAME_LENGTH, SELECTION_MAX_ITEMS, type ConversationPending, type ConversationSelection } from "@cotal-ai/core";
import { DOCS_VERSION } from "./docs.js";
import { currentToolConfig, cotalToolSpecs, orientationCard, parseToolArgs, PATTERN_SEND_HELP, type CotalToolSpec, type ToolResult } from "./tool-specs.js";
import { connectionNotReadyWarning, stalledInboxNotice } from "./tool-specs-inbox.js";
import { toolResultContent } from "./tools.js";
import { hostedOverview, OVERVIEW, type OverviewPresence } from "./tool-overview.js";
import { briefing } from "./briefing.js";
import { annotate, leftOut, renderLeftOut, type LeftOut } from "./connect-shortfall.js";
import type { MeshAgent, NativeTurnParticipationLease } from "./agent.js";
import { wakesForAttention } from "./agent-inbox-model.js";
import type { AgentConfig } from "./config.js";
import { channelAccessLine } from "./channel-access.js";
import type { AttachmentFolders } from "./tool-specs-artifacts.js";
import { renderInboxPreview, type RenderedInboxPreview } from "./framing.js";
import { GATEWAY_READ_TOOLS, gatewayReadHelp, gatewayReadParent } from "./tool-specs-gateway-reads.js";
import { canSessionAsk, LIVE_RIGHT_ASK_TOOL } from "./session-capabilities.js";
import { hostTools, runHostTool, type GatewayHostTool, type GatewayHostTools } from "./gateway-host-tools.js";

export type { OverviewPresence } from "./tool-overview.js";
export { GATEWAY_READ_TOOLS } from "./tool-specs-gateway-reads.js";
export type { GatewayHostTool, GatewayHostToolBlock, GatewayHostToolResult, GatewayHostTools } from "./gateway-host-tools.js";

/** Thrown by {@link GatewayHost.open} when, and only when, the issuer reports that the name already
 *  exists. It is the one failure that moves `cotal_connect` to the next candidate name. An auth,
 *  quota, permission or network failure must be any other error, so it reaches the caller instead
 *  of being retried under a different name. */
export class NameTaken extends Error {
  constructor(readonly taken: string) {
    super(`name ${JSON.stringify(taken)} is taken`);
    this.name = "NameTaken";
  }
}

/** Refuses a second connection and names the one this conversation has. It may never have seen that id: an
 *  interrupted `cotal_connect` finishes without a reader. Only for a host that knows which conversation asks. */
export function alreadyConnected(who: string, { id, agent, config }: GatewayConnection): Error {
  return new Error(`${who} already has a connection as ${JSON.stringify(agent.displayName)} in space ${JSON.stringify(config.space)}, with connection_id ${id}. ` +
    "Use that connection_id. Only to connect under another name, space or permissions, pass it to cotal_disconnect first: that gives up any approval the person gave for it.");
}

const SPACE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** An issuer is waiting for the person to review permissions. This is not a connection or an
 *  authorization; only the authority's authenticated approval page can record the decision.
 *  `space`, when the host knows which mesh this approval would join, is named in the pending result. */
export class ApprovalRequired extends Error {
  readonly space?: string;
  constructor(readonly pending: ConversationPending, space?: string, readonly reason?: string) {
    super("the person must approve this connection's permissions");
    this.name = "ApprovalRequired";
    this.space = space !== undefined && SPACE_NAME.test(space) ? space : undefined;
  }
}

/** One live connection: a mesh identity serving one conversation. */
export interface GatewayConnection {
  readonly id: string;
  readonly agent: MeshAgent;
  readonly config: AgentConfig;
  /** The tools this connection may call. Defaults to {@link GATEWAY_TOOLS}.
   *  Only tools the embedder registers count; opt-in reads use the parent tool's entry. One of the
   *  embedder's own {@link GatewayOptions.hostTools} runs only where this names it. */
  readonly tools?: ReadonlySet<string>;
  /** Where this connection's {@link GATEWAY_FILE_TOOLS} work, set only by a host that runs on the
   *  computer the conversation works on. Without it those tools are not offered, whatever `tools`
   *  lists: a hosted embedder's disk is not the person's. */
  readonly files?: AttachmentFolders;
  /** The resumed connection uses a current grant different from its saved approval. */
  readonly accessChanged?: true;
  /** What the host reports about the request it opened this connection for. Display only: the
   *  connect result shows it beside what the call asked for and what the configuration holds, and it
   *  cannot add, hide or change either. `approved` is the selection the host reports approved, with
   *  an empty selection meaning nothing approved. Each reason names a requested item by kind and name,
   *  and its `code` is one of `outside-access` or `not-approved`; stock words it and never prints the
   *  code or any text a host supplies. */
  readonly outcome?: {
    readonly approved?: ConversationSelection;
    readonly reasons?: readonly { readonly kind: LeftOut["kind"]; readonly name: string; readonly code: string }[];
  };
}

/** What the embedding service supplies. Every method receives the authenticated account, never a
 *  value a tool argument chose. */
export interface GatewayHost {
  /** The account the request authenticated as. Throw when the request carries no valid
   *  authentication; the tool then runs nothing. `meta` is the tool call's request `_meta`, which
   *  the MCP client sets and the model's arguments cannot reach. Only a host whose client is the
   *  native harness itself, over stdio, may bind to it. */
  account(auth: AuthInfo | undefined, meta?: Readonly<Record<string, unknown>>): string;
  /** Open a fresh connection for `account` named exactly `name`. Throw {@link NameTaken} only for
   *  an authoritative name collision. The collision check and the issue must be one atomic step per
   *  account: an `open` racing another for the same name throws `NameTaken` rather than also
   *  succeeding, or two conversations end up sharing one name. Error messages reach the caller,
   *  so they must not carry secrets. `selection` is only a proposal, never the person's consent.
   *  Throw {@link ApprovalRequired} until the person approves through the authority's own UI; issue
   *  only their approved selection within their current access. Pass that error the space this
   *  connection is bound to when the caller cannot name it. `approvalId` is an untrusted resume
   *  handle, never proof of approval. Bind it to this account, name and unchanged request, and do not
   *  reuse an issued approval for another connection. `space`, when the schema offers it, is the
   *  mesh the caller named. When omitted, use the embedder's default resolution. A present value
   *  is already a non-blank token. Resolve that mesh or refuse, and never substitute
   *  another space's pending or live identity. `suggest` is true only when the embedder enabled
   *  {@link GatewayOptions.suggest} and the call left `capabilities` out. It is advisory and never part
   *  of `selection`. With an `approvalId` it is still the call's own: a host resumes only a request whose
   *  suggestion is the one the call carries, except that a call naming no selection resumes the request
   *  as it was made. */
  open(account: string, name: string, context?: string, selection?: ConversationSelection, approvalId?: string, space?: string, suggest?: boolean): Promise<GatewayConnection>;
  /** The connection `id` if `account` owns it, otherwise undefined. Never a default. Throw, with the
   *  reason and the retry, when `account` owns `id` but it can no longer serve, such as a
   *  disconnected connection whose cleanup is unfinished. */
  find(account: string, id: string): Promise<GatewayConnection | undefined>;
  /** Read presence visible to this authenticated account without opening or selecting a connection.
   *  Return only the fields of {@link OverviewPresence} for each participant and throw if a live read
   *  cannot be made. `agent` is a display name or an instance ID. It is an untrusted filter, never a
   *  credential or workspace selector. Inbox data belongs to a connection. */
  overview?(account: string, agent?: string): Promise<readonly OverviewPresence[]>;
  /** Stop and release one connection `account` owns. False when it owns no such connection. */
  close(account: string, id: string): Promise<boolean>;
  /** Reconnect guidance for the host-bound native session, never selected by a connection ID. */
  savedApproval?(account: string): Promise<string | undefined>;
  /** Authorize or renew finite workflow-turn participation for this exact personal connection.
   * Omit to offer no participation tool. The host must obtain this lease from manager/auth
   * authority, not construct authority from caller input. */
  participate?(account: string, connection: GatewayConnection): Promise<NativeTurnParticipationLease>;
}

/** The mesh tools a remote conversation may call by default. An embedder may explicitly offer
 *  more per connection, within {@link NATIVE_GATEWAY_TOOLS}. */
export const GATEWAY_TOOLS: ReadonlySet<string> = new Set([
  "cotal_orientation",
  "cotal_connection_status",
  "cotal_roster",
  OVERVIEW,
  "cotal_docs",
  "cotal_inbox",
  "cotal_history",
  "cotal_send",
  "cotal_dm",
  "cotal_anycast",
  "cotal_status",
  "cotal_channel_info",
  "cotal_channels",
  "cotal_channel_mode",
  "cotal_join",
  "cotal_leave",
]);

/** The tools that send a file, fetch one and take back one sent to a peer. A connection is offered them when its
 *  grant holds `artifacts`, and the one that fetches when it holds `artifacts-read`, where its host lists them and
 *  it names its {@link GatewayConnection.files}. */
export const GATEWAY_FILE_TOOLS: ReadonlySet<string> = new Set(["cotal_artifact_fetch", "cotal_artifact_send", "cotal_artifact_unshare"]);

/** What an embedder may register beyond {@link GATEWAY_TOOLS}: process, workflow, file and
 *  reconnect tools, and the images of a turn the connection's own connector holds. A connection
 *  calls one only when its host lists it in
 *  {@link GatewayConnection.tools}, and the manager or endpoint that serves the call still decides
 *  it from the connection's own grant. `cotal_yield` is not here: a conversation is not a managed
 *  seat, so no run turn is ever addressed to it. */
export const NATIVE_GATEWAY_TOOLS: ReadonlySet<string> = new Set([
  ...GATEWAY_TOOLS,
  "cotal_spawn",
  "cotal_persona",
  "cotal_personas",
  "cotal_despawn",
  "cotal_run",
  "cotal_turn_participate",
  "cotal_yield",
  "cotal_reconnect",
  "cotal_turn_images",
  ...GATEWAY_FILE_TOOLS,
  LIVE_RIGHT_ASK_TOOL,
]);

/** The service endpoint tools an embedder may also register: list, describe and invoke the endpoints
 *  a connection's own identity may call. Registering or listing them grants nothing: the endpoint
 *  decides each call from its caller grant for that identity, as it does for any agent. They are not
 *  in {@link NATIVE_GATEWAY_TOOLS}, so a host that registers that set offers no endpoint tool unless it
 *  adds these too. */
export const GATEWAY_ENDPOINT_TOOLS: ReadonlySet<string> = new Set(["cotal_endpoints", "cotal_describe", "cotal_invoke"]);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const ADDITIVE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const UPDATING = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
/** An invoke runs another service's command, which can change things outside the mesh. */
const EXTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

// Inbox and wait consume messages, and anycast can cancel a request. Status can change attention,
// and disconnect, leave and channel mode can remove a connection or subscription. None of those are
// read-only queries. Sends cannot be recalled, and spawn starts a process on the person's behalf.
const GATEWAY_ANNOTATIONS: Readonly<Record<string, ToolAnnotations>> = {
  // A new request can replace a pending one or lead the host to close an older idle connection.
  cotal_connect: UPDATING,
  cotal_disconnect: UPDATING,
  cotal_wait: UPDATING,
  cotal_orientation: READ_ONLY,
  cotal_connection_status: READ_ONLY,
  cotal_roster: READ_ONLY,
  // Refreshing a page can fetch it from the public documentation site.
  cotal_docs: { ...READ_ONLY, openWorldHint: true },
  cotal_inbox: UPDATING,
  cotal_history: READ_ONLY,
  cotal_send: UPDATING,
  cotal_dm: UPDATING,
  cotal_anycast: UPDATING,
  cotal_status: UPDATING,
  cotal_channel_info: READ_ONLY,
  cotal_channels: READ_ONLY,
  cotal_channel_mode: UPDATING,
  cotal_join: ADDITIVE,
  cotal_leave: UPDATING,
  // Spawned agents can act outside the mesh with the access their host allows.
  cotal_spawn: EXTERNAL,
  cotal_persona: UPDATING,
  cotal_personas: READ_ONLY,
  cotal_despawn: UPDATING,
  // Workflow runs can start agents that act with the access their host allows.
  cotal_run: EXTERNAL,
  cotal_turn_participate: UPDATING,
  cotal_yield: UPDATING,
  cotal_reconnect: ADDITIVE,
  cotal_endpoints: READ_ONLY,
  cotal_describe: READ_ONLY,
  cotal_invoke: EXTERNAL,
};

function gatewayAnnotations(name: string): ToolAnnotations {
  const annotations = GATEWAY_READ_TOOLS.has(name) ? READ_ONLY : GATEWAY_ANNOTATIONS[name];
  if (!annotations) throw new Error(`Missing gateway tool annotations for ${name}`);
  return annotations;
}

/** What `cotal_connect` says about selection when the embedder enables it. With `suggest`, the
 *  sentence about leaving capabilities out follows the one about a single request. */
const selectionText = (suggest: boolean): string =>
  "Ask for what this conversation already knows it needs, in this call: the channels the person named or the " +
  "task needs, a role it should answer, and spawn or run if it will start agents or workflow runs. On a signed-in mesh, the person " +
  "then approves one request instead of a second one later. " +
  (suggest
    ? "On a signed-in mesh, if you leave capabilities out of a new request, the person sees spawn and run already ticked " +
      "(only the ones they can grant) and can untick either before approving. Pass an empty capabilities list to ask for neither. "
    : "") +
  "Channels, role and capabilities are a proposal for the person to review, edit and approve in Cotal, " +
  "not permission to connect. Without them the proposal has no ordinary channel access or role, but still " +
  "allows direct messages and publication of this conversation's own activity. Only the person's approved " +
  "permissions within their current access may be issued. Joining an approved channel is a separate step.";

const selectionShape = (suggest: boolean) => ({
  channels: z
    .array(z.strictObject({ channel: z.string().min(1), access: z.enum(["read", "read-post"]) }))
    .max(SELECTION_MAX_ITEMS)
    .optional()
    .describe("Channels this connection may join and read, or read and post to. A pattern such as team.* or team.> covers every matching channel, including ones created later."),
  role: z.string().min(1).optional().describe("A role to hold, so role requests (cotal_anycast) reach this connection."),
  capabilities: z
    .array(z.enum(["spawn", "run", "artifacts"]))
    .optional()
    .describe("spawn: start and stop agents through a manager. run: start and manage workflow runs. artifacts: put, fetch and list artifacts on the channels you may read." +
      (suggest ? " Leave it out to have spawn and run ticked when the person reviews a new request, or pass an empty list for neither." : "")),
});

/** The canonical selection a `cotal_connect` call names, or undefined when it names none. */
function selectionOf(input: Record<string, unknown>): ConversationSelection | undefined {
  const { channels, role, capabilities } = input as Parameters<typeof conversationSelection>[0];
  if (channels === undefined && role === undefined && capabilities === undefined) return undefined;
  return conversationSelection({ channels, role, capabilities });
}

/** Whether a call asks the approval page to tick spawn and run: only when it left `capabilities` out,
 *  which is not the same as passing an empty list. */
const suggestsOf = (input: Record<string, unknown>): boolean => input.capabilities === undefined;

/** An explicit empty `capabilities` list with no channels and no role, on a host that suggests, asks
 *  for the baseline request: neither spawn nor run, and no suggestion. The host receives
 *  {@link CONVERSATION_BASELINE} in place of a selection, so the CLI, which knows the mesh, opens it only
 *  on a signed-in mesh and refuses it on every other. A conversation with a saved approval, or one
 *  whose saved approval cannot be read, keeps the refusal: an empty list never resumes it. */
async function asksForNeither(host: GatewayHost, account: string, options: GatewayOptions, input: Record<string, unknown>): Promise<boolean> {
  if (options.selection !== true || options.suggest !== true) return false;
  if (!Array.isArray(input.capabilities) || input.capabilities.length || input.channels !== undefined || input.role !== undefined) return false;
  const saved = await host.savedApproval?.(account).catch(() => "unreadable");
  return !saved;
}

/** How many names `cotal_connect` tries: the requested one, then `_2` up to this suffix. */
export const GATEWAY_NAME_ATTEMPTS = 20;

/** The longest `cotal_wait` holds one call when the embedder sets no bound, in seconds. A held call
 *  has to end before anything in front of the gateway does. The reply is one JSON body, so its first
 *  byte goes out when the wait ends: Claude Code gives a remote server 60 seconds to that byte,
 *  Cloudflare ends an origin response after about 100, and claude.ai ends a tool call after 240. */
export const GATEWAY_WAIT_SECONDS = 50;
/** How often a held `cotal_connect` asks the host again about a pending approval. */
const APPROVAL_POLL_MS = 2000;
/** What a held `cotal_connect` leaves of the wait bound for the connect that follows an approval. */
const APPROVAL_SETTLE_SECONDS = 25;

/** The part of an MCP server the gateway tools register on. */
export type GatewayToolServer = Pick<McpServer, "registerTool">;

/** How an embedder tunes the surface for what sits in front of it. */
export interface GatewayOptions {
  /** Replace the default approval instructions in the cotal_connect tool description. */
  connectDescription?: string;
  /** A native embedder binds the connect call to a host-observed conversation. The value is only
   * a routing key, never authentication; the host must validate its own binding before issue. */
  connectContext?: boolean;
  /** The tools to register, within {@link NATIVE_GATEWAY_TOOLS}, {@link GATEWAY_ENDPOINT_TOOLS} and {@link GATEWAY_READ_TOOLS}. Defaults to {@link GATEWAY_TOOLS}.
   *  Registering a tool offers it to no connection by itself: see {@link GatewayConnection.tools}. */
  tools?: ReadonlySet<string>;
  /** The embedder's own tools, beside Cotal's. A call needs a connection that its account owns and
   *  whose {@link GatewayConnection.tools} names the tool, and it ends after at most `waitSeconds`. */
  hostTools?: GatewayHostTools;
  /** `cotal_connect` takes the channels, role and capabilities a connection requests
   *  within the person's own access, and hands the canonical selection to {@link GatewayHost.open}. */
  selection?: boolean;
  /** With `selection`, a `cotal_connect` call that leaves `capabilities` out tells {@link GatewayHost.open}
   *  to suggest spawn and run on a new request, and the tool says so. Off by default: only a host that
   *  passes the suggestion on to an authority that shows it should turn it on. */
  suggest?: boolean;
  /** Let `cotal_connect` name a space and pass it to {@link GatewayHost.open}. A hosted embedder
   *  may enable this when it checks membership and approval for the chosen space. */
  space?: boolean;
  /** Offer an `approval_id` resume handle for hosted permission requests. The host must validate
   *  its exact request binding and record the person's decision independently of this handle. */
  approvalResume?: boolean;
  /** The longest `cotal_wait` may hold one call, in whole seconds. Defaults to
   *  {@link GATEWAY_WAIT_SECONDS}. Keep it under every proxy and client timeout on the path. */
  waitSeconds?: number;
  /** How long `cotal_connect` holds one call while its permission request is pending, in whole
   *  seconds. It asks the host again every 2 seconds with the same approval and returns connected
   *  when the person approves. 0 returns the pending result at once, which is the default here.
   *  {@link handleGatewayRequest} sets it for an endpoint with `approvalResume`. */
  approvalHoldSeconds?: number;
  /** A way to wake the client other than a held `cotal_wait`, for an embedder whose client can be
   *  woken. Without it a conversation hears messages only when it calls a tool. */
  wake?: GatewayWake;
}

/** How an embedder wakes its client when a connection has something to read. */
export interface GatewayWake {
  /** Called when a connection gets something that ends a `cotal_wait` while none holds it, and
   *  again on explicit rearm or once at turn end for an unread head. True means a reader heard it. */
  signal(connection: GatewayConnection, preview: RenderedInboxPreview): boolean;
  /** Offer complete messages eligible to wake the reader. Return true while it owns an offer. */
  inline?(connection: GatewayConnection, check: () => void): boolean;
  /** What `cotal_connect` adds about listening, read when the connection opens: whether this
   *  client will be woken. */
  listening(connection: GatewayConnection): string;
  /** Whether other tool results should recommend an inbox read. A full-content native reader can
   *  suppress that advice while it owns delivery; notification-only clients keep the default. */
  inboxNotice?(connection: GatewayConnection): boolean;
  /** Called once with the rearm callback. With no connection, reoffer unread work to a replacement
   *  reader. A settled inline handoff rearms only its own connection; false clears its latch without
   *  immediately retrying a refused delivery. */
  attach?(rewake: (connection?: GatewayConnection, fireNow?: boolean) => void): void;
}

/** The names `cotal_connect` tries for `base`, in order. */
export function gatewayNames(base: string, attempts = GATEWAY_NAME_ATTEMPTS): string[] {
  return [base, ...Array.from({ length: attempts - 1 }, (_, i) => {
    const suffix = `_${i + 2}`;
    // A cut through a surrogate pair leaves its high surrogate at the end of the prefix.
    const prefix = base.slice(0, MAX_NAME_LENGTH - suffix.length).replace(/[\uD800-\uDBFF]$/, "");
    return `${prefix}${suffix}`;
  })];
}

const CONNECTION_REQUIRED =
  "CONNECTION_REQUIRED: no connection with that connection_id belongs to this account. Call cotal_connect " +
  "for this conversation and pass the connection_id it returns. Nothing was done.";

async function connectionRequired(host: GatewayHost, account: string) {
  const approved = await host.savedApproval?.(account).catch(() => undefined);
  return refuse(approved ? `CONNECTION_REQUIRED: no connection with that connection_id belongs to this account. Nothing was done. ${approved}` : CONNECTION_REQUIRED);
}

/** One tool list serves every connection, so the advertised shapes come from a configuration with
 *  no identity and no channels. Each call still runs against its connection's own configuration. */
const ADVERTISED: AgentConfig = {
  space: "",
  name: "",
  servers: "",
  subscribe: [],
  allowSubscribe: [],
  allowPublish: [],
  capabilities: ["artifacts"],
  liveRightsAsk: true,
  kind: "agent",
  tls: false,
};

/** `cotal_send`'s channel description is the one advertised text that names a configuration's
 *  default channel. Connections can read different channels, so the advertised text names none. */
const SEND_CHANNEL =
  "Channel to send on. Omit it to use this connection's default, the first concrete channel it reads and " +
  "may post to (cotal_orientation lists both); with none, an omitted channel is refused. " +
  `${PATTERN_SEND_HELP} Reply on the channel you received a message on.`;

const CONNECTION_ID = z
  .string()
  .min(1)
  .describe("The connection_id cotal_connect returned in THIS conversation. Never reuse another conversation's.");

/** The one renderer every surface uses (`tools.ts`), with structured content left off, as this one
 *  has always answered. A tool's images ride it, so a conversation that reads them through the
 *  gateway gets the image parts a local session gets. */
function toContent(r: ToolResult) {
  return toolResultContent(r, false);
}

const refuse = (text: string) => toContent({ text, isError: true });

/** What a message that wakes a `cotal_wait` from ChatGPT carries after it. ChatGPT shows a reply, and in
 *  voice speaks it, only when the model's tool run ends, and a model asked to keep listening chains waits
 *  for a minute or more before that. This line ends the run so the message is shown or spoken at once. */
export const WAIT_REPORT_NOW =
  "Stop waiting and tell the person this message now. Do not call cotal_wait again in this turn; they can ask you to keep listening after you tell them.";

/** A ChatGPT tool call, by the conversation id ChatGPT documents on every call: `_meta["openai/session"]`. */
const fromChatGpt = (meta: unknown): boolean =>
  typeof meta === "object" && meta !== null && typeof (meta as Record<string, unknown>)["openai/session"] === "string";

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The last diagnostic from an app-identity subprocess that exited without a JSON reply. */
export function appIdentityDiagnostic(stderr: string, upgrade?: string): string | undefined {
  const plain = stripVTControlCharacters(stderr);
  if (/Unknown option ['"]--(?:require-approval|name|space|session|events|selection|suggest)['"]|unknown command:\s*app-identity\b/i.test(plain))
    return upgrade ?? "The installed Cotal CLI is too old for this connection. Update Cotal with `cotal update --self`, then try again. No connection was started.";
  return plain.trim().split(/\r?\n/).at(-1)
    ?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim().replace(/^\u2717\s+/, "").slice(0, 500) || undefined;
}

/** Focus @mentions per agent since a gateway read last cleared them. In `focus` an @mention is
 *  acked at ingest and recalled by the next `cotal_inbox`, so nothing buffered marks it, and one
 *  that arrives between two waits would otherwise end neither. */
const focusMentions = new WeakMap<MeshAgent, { count: number }>();

/** `agent`'s focus @mention count, counted from the first time the gateway asks. Attention reaches
 *  `focus` only through a gateway call, and every call asks, so the count starts in time. */
function mentionsOf(agent: MeshAgent): { count: number } {
  let mentions = focusMentions.get(agent);
  if (!mentions) {
    const m = { count: 0 };
    agent.on("mention-wake", () => (m.count += 1));
    focusMentions.set(agent, (mentions = m));
  }
  return mentions;
}

/** What should wake a gateway connection: {@link MeshAgent.inboxWake}, the rule a local seat's push
 *  follows (direct messages, role requests and @mentions always, other channel traffic only in
 *  `open`), plus the focus @mentions it has not read. */
function wakeCount(agent: MeshAgent): number {
  return agent.inboxWake() + mentionsOf(agent).count;
}

/** Resolves true when `signal` aborts, false when `ms` elapses. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(true); }, { once: true });
  });
}

/**
 * Resolve true once `agent` has something that should wake it, or false after `ms`, on abort, or
 * when the agent stops.
 *
 * The SDK aborts `signal` when the request's connection closes, so a wait its client gave up on
 * stops listening instead of taking the next message to a closed socket. The signal belongs to that
 * one request, so its listener ends with the request and needs no removal. The handler awaits the
 * host first, so the signal can already be aborted and the agent already stopped here, and neither
 * then fires an event.
 */
function waitForWake(agent: MeshAgent, ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || agent.stopping) return Promise.resolve(false);
  if (wakeCount(agent) > 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const check = () => {
      if (wakeCount(agent) > 0) finish(true);
    };
    const mentioned = () => finish(true);
    const stopped = () => finish(false);
    const abort = () => finish(false);
    const timer = setTimeout(() => finish(false), ms);
    function finish(woke: boolean) {
      clearTimeout(timer);
      agent.off("incoming", check);
      agent.off("mention-wake", mentioned);
      agent.off("stopping", stopped);
      resolve(woke);
    }
    agent.on("incoming", check);
    agent.on("mention-wake", mentioned);
    agent.on("stopping", stopped);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** Run `spec` for a connection with the request's signal, so a read whose client is gone clears
 *  nothing. A `cotal_inbox` read that clears also clears the focus @mention count, since its recall
 *  carries them. */
async function runFor(spec: CotalToolSpec, c: GatewayConnection, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const result = await spec.run(c.agent, c.config, parseToolArgs(spec, args), { signal });
  if (spec.name === "cotal_inbox" && !args.peek && !args.discard && !signal.aborted) mentionsOf(c.agent).count = 0;
  return result;
}

/** The line most routed tools add when messages are waiting, so a
 *  conversation that never polls still learns of them on its next call. */
function waitingNotice(agent: MeshAgent, suppress: boolean): { type: "text"; text: string } | undefined {
  if (agent.config.connector === "claude") {
    const text = stalledInboxNotice(agent);
    if (text) return { type: "text", text };
  }
  if (suppress) return undefined;
  const n = wakeCount(agent);
  if (!n) return undefined;
  return { type: "text", text: `${n} new message${n === 1 ? "" : "s"} waiting. Read ${n === 1 ? "it" : "them"} with cotal_inbox.` };
}

function registerRoutedGatewayTools(
  server: GatewayToolServer,
  host: GatewayHost,
  source: string,
  offered: ReadonlySet<string>,
  toolsOf: (connection: GatewayConnection) => ReadonlySet<string>,
  holdFor: <T>(connection: GatewayConnection, run: () => Promise<T>) => Promise<T>,
  wake: GatewayOptions["wake"],
): void {
  for (const spec of cotalToolSpecs(ADVERTISED, source, undefined, offered)) {
    const overview = spec.name === OVERVIEW;
    const channel = spec.name === "cotal_send" ? (spec.schema.shape.channel as z.ZodType | undefined) : undefined;
    const shape = channel ? spec.schema.extend({ channel: channel.describe(SEND_CHANNEL) }) : spec.schema;
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        annotations: spec.annotations ?? gatewayAnnotations(spec.name),
        description: `${spec.description}${gatewayReadHelp(spec.name, offered)} ${overview && host.overview ? "Omit connection_id for presence and activity only." : "Requires this conversation's connection_id from cotal_connect."}`,
        inputSchema: shape.extend({ connection_id: overview && host.overview ? CONNECTION_ID.optional() : CONNECTION_ID }),
      },
      async (args: Record<string, unknown>, extra) => {
        const { connection_id, ...rest } = args as { connection_id?: string; agent?: string } & Record<string, unknown>;
        let account: string;
        try {
          account = host.account(extra.authInfo, extra._meta);
        } catch (e) {
          return refuse(`not authenticated: ${errorText(e)}`);
        }
        if (connection_id === undefined) {
          const read = overview && host.overview;
          if (!read) return refuse(CONNECTION_REQUIRED);
          return toContent(await hostedOverview(() => read.call(host, account, rest.agent), rest.agent));
        }
        const c = await host.find(account, connection_id);
        if (!c) return connectionRequired(host, account);
        // A tool the host did not grant this connection, or whose capability its credential lacks.
        const config = spec.name === LIVE_RIGHT_ASK_TOOL ? currentToolConfig(c.agent, c.config) : c.config;
        const own = cotalToolSpecs(config, source, undefined, toolsOf(c), undefined, c.files, true).find((s) => s.name === spec.name);
        if (!own) return refuse(`${spec.name} is not available on this connection.`);
        const run = async () => {
          try {
            return toContent(await runFor(own, c, rest, extra.signal));
          } catch (e) {
            return refuse(errorText(e));
          }
        };
        const result = spec.name === "cotal_inbox" ? await holdFor(c, run) : await run();
        // The opt-in reads must stay passive; waitingNotice can prune lapsed inbox copies.
        const notice = overview || spec.name === "cotal_inbox" || GATEWAY_READ_TOOLS.has(spec.name) ? undefined : waitingNotice(c.agent, wake?.inboxNotice?.(c) === false);
        return notice ? { ...result, content: [...result.content, notice] } : result;
      },
    );
  }
}

/** The embedder's own tools, behind the same door as Cotal's: an authenticated account and a connection it owns. */
function registerHostTools(server: GatewayToolServer, host: GatewayHost, tools: readonly GatewayHostTool[], seconds: number, wake: GatewayOptions["wake"]): void {
  for (const tool of tools)
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        annotations: tool.annotations,
        ...(tool.meta ? { _meta: tool.meta } : {}),
        description: `${tool.description} Requires this conversation's connection_id from cotal_connect.`,
        inputSchema: z.strictObject({ ...tool.schema, connection_id: CONNECTION_ID }),
      },
      async (args: Record<string, unknown>, extra) => {
        const { connection_id, ...rest } = args as { connection_id: string } & Record<string, unknown>;
        let account: string;
        try {
          account = host.account(extra.authInfo, extra._meta);
        } catch (e) {
          return refuse(`not authenticated: ${errorText(e)}`);
        }
        const c = await host.find(account, connection_id);
        if (!c) return connectionRequired(host, account);
        if (!c.tools?.has(tool.name)) return refuse(`${tool.name} is not available on this connection.`);
        const result = await runHostTool(tool, c, rest, extra.signal, seconds);
        const notice = waitingNotice(c.agent, wake?.inboxNotice?.(c) === false);
        return notice ? { ...result, content: [...result.content, notice] } : result;
      },
    );
}

/**
 * Register the remote surface on `server`: `cotal_connect`, `cotal_disconnect`, `cotal_wait`, and
 * each tool in {@link GATEWAY_TOOLS}. Only `cotal_overview` may omit `connection_id`, and only a
 * host with its own account-scoped presence read can answer that call.
 *
 * Each call is parsed and run against the spec built from that connection's own configuration, so a
 * connection's channels and grants decide what the call does.
 *
 * A remote MCP client gives the server no way to start a turn, so a conversation hears a message
 * only when it calls a tool. `cotal_wait` is the call that listens: it holds until a message
 * arrives and then returns it, and most other routed tools say when messages are waiting.
 */
export function registerCotalGatewayTools(
  server: GatewayToolServer,
  host: GatewayHost,
  source = "gateway",
  options: GatewayOptions = {},
): void {
  const waitSeconds = options.waitSeconds ?? GATEWAY_WAIT_SECONDS;
  if (!Number.isInteger(waitSeconds) || waitSeconds < 1) {
    throw new Error(`waitSeconds must be a whole number of seconds, at least 1; got ${waitSeconds}`);
  }
  const approvalHoldSeconds = options.approvalHoldSeconds ?? 0;
  if (!Number.isInteger(approvalHoldSeconds) || approvalHoldSeconds < 0) {
    throw new Error(`approvalHoldSeconds must be a whole number of seconds, 0 or more; got ${approvalHoldSeconds}`);
  }
  const offered = options.tools ?? GATEWAY_TOOLS;
  for (const name of offered)
    if (!NATIVE_GATEWAY_TOOLS.has(name) && !GATEWAY_ENDPOINT_TOOLS.has(name) && !GATEWAY_READ_TOOLS.has(name)) throw new Error(`the gateway cannot offer ${name}`);
  const own = hostTools(options.hostTools);
  // What one connection may call: what is registered and what its host granted it.
  const toolsOf = (c: GatewayConnection) => new Set([...offered].filter((name) =>
    (name === LIVE_RIGHT_ASK_TOOL ? canSessionAsk(c.agent) : (c.tools ?? GATEWAY_TOOLS).has(gatewayReadParent(name) ?? name)) &&
    (c.files !== undefined || !GATEWAY_FILE_TOOLS.has(name))));
  const wake = options.wake;
  // Connections signalled and not read since, how many waits and reads hold each one, those that
  // got something while held, the check each one's last hold runs, and the check for each watched
  // connection, which the rewake runs again.
  const signalled = new WeakSet<MeshAgent>();
  const holding = new WeakMap<MeshAgent, number>();
  const missed = new WeakSet<MeshAgent>();
  const checks = new WeakMap<MeshAgent, () => void>();
  const watched = new Map<GatewayConnection, (fireNow?: boolean) => void>();
  wake?.attach?.((connection, fireNow) => {
    if (connection) watched.get(connection)?.(fireNow);
    else for (const fire of watched.values()) fire(fireNow);
  });
  const watch = (c: GatewayConnection) => {
    if (!wake) return;
    // Counted before `fire` runs, so a focus @mention is in the count `fire` reads.
    mentionsOf(c.agent);
    const fire = () => {
      if (c.agent.stopping || wakeCount(c.agent) === 0) return;
      // A held connection is checked again when the last hold ends (see holdFor).
      if ((holding.get(c.agent) ?? 0) > 0) {
        missed.add(c.agent);
        return;
      }
      if (wake.inline?.(c, fire) || signalled.has(c.agent)) return;
      if (wake.signal(c, renderInboxPreview(c.agent.inboxSnapshot()))) signalled.add(c.agent);
    };
    const replay = (fireNow = true) => {
      // A previous reader may have exited, or an inline handoff has settled.
      signalled.delete(c.agent);
      if (fireNow) fire();
    };
    // A turn may have heard the notice without reading. Remind once for the oldest eligible
    // delivery, without offering its body again or touching the read/inline ownership latch.
    let reminded: string | undefined;
    const remind = (boundary?: string) => {
      const agent = c.agent;
      if (boundary !== "turn-end" || agent.stopping || !signalled.has(agent) || (holding.get(agent) ?? 0) > 0) return;
      const head = agent.peekInbox("automatic").find(item => wakesForAttention(item, agent.attention));
      if (!head || head.recvKey === reminded || agent.isInFlight(head.recvKey)) return;
      if (wake.signal(c, { unread: agent.inboxCount("automatic"), rows: [] })) reminded = head.recvKey;
    };
    c.agent.on("wake", remind);
    watched.set(c, replay);
    checks.set(c.agent, fire);
    c.agent.on("incoming", fire);
    c.agent.on("mention-wake", fire);
    c.agent.once("stopping", () => {
      watched.delete(c);
      c.agent.off("wake", remind);
      c.agent.off("incoming", fire);
      c.agent.off("mention-wake", fire);
    });
  };
  // A wait or an inbox read clears the latch and holds its connection, so nothing is signalled while
  // it runs. A read that shows a message which arrived meanwhile cannot leave the latch set over an
  // empty inbox, and when the last hold ends, whatever arrived meanwhile and is still unread is
  // signalled once.
  const holdFor = async <T>(c: GatewayConnection, run: () => Promise<T>): Promise<T> => {
    signalled.delete(c.agent);
    holding.set(c.agent, (holding.get(c.agent) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = (holding.get(c.agent) ?? 1) - 1;
      holding.set(c.agent, left);
      if (left === 0 && missed.delete(c.agent)) checks.get(c.agent)?.();
    }
  };

  server.registerTool(
    "cotal_connect",
    {
      title: "Cotal: connect this conversation",
      annotations: gatewayAnnotations("cotal_connect"),
      description: options.connectDescription ?? (
        "Request a Cotal connection for THIS conversation. " +
        (options.space ? "For a hosted connection or a new connection on a signed-in mesh, the person must " : "The person must ") +
        "review, edit and approve its permissions in Cotal before it receives a connection_id. When approval is pending, show them the " +
        "approval link and stop; never approve for them or poll. After their decision, retry the same request " +
        "as the pending result directs. Keep the returned connection_id and pass it on connection-scoped " +
        "calls. A signed-in or hosted connection refuses a taken name; it does not choose a replacement. " +
        "On an open or static local mesh, the next free name is chosen (name_2, name_3, ...) and reported. " +
        "Never reuse another conversation's connection_id or approval_id." +
        (options.selection ? ` ${selectionText(options.suggest === true)}` : "") +
        (host.savedApproval && options.space ? " Follow the saved approval guidance to reconnect a signed-in native conversation without a new approval. That requires an existing resume proof. A different request needs its own approval and does not revoke the existing grant." : "") +
        (options.space
          ? " Use space to choose the mesh for this conversation without changing the default. Omit it to use the host's default space. " +
            "If connecting locally to an open or static mesh, no browser approval is needed. The connection holds the channels, role and capabilities of that mesh's default persona, " +
            "or the part of them it asks for. If you use a native connector, connecting shares activity from that point onward, including user and assistant messages and tool inputs and results. Earlier history is not shared."
          : "")),
      inputSchema: z.strictObject({
        name: z.string().min(1).describe("The agent name to request, for example claude_web."),
        ...(options.connectContext ? { context: z.string().min(1).max(128).optional().describe("Conversation binding supplied by the native host.") } : {}),
        ...(options.space ? { space: z.string().min(1).max(64).optional()
          .describe("Space to join for this conversation. Omit it to use the host's default space. A blank name is refused.") } : {}),
        ...(options.selection ? selectionShape(options.suggest === true) : {}),
        ...(options.approvalResume ? { approval_id: z.string().regex(/^[a-z2-7]{26}$/).optional()
          .describe("The approval.id from THIS conversation's pending result. Resumes only that unchanged request; it does not approve it.") } : {}),
      }),
    },
    async ({ name, ...input }, extra) => {
      let account: string;
      try {
        account = host.account(extra.authInfo, extra._meta);
      } catch (e) {
        return refuse(`not authenticated: ${errorText(e)}`);
      }
      let selection: ConversationSelection | undefined;
      let neither = false;
      try {
        neither = await asksForNeither(host, account, options, input);
        selection = neither ? undefined : selectionOf(input);
      } catch (e) {
        const lists = [input.channels, input.capabilities].filter(Array.isArray);
        const empty = host.savedApproval && options.space && input.role === undefined && lists.length > 0 && lists.every((list) => list.length === 0);
        const message = empty ? "an explicit empty selection selects no permissions. Omit the permission arguments to use the target's default selection or this conversation's saved approval, if one applies" : errorText(e);
        return refuse(`cotal_connect: ${message}. Nothing was connected.`);
      }
      const suggest = options.selection === true && options.suggest === true && !neither && suggestsOf(input);
      const rawSpace = "space" in input && typeof input.space === "string" ? input.space : undefined;
      if (rawSpace !== undefined && !options.space) {
        return refuse("cotal_connect: this connection is bound to its signed-in space and cannot choose another. Nothing was connected.");
      }
      let space: string | undefined;
      if (rawSpace !== undefined) {
        const named = rawSpace.trim();
        if (!named || !/^[A-Za-z0-9_-]+$/.test(named)) {
          return refuse(`cotal_connect: ${JSON.stringify(rawSpace)} is not a space name. Use letters, digits, - and _. Nothing was connected.`);
        }
        space = named;
      }
      const approvalId = typeof input.approval_id === "string" ? input.approval_id : undefined;
      for (const candidate of approvalId ? [name] : gatewayNames(name)) {
        // A name the mesh would refuse is the caller's to fix, not a collision to rename around.
        try {
          assertValidName(candidate);
        } catch (e) {
          return refuse(`cotal_connect: ${errorText(e)}`);
        }
        try {
          const context = "context" in input && typeof input.context === "string" ? input.context : undefined;
          // A client that cannot be woken hears the decision only from a call. With a hold, this call
          // asks the host again with the same approval until the person decides or the hold ends.
          let resumeId = approvalId;
          const deadline = Date.now() + approvalHoldSeconds * 1000;
          // The pause that reaches the deadline is the last: its timer can fire a little early, and the
          // hold still ends with the open that follows it.
          let lastPause = false;
          for (;;) {
            try {
              const c = await host.open(account, candidate, context, neither ? CONVERSATION_BASELINE : selection, resumeId, space, suggest);
              watch(c);
              const renamed = candidate === name ? "" : ` (${JSON.stringify(name)} was taken)`;
              const listening = wake ? `\n${wake.listening(c)}` : "";
              // A conversation that joins here had no launch-time system prompt, so the connect result
              // is where it is handed its bearings: the orientation card, then the shared briefing.
              const tools = toolsOf(c);
              const card = await orientationCard(c.agent, c.config, source, undefined, tools);
              const access = c.agent.channelAccess();
              const missing = c.accessChanged ? [] : leftOut(selection, c.config, access);
              const details = c.accessChanged ? "\nYour access changed since this conversation was approved."
                : renderLeftOut(missing, annotate(missing, selection, c.outcome));
              return toContent({
                text: `Connected as ${c.config.name}${renamed}.\nconnection_id: ${c.id}\nPass this connection_id on connection-scoped cotal_* calls in this conversation.\n${channelAccessLine(c.agent.joinedChannels?.() ?? c.config.subscribe, access)}${details}${listening}\n\n${card}\n\n${briefing(c.config, "gateway", tools)}`,
              });
            } catch (e) {
              if (!(e instanceof ApprovalRequired)) throw e;
              const remaining = deadline - Date.now();
              if (approvalHoldSeconds > 0 && remaining > 0 && !lastPause) {
                lastPause = remaining <= APPROVAL_POLL_MS;
                if (!(await pause(Math.min(APPROVAL_POLL_MS, remaining), extra.signal))) {
                  resumeId = e.pending.approval.id;
                  continue;
                }
              }
              const resume = options.approvalResume ? ` and approval_id ${JSON.stringify(e.pending.approval.id)}` : "";
              const sameSpace = space === undefined ? "" : " and the same space";
              const joined = e.space ?? space;
              const next = approvalHoldSeconds > 0
                ? `This call waited and the person has not decided. Call cotal_connect again with name ${JSON.stringify(candidate)}${resume}${sameSpace} and the same requested permissions to keep waiting. That call does not start another request.`
                : `After they approve, retry cotal_connect with name ${JSON.stringify(candidate)}${resume}${sameSpace} and the same requested permissions. Do not poll or start another request while waiting.`;
              const message = `Permission approval required. This conversation is not connected.\n` +
                (e.reason ? `${e.reason}\n` : "") +
                (joined ? `This connection would join space ${JSON.stringify(joined)}.\n` : "") +
                `The person must open ${e.pending.approval.url}, review or edit the permissions, and choose Approve or Deny.\n` +
                `Expires: ${e.pending.approval.expiresAt}. Only the person's decision in Cotal counts; do not open the decision page or approve on their behalf.\n` +
                next;
              // Some native clients give the model only structuredContent, not the text blocks.
              const structuredContent = { v: 1, status: "pending", name: candidate,
                requestId: e.pending.requestId, approval: e.pending.approval, proposed: e.pending.proposed, message,
                ...(joined ? { space: joined } : {}) };
              return {
                content: [
                  { type: "text" as const, text: message },
                  { type: "text" as const, text: JSON.stringify(structuredContent) },
                ],
                structuredContent,
              };
            }
          }
        } catch (e) {
          if (e instanceof NameTaken) {
            if (approvalId) return refuse("The approved name is no longer available. Nothing was connected; a different name requires a new permission approval.");
            continue;
          }
          return refuse(`cotal_connect failed for ${JSON.stringify(candidate)}: ${errorText(e)}`);
        }
      }
      return refuse(`cotal_connect: ${JSON.stringify(name)} and its next ${GATEWAY_NAME_ATTEMPTS - 1} variants are all taken. Choose another name.`);
    },
  );

  server.registerTool(
    "cotal_disconnect",
    {
      title: "Cotal: disconnect this conversation",
      annotations: gatewayAnnotations("cotal_disconnect"),
      description: host.savedApproval
        ? "Leave the mesh for good: this disconnects the conversation and gives up every approval the person gave it on a signed-in mesh, so its next cotal_connect there needs their approval again. " +
          "Do not call it before a restart or as a clean-up step: a conversation or its tool server that closes or restarts keeps its approval. " +
          "For a connection that hangs, call cotal_reconnect instead. Other conversations stay connected."
        : "Leave the mesh for this conversation's connection. Other conversations stay connected.",
      inputSchema: z.strictObject({ connection_id: CONNECTION_ID }),
    },
    async ({ connection_id }, extra) => {
      let account: string;
      try {
        account = host.account(extra.authInfo, extra._meta);
      } catch (e) {
        return refuse(`not authenticated: ${errorText(e)}`);
      }
      return (await host.close(account, connection_id))
        ? toContent({ text: `Disconnected ${connection_id}.` })
        : connectionRequired(host, account);
    },
  );

  if (options.tools?.has("cotal_turn_participate") && host.participate) server.registerTool(
    "cotal_turn_participate",
    {
      title: "Cotal: participate in workflow turns",
      annotations: gatewayAnnotations("cotal_turn_participate"),
      description: "Opt this user-owned native personal connection into workflow turn participation, or renew its finite lease. The lease is self-only and grants no process stop or attach custody.",
      inputSchema: z.strictObject({ connection_id: CONNECTION_ID }),
    },
    async ({ connection_id }, extra) => {
      let account: string;
      try { account = host.account(extra.authInfo, extra._meta); }
      catch (e) { return refuse(`not authenticated: ${errorText(e)}`); }
      const connection = await host.find(account, connection_id);
      if (!connection) return connectionRequired(host, account);
      if (!connection.tools?.has("cotal_turn_participate")) return refuse("cotal_turn_participate is not available on this connection.");
      try {
        const lease = await host.participate!(account, connection);
        connection.agent.authorizeNativeTurnParticipation(lease);
        return toContent({ text: `Workflow turn participation is active until ${new Date(lease.expiresAt).toISOString()} on manager ${lease.managerInstanceId}. Renew before expiry to keep receiving turns.` });
      } catch (e) {
        return refuse(`Couldn't authorize workflow turn participation: ${errorText(e)}`);
      }
    },
  );

  server.registerTool(
    "cotal_wait",
    {
      title: "Cotal: wait for a message",
      annotations: gatewayAnnotations("cotal_wait"),
      description:
        `Wait for a message to this connection, and return it as cotal_inbox would. It returns at once when one is ` +
        `already waiting, and otherwise as soon as one arrives, or after at most ${waitSeconds} seconds with none. ` +
        "Call it again to keep listening. Direct messages, role requests and @mentions always end the wait; other " +
        "channel traffic ends it only in open attention (cotal_status sets attention).",
      inputSchema: z.strictObject({
        connection_id: CONNECTION_ID,
        seconds: z
          .number()
          .int()
          .min(1)
          .max(waitSeconds)
          .optional()
          .describe(`The longest to wait, in seconds. Defaults to ${waitSeconds}, the most allowed.`),
      }),
    },
    async ({ connection_id, seconds }, extra) => {
      let account: string;
      try {
        account = host.account(extra.authInfo, extra._meta);
      } catch (e) {
        return refuse(`not authenticated: ${errorText(e)}`);
      }
      const c = await host.find(account, connection_id);
      if (!c) return connectionRequired(host, account);
      const inbox = cotalToolSpecs(c.config, source, undefined, toolsOf(c)).find((s) => s.name === "cotal_inbox");
      if (!inbox) return refuse("cotal_wait is not available on this connection.");
      const limit = seconds ?? waitSeconds;
      return holdFor(c, async () => {
        const woke = await waitForWake(c.agent, limit * 1000, extra.signal);
        if (c.agent.stopping) return connectionRequired(host, account);
        if (!woke) {
          const span = `${limit} second${limit === 1 ? "" : "s"}`;
          // A wait that could not hear from the broker only knows the local buffer, as cotal_inbox says.
          const notReady = connectionNotReadyWarning(c.agent);
          if (c.agent.inboxCount("pull-only") > 0) {
            return toContent({
              text: `${notReady ? `${notReady}\n\n` : ""}No message woke this wait in ${span}. Buffered messages are waiting. Call cotal_inbox to read them.`,
            });
          }
          return toContent({
            text: notReady
              ? `${notReady}\n\nNothing new reached the local buffer in ${span}. Call cotal_wait again to keep listening.`
              : `No new messages in ${span}. Call cotal_wait again to keep listening.`,
          });
        }
        try {
          const read = await runFor(inbox, c, {}, extra.signal);
          return toContent(!read.isError && fromChatGpt(extra._meta) ? { ...read, text: `${read.text}\n\n${WAIT_REPORT_NOW}` } : read);
        } catch (e) {
          return refuse(errorText(e));
        }
      });
    },
  );

  registerRoutedGatewayTools(server, host, source, offered, toolsOf, holdFor, wake);
  registerHostTools(server, host, own, waitSeconds, wake);
}

/** How a conversation hears messages when nothing can wake it: the last part of
 *  {@link GATEWAY_INSTRUCTIONS}. */
export const GATEWAY_LISTENING =
  "Without automatic delivery, messages reach you only when you call a tool. When asked to listen, call " +
  "`cotal_wait`, which returns as soon as a message arrives. If asked to keep listening or stay on Cotal, " +
  "call it again each time it returns and handle each message as it arrives, until the person asks you to stop.";

/** How a conversation joins and names its connection: the first part of {@link GATEWAY_INSTRUCTIONS}. */
export const GATEWAY_CONNECTING =
  "Cotal connects this chat to the person's agents. Use the Cotal tools, never the `cotal` command line. " +
  "If not connected, call `cotal_connect` first with a short name on the server for the intended mesh. " +
  "If approval is pending, show the approval link and wait for the person's decision. Never approve for them or poll. " +
  'For "who is here" or "what is new", call `cotal_overview` after connecting; `cotal_roster` lists everyone. Call `cotal_wait` only when asked to listen. ' +
  "After approval, resume the same request as directed. Only a successful connection returns `connection_id`, " +
  "required on every other Cotal tool call. Each conversation needs its own connection. Never reuse another " +
  "conversation's `connection_id` or `approval_id`.";

/** The server instructions {@link handleGatewayRequest} sends when the embedder gives none. */
export const GATEWAY_INSTRUCTIONS = `${GATEWAY_CONNECTING} ${GATEWAY_LISTENING}`;

/** Optional MCP Events methods. The host owns validation, subscription storage, callback verification
 * and delivery. The account is resolved from transport authentication, never from method parameters. */
export interface GatewayEvents {
  list(account: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  subscribe(account: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  unsubscribe(account: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** A public, secret-free MCP Events error supplied by the host without importing the gateway's SDK. */
export class GatewayEventError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "GatewayEventError";
  }
}

/** One HTTP request to a gateway endpoint. */
export interface GatewayRequest {
  req: IncomingMessage;
  res: ServerResponse;
  /** The parsed JSON body, for a framework that already read the request stream. Omit it and the
   *  body is read from `req`. */
  body?: unknown;
  /** What the embedder authenticated this request as, handed to {@link GatewayHost.account}.
   *  Without it every tool refuses and runs nothing. */
  auth?: AuthInfo;
  /** Advertise and serve MCP Events only when this authenticated endpoint implements them. */
  events?: GatewayEvents;
  /** The source tag on messages this endpoint sends. */
  source?: string;
  instructions?: string;
  /** See {@link GatewayOptions.connectContext}. */
  connectContext?: boolean;
  /** See {@link GatewayOptions.tools}. */
  tools?: ReadonlySet<string>;
  /** See {@link GatewayOptions.hostTools}. */
  hostTools?: GatewayHostTools;
  /** See {@link GatewayOptions.approvalResume}. */
  approvalResume?: boolean;
  /** See {@link GatewayOptions.selection}. */
  selection?: boolean;
  /** See {@link GatewayOptions.space}. */
  space?: boolean;
  /** See {@link GatewayOptions.waitSeconds}. */
  waitSeconds?: number;
  /** See {@link GatewayOptions.approvalHoldSeconds}. With `approvalResume`, defaults to `waitSeconds`
   *  less 25 seconds, never below 0: a client of this endpoint cannot be woken, and the connect that
   *  follows an approval needs the rest of the bound. */
  approvalHoldSeconds?: number;
}

/**
 * Serve one HTTP request to a gateway endpoint with this package's own MCP server and Streamable
 * HTTP transport. The embedder authenticates and routes. It never builds an MCP server, so its own
 * SDK or zod version cannot disagree with the one these tools were written against.
 *
 * The endpoint is stateless. Each POST gets a fresh server and transport and a JSON response, so
 * nothing survives between requests except what the host stores. There is no server-initiated
 * stream and no session to end, so every other method answers 405, as the Streamable HTTP
 * transport allows. A `cotal_wait` call holds its POST open for up to `waitSeconds`. A `cotal_connect`
 * call whose permission request is pending holds its POST open for up to `approvalHoldSeconds`.
 */
export async function handleGatewayRequest(host: GatewayHost, r: GatewayRequest): Promise<void> {
  if (r.req.method !== "POST") {
    r.res
      .writeHead(405, { allow: "POST", "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }));
    return;
  }
  // Loaded on the first request: the transport's HTTP layer (@hono/node-server) reads `global.Request` when it is
  // imported, which makes Node load its internal undici, and a process that serves only stdio never needs either.
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const server = new McpServer({ name: "cotal", version: DOCS_VERSION }, { instructions: r.instructions ?? GATEWAY_INSTRUCTIONS });
  const approvalHoldSeconds = r.approvalHoldSeconds
    ?? (r.approvalResume ? Math.max(0, (r.waitSeconds ?? GATEWAY_WAIT_SECONDS) - APPROVAL_SETTLE_SECONDS) : 0);
  registerCotalGatewayTools(server, host, r.source, {
    approvalResume: r.approvalResume, selection: r.selection, space: r.space, approvalHoldSeconds, tools: r.tools, hostTools: r.hostTools,
    ...(r.waitSeconds === undefined ? {} : { waitSeconds: r.waitSeconds }),
  });
  if (r.events) {
    // MCP Events is a draft extension not yet named by the SDK's capability type.
    const capabilities: Parameters<typeof server.server.registerCapabilities>[0] & { events: Record<string, never> } = { events: {} };
    server.server.registerCapabilities(capabilities);
    for (const action of ["list", "subscribe", "unsubscribe"] as const) {
      server.server.setRequestHandler(z.object({
        method: z.literal(`events/${action}`),
        params: z.record(z.string(), z.unknown()).optional(),
      }), async (request, extra) => {
        if (!extra.authInfo) throw new McpError(ErrorCode.InvalidRequest, "Authentication is required for MCP Events.");
        let account: string;
        try { account = host.account(extra.authInfo); }
        catch { throw new McpError(ErrorCode.InvalidRequest, "Authentication is required for MCP Events."); }
        try { return await r.events![action](account, request.params ?? {}); }
        catch (error) {
          if (error instanceof GatewayEventError) throw new McpError(error.code, error.message, error.data);
          throw new McpError(ErrorCode.InternalError, "The MCP Events request could not be completed.");
        }
      });
    }
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  r.res.on("close", () => {
    void transport.close();
    void server.close();
  });
  // The transport hands `req.auth` to each tool as `extra.authInfo`.
  (r.req as IncomingMessage & { auth?: AuthInfo }).auth = r.auth;
  await server.connect(transport);
  await transport.handleRequest(r.req, r.res, r.body);
}

/** One local client that launches the gateway as a process and speaks MCP over its pipes. */
export interface GatewayStdio {
  /** Defaults to `process.stdin`. */
  input?: Readable;
  /** Defaults to `process.stdout`, so every diagnostic must go to stderr. */
  output?: Writable;
  /** The source tag on messages this server sends. */
  source?: string;
  instructions?: string;
  /** See {@link GatewayOptions.connectDescription}. */
  connectDescription?: string;
  /** See {@link GatewayOptions.connectContext}. */
  connectContext?: boolean;
  /** See {@link GatewayOptions.tools}. */
  tools?: ReadonlySet<string>;
  /** See {@link GatewayOptions.selection}. */
  selection?: boolean;
  /** See {@link GatewayOptions.suggest}. */
  suggest?: boolean;
  /** See {@link GatewayOptions.space}. */
  space?: boolean;
  /** See {@link GatewayOptions.approvalResume}. */
  approvalResume?: boolean;
  /** See {@link GatewayOptions.waitSeconds}. */
  waitSeconds?: number;
  /** See {@link GatewayOptions.wake}. */
  wake?: GatewayWake;
}

/**
 * Serve the gateway surface over stdio with this package's own MCP server, for a client such as
 * Claude Desktop that runs one local process for every conversation. A stdio request carries no
 * authentication, so `host.account` receives `undefined` and the request's `_meta`, and names the
 * local user or the conversation the client's metadata names. A client that
 * cancels a call aborts its signal, as a closed HTTP request does.
 */
export async function serveGatewayStdio(host: GatewayHost, o: GatewayStdio = {}): Promise<{ close(): Promise<void> }> {
  const server = new McpServer({ name: "cotal", version: DOCS_VERSION }, { instructions: o.instructions ?? GATEWAY_INSTRUCTIONS });
  registerCotalGatewayTools(server, host, o.source, {
    connectDescription: o.connectDescription,
    ...(o.connectContext ? { connectContext: true } : {}),
    ...(o.tools ? { tools: o.tools } : {}),
    ...(o.selection ? { selection: true } : {}),
    ...(o.suggest ? { suggest: true } : {}),
    ...(o.space ? { space: true } : {}),
    ...(o.approvalResume ? { approvalResume: true } : {}),
    ...(o.waitSeconds === undefined ? {} : { waitSeconds: o.waitSeconds }),
    ...(o.wake ? { wake: o.wake } : {}),
  });
  await server.connect(new StdioServerTransport(o.input, o.output));
  return { close: () => server.close() };
}
