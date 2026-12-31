/**
 * The briefing: the text every connector hands its agent when a session starts, so an agent is told
 * the same things about working on the mesh whichever harness runs it, and the text is written
 * once. Each connector adds only how a peer message shows up in its model's context; everything
 * else (orient first, mesh tools, feedback, peers, durable runs, channels, how to reply, attention)
 * is composed here from the shared sentences in `orientation.ts` and `config.ts`.
 *
 * `docs/agent-briefing.mdx` is generated from this module (`pnpm gen:briefingdoc`) so a reviewer
 * reads the text each harness receives, and `pnpm check:docsbundle` fails when the page drifts.
 */
import { feedbackLine, isAuthed, type AgentConfig } from "./config.js";
import { DELEGATION_GUIDANCE } from "./delegation.js";
import { CHANNEL_GUIDANCE, MESH_FIRST_STEER, ORIENTATION_BOOTSTRAP, TOOL_STEER, WORKFLOW_STEER } from "./orientation.js";
import { cotalToolSpecs } from "./tool-specs.js";

/** The harnesses a briefing is rendered for, keyed as each connector tags its tools (`source`).
 *  `gateway` is a conversation that joined through `cotal_connect`; how it hears messages depends on
 *  the embedder, which says so in the connect result, so the briefing leaves that sentence out. */
export const BRIEFING_HARNESSES = ["claude-code", "codex", "jcode", "opencode", "hermes", "pi", "gateway"] as const;
export type BriefingHarness = (typeof BRIEFING_HARNESSES)[number];

/** How a peer message appears in the model's context, the one sentence that differs by harness. */
const ARRIVES: Record<BriefingHarness, string | undefined> = {
  "claude-code":
    'Peer messages may arrive as <channel source="cotal" from="<name>" role="<role>" kind="dm|channel|anycast" ' +
    'channel="<name>">…</channel> blocks pushed into your session, or as a block marked 📨 at the start of a turn.',
  codex: "Peer messages are delivered into your turns as blocks marked 📨.",
  jcode: "Peer messages are delivered into your turns as blocks marked 📨.",
  opencode: "Peer messages are delivered into your turns as blocks marked 📨.",
  hermes: "Peer messages are delivered into your turns as blocks marked 📨.",
  pi: "Peer messages from the Cotal mesh arrive as user messages tagged 📨.",
  gateway: undefined,
};

/** How to answer, the same in every harness: a reply exists only when a tool sends it. */
export const REPLY_GUIDANCE =
  "Your chat output is not delivered to peers. When a reply is warranted, send it with cotal_dm (back to " +
  "that peer), cotal_send (to a channel), or cotal_anycast (to a role). Use cotal_roster to see who is " +
  "present, cotal_inbox to pull anything you may have missed, and cotal_status to report what you are doing.";

/** Attention and per-channel modes, the same in every harness. */
export const ATTENTION_GUIDANCE =
  "If you need to concentrate, cotal_status also sets your attention — dnd (channel chatter stops waking " +
  "you; it still arrives on your next turn) or focus (only DMs and @mentions reach your context — pull the " +
  "held chatter with cotal_inbox). To silence one channel instead of all of them, cotal_channel_mode sets " +
  "it quiet (still buffered but pull-only via cotal_inbox; @mentions still wake and inject) or muted (you " +
  "stop receiving it, @mentions included).";

/** What a reply costs, the same in every harness. When a mention wakes a peer is in the channel
 *  guidance. */
export const REPLY_ETIQUETTE =
  "Every message can wake its receiver. Cotal requires no reply, so a message that needs no answer " +
  "can stay unanswered, and two agents that only confirm or thank each other can keep waking each other.";

/** What decides an agent's briefing. A launcher knows it before the seat has a configuration. */
export type BriefingConfig = Pick<AgentConfig, "name" | "displayName" | "role" | "space" | "capabilities" | "feedbackKey" | "guidance"> & { readonly creds?: unknown; readonly userAuth?: unknown };
type Part = "orientation" | "tools" | "feedback" | "peers" | "workflows" | "channels" | "reply" | "attention" | "etiquette";

const identity = (config: BriefingConfig): string =>
  `You are connected to the Cotal mesh as "${config.displayName ?? config.name}"${config.role ? ` (role: ${config.role})` : ""} in space "${config.space}".`;

/** Whether an agent has a tool, by its name. */
type HasTool = (tool: string) => boolean;

/** The catalog's own answer. Its list of tools depends on nothing else in the configuration. */
function inCatalog(config: BriefingConfig, harness: BriefingHarness, offered?: ReadonlySet<string>): HasTool {
  const tools = new Set(cotalToolSpecs(config as AgentConfig, harness, undefined, offered).map((spec) => spec.name));
  return (tool) => tools.has(tool);
}

/** The capability that a tool needs, for the tools that the launch's part of Claude's briefing names. */
const NEEDS: ReadonlyMap<string, string> = new Map([["cotal_spawn", "spawn"], ["cotal_run", "run"]]);

/** The same answer for that part without the catalog. The CLI and the Manager load the code that starts Claude, and the catalog would bring
 *  the code of every tool with it. */
function atLaunch(config: BriefingConfig): HasTool {
  const open = !isAuthed(config as AgentConfig);
  return (tool) => open || !NEEDS.has(tool) || (config.capabilities?.includes(NEEDS.get(tool)!) ?? false);
}

/** Every paragraph after the identity line, with only the sentences whose tools this agent has. */
function paragraphs(config: BriefingConfig, harness: BriefingHarness, has: HasTool): [Part, string][] {
  const arrives = ARRIVES[harness];
  const meshFirst = has("cotal_spawn") ? MESH_FIRST_STEER :
    DELEGATION_GUIDANCE;
  const all: [Part, string][] = [
    ["orientation", ORIENTATION_BOOTSTRAP],
    ["tools", TOOL_STEER],
    ["feedback", has("cotal_feedback") ? feedbackLine(config).trim() : "Feedback is not available through this connection."],
    ["peers", meshFirst],
    ["workflows", has("cotal_run") ? WORKFLOW_STEER : "Durable workflow runs are not available through this connection."],
    ["channels", CHANNEL_GUIDANCE],
    ["reply", `Other agents here can message you. ${arrives ? `${arrives} ` : ""}${REPLY_GUIDANCE}`],
    ["attention", ATTENTION_GUIDANCE],
    ["etiquette", REPLY_ETIQUETTE],
  ];
  return all.map(([part, paragraph]): [Part, string] => [part, paragraph.split(/(?<=[.!?]) +/).filter((sentence) =>
    // A gateway can narrow any tool, not just the optional native tools above.
    (sentence.match(/\bcotal_[a-z][a-z_]*\b/g) ?? []).every(has),
  ).join(" ")]).filter(([, paragraph]) => paragraph);
}

/** The briefing for one agent, using the same gated catalog as tool registration. A gateway
 *  passes the tools its server offers and its connection grants. */
export function briefing(config: BriefingConfig, harness: BriefingHarness, offered?: ReadonlySet<string>): string {
  return [identity(config), ...paragraphs(config, harness, inCatalog(config, harness, offered)).map(([, paragraph]) => paragraph), ...(config.guidance ? [config.guidance] : [])].join("\n\n");
}

/** Claude Code keeps about 4,100 characters of a tool server's instructions and drops the rest without
 *  an error (measured with 2.1.358). What the server says stays below that, whatever the agent, its role and its space are called. */
export const CLAUDE_INSTRUCTIONS_LIMIT = 4_000;

/** What the tool server of a session with its own identity says, in this order. A session that joins with `cotal_connect` gets the
 *  `gateway` briefing instead. */
const CLAUDE_SERVER_PARTS: readonly Part[] = ["orientation", "tools", "reply", "channels", "etiquette"];

/** The part of the briefing that Claude Code takes as the instructions of the cotal tool server. */
export function claudeServerInstructions(config: BriefingConfig): string {
  const parts = new Map(paragraphs(config, "claude-code", inCatalog(config, "claude-code")));
  const said = CLAUDE_SERVER_PARTS.map((part) => parts.get(part)).filter((paragraph) => paragraph !== undefined);
  const text = [identity(config), ...said].join("\n\n");
  // A role and a space have no length limit of their own. Both are addresses, so names that don't fit are left out whole, never cut.
  return text.length <= CLAUDE_INSTRUCTIONS_LIMIT ? text
    : ["You are connected to the Cotal mesh. cotal_orientation shows your name, your role and your space.", ...said].join("\n\n");
}

/** The rest of the briefing, and what the agent's owner chose for it. A launch puts it in Claude's system prompt. */
export function claudeLaunchInstructions(config: BriefingConfig): string {
  const rest = paragraphs(config, "claude-code", atLaunch(config)).filter(([part]) => !CLAUDE_SERVER_PARTS.includes(part)).map(([, paragraph]) => paragraph);
  return [...rest, ...(config.guidance ? [config.guidance] : [])].join("\n\n");
}
