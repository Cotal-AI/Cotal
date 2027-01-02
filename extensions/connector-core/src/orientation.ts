/**
 * The `cotal_orientation` card — a structured, versioned self/context snapshot an agent reads to
 * orient: who it is, what it may read/post, what it can do, and what's around it.
 *
 * Built from the {@link AgentConfig}, the live channel rights and the gated tool list that also gate the
 * tools. Connector-local introspection — an agent reading its own minted grants — NOT a wire/SPEC
 * capability handshake.
 *
 * The typed {@link Orientation} object is the source of truth; {@link renderOrientation} is one view of
 * it (the text the model reads). A future MCP resource can JSON-stringify the object directly.
 */
import { isConcreteChannel, parsePrincipalKey, peerLabel, type AttentionMode, type PresenceStatus } from "@cotal-ai/core";
import type { MeshAgent, RosterRead } from "./agent.js";
import { presenceReadCondition } from "./agent-messaging.js";
import { isAuthed, type AgentConfig } from "./config.js";
import { DELEGATION_GUIDANCE } from "./delegation.js";
import { connectorVersion } from "./connector-version.js";
import { channelAccessList, channelAccessNotice, partialChannelAccessNotice } from "./channel-access.js";

/** One-line connector bootstrap that points a joining agent at `cotal_orientation`. Folded into each
 *  connector's system prompt / MCP instructions so every agent — Claude Code, OpenCode, Hermes — is
 *  told to orient first, from a single source of truth. */
export const ORIENTATION_BOOTSTRAP =
  "Start with cotal_orientation — it shows your identity, the recorded model pin if one was set, the channels you can read and post to, " +
  "your capabilities, the tools available to you, and who's present.";

/** Tool guidance, folded in beside {@link ORIENTATION_BOOTSTRAP} for every connector. Tells agents
 *  to use their cotal_* tools within their own grants rather than reaching for the cotal command line,
 *  which runs with the operator's credentials. */
export const TOOL_STEER =
  "Use your cotal_* tools for work on the mesh. They act as you, within your own grants. " +
  "Don't run the `cotal` command line unless the user says you may. It runs with the user's " +
  "credentials, so it can see and do things you can't, and what it posts goes out under the " +
  "user's name. If no tool gives you what you need, tell the user what's missing.";

/** What a peer is and how it differs from a harness's own subagent, folded in alongside
 *  {@link ORIENTATION_BOOTSTRAP} for every connector. Facts only: which one to use depends on the way
 *  of working, so that belongs to an Operating Model or a persona. */
export const MESH_FIRST_STEER =
  `${DELEGATION_GUIDANCE} ` +
  "A helper started by cotal_spawn with once: true is stopped when its one task ends.";

/** What a durable run does and where it is documented, folded in beside {@link MESH_FIRST_STEER} for
 *  every connector. */
export const WORKFLOW_STEER =
  "A durable workflow run survives restarts (multi-step plans, human checkpoints, timed waits, " +
  "fan-out over agents): a cotal-lang program driven with `cotal_run`, resumable on any host from " +
  "its step journal. The `workflows` page in cotal_docs explains how to write one.";

/** How channels, mentions, DMs and role requests behave, folded in beside
 *  {@link ORIENTATION_BOOTSTRAP} for every connector. Who reports what, and where, differs between
 *  ways of working, so the task, the persona or an Operating Model comes first. The default for a seat
 *  that has no such rule is the shared channel: without it, agents in the rehearsal sent results as
 *  private messages and others on the channel missed them. A fresh seat may start on
 *  no channel, so it is told how to find and join one, and how a helper it spawns gets one. It grants
 *  nothing and changes no subscription. */
export const CHANNEL_GUIDANCE =
  "If your task, your persona, your Operating Model or the person you work for says who reports what, " +
  "and where, follow that. Otherwise: subscribe to the channel where what you need is published, " +
  "and publish what others may need on the channel where they will look for it. The channel you work " +
  "on is where your work happens: post plans, status, results and decisions there with cotal_send. " +
  "When you are asked to tell a peer about shared work, such as a status or a result, post it on the " +
  "channel you share and mention that peer there. Use cotal_dm only for something one peer alone " +
  "needs, such as a question only it can answer or a private detail, because other agents can't read a DM. " +
  "On a durable channel, the usual kind, every agent on it gets the post unless it muted the channel, " +
  "and one that is offline gets it when it comes back; on a live channel, one that is disconnected or " +
  "busy then misses it, unless the post mentions it by a name only it has and it may read the channel. " +
  "On a channel that replays history, agents who join later are shown it. Channel history defaults " +
  "to no age limit and 1000 posts per sender per channel; an operator can change those limits with " +
  "cotal history limit, so older posts may no longer be available. A post " +
  "wakes an idle agent unless it set dnd or focus or made the channel quiet. A mention wakes the " +
  "agent even in dnd, so a mention in an acknowledgement or sign-off can start a wake-up loop. " +
  "A cotal_anycast request waits " +
  "until an agent that holds the role takes it. cotal_leave leaves a channel or family you joined; a post " +
  "there can still reach you when it mentions you or when another family you follow covers the channel. " +
  "A channel's purpose is its registry note (cotal_channel_info); cotal_channels lists them and " +
  "cotal_join adds one within your read allowance. To follow every channel under a prefix, join a " +
  "family such as team.>: posts on its durable channels are kept for you while you are away, from the " +
  "join on. A helper you spawn starts only on the channels its persona lists, which may be none; " +
  "join adds one. #announce is meant for notices to the whole space.";

/** A tool the agent can actually call (already gated), as it appears in the card. */
export interface OrientationTool {
  name: string;
  title: string;
}

export interface Orientation {
  /** Schema version — bump on a breaking shape change so future renderers/resources can adapt. */
  v: 1;
  /** Snapshot stamp. The live fields below (peers / status / attention / unread, and the access of a
   *  static credential) are as of this time; identity, capabilities and tools are static for the session. */
  generatedAt: number;
  identity: {
    /** Whether this endpoint has completed its mesh bind. Configured labels are not a bound identity. */
    state: "bound" | "unbound";
    /** Human-facing label. It is deliberately separate from the wire principal. */
    display: { name: string; role: string };
    /** Broker-routed owner+actor identity, or explicit unknowns when no principal can be established. */
    principal: { owner: string; actor: string };
    /** This incarnation's lifecycle identity. Open/legacy callers that do not expose it report unknown. */
    lifecycleUid: string;
    /** Replacement evidence available to this connector. A predecessor UID is never inferred. */
    replacement: {
      state: "replacement" | "unknown";
      predecessorLifecycleUid: string;
    };
    /** Existing compatibility fields retained for renderers and callers. */
    name: string;
    role?: string;
    space: string;
    id: string;
    cotalVersion: string;
    model?: string;
  };
  access: {
    /** auth mode → these grants are broker-enforced; open mode → advisory (host-trusted) only. */
    authMode: boolean;
    state?: "open" | "current" | "last-known" | "unknown";
    notice?: string;
    /** Active read set — channels you currently receive. */
    read: string[];
    /** Read ACL — channels you MAY join (equals `read` when no creds). */
    readAcl: string[];
    /** Post ACL — channels you may broadcast to. Empty with a known `state` and no `partialPost` ⇒ read-only (default-deny). */
    post: string[];
    /** Families you may read or post in only partly, because some of their channels are excluded. */
    partialRead?: string[];
    partialPost?: string[];
    /** Concrete channels in the read ACL you are NOT on yet, each with its registry note when the
     *  registry has one: where to look before the first send, without a second call. */
    joinable: { channel: string; note?: string }[];
  };
  /** Control-plane capabilities (e.g. `spawn`). Empty ⇒ none beyond the defaults granted to all. */
  capabilities: string[];
  capabilitiesUnavailable?: true;
  /** Endpoint commands this session was handed at launch, `<endpoint> <command>` (plus the instance
   *  for a pinned entry). Launch metadata: `cotal_endpoints` lists what the credential's grants cover. */
  endpoints: string[];
  /** The tools available to you, grouped so the surface reads small: `core` is the everyday loop. */
  tools: { core: OrientationTool[]; more: OrientationTool[] };
  peers: { present: number; summary: string };
  /** Whether the roster can be trusted, from {@link presenceLiveness}. */
  presence: { live: boolean; detail?: string };
  status: PresenceStatus;
  attention: AttentionMode;
  /** Every message waiting in the inbox, and how many of them are old channel posts. */
  unread: { total: number; history: number };
  /** A factual map from intent → tool. Not a prescribed sequence. */
  actions: { read: string; replyChannel: string; replyPrivate: string; askRole: string };
}

/** The tool for each intent, as the card shows it. The three that are not `read` are the ways a
 *  reply reaches a peer. */
export const MESH_ACTIONS = {
  read: "cotal_inbox",
  replyChannel: "cotal_send",
  replyPrivate: "cotal_dm",
  askRole: "cotal_anycast",
} as const;

/** The everyday loop (the `core` group); every other tool falls into `more`. Keep in sync with the
 *  reply/loop tools an agent reaches for each turn. An unknown/new tool defaults to `more`. */
const CORE_TOOLS = new Set([
  "cotal_inbox",
  "cotal_send",
  "cotal_dm",
  "cotal_anycast",
  "cotal_roster",
  "cotal_status",
]);

const honestStatus = (status: PresenceStatus): string =>
  status === "working" ? "working · progress unknown" : status;

/** Whether this observer's roster can be trusted, and why not. `cotal_roster` and this card both
 *  print `detail`, so the two surfaces cannot explain one condition differently. A stuck writer
 *  takes precedence over the read (#1356); otherwise a failed read (#1229) keeps the roster
 *  last-known. */
export function presenceLiveness(agent: MeshAgent, read: RosterRead): Orientation["presence"] {
  const writeFailure = agent.transportConnected ? agent.presenceWriteFailure : undefined;
  if (writeFailure?.stuck)
    return {
      live: false,
      detail: `bucket ${JSON.stringify(writeFailure.bucket)} has refused ${writeFailure.consecutiveFailures} consecutive writes for ${writeFailure.forMs}ms, so the roster is last-known until a write succeeds or the broker store is repaired`,
    };
  if (read.failure)
    return {
      live: false,
      detail: `${presenceReadCondition(read.failure)}, so the roster is last-known and a missing name is not an absence verdict`,
    };
  return { live: true };
}

/** Assemble the card. `visibleTools` is the already-gated tool list the connector exposes (pass the
 *  result of `cotalToolSpecs(config)` mapped to name/title) — the orientation tool itself is dropped.
 *  Pure: `generatedAt` and the roster `read` ({@link MeshAgent.readRoster}) are supplied by the
 *  caller so it's testable and deterministic. */
export function buildOrientation(
  agent: MeshAgent,
  config: AgentConfig,
  visibleTools: OrientationTool[],
  generatedAt: number,
  read: RosterRead,
  capabilitiesUnavailable = false,
): Orientation {
  const core: OrientationTool[] = [];
  const more: OrientationTool[] = [];
  for (const t of visibleTools) {
    if (t.name === "cotal_orientation") continue; // don't list the orientation tool in its own card
    (CORE_TOOLS.has(t.name) ? core : more).push(t);
  }

  const peers = read.roster.filter((p) => p.card.id !== agent.id);
  const shown = peers.slice(0, 8).map((p) => {
    const name = p.card.name.trim() ? p.card.name : p.card.id;
    return `${peerLabel({ name, ...(p.card.role ? { role: p.card.role } : {}) })} (${honestStatus(p.status)})`;
  });
  const summary = peers.length
    ? shown.join(", ") + (peers.length > shown.length ? `, +${peers.length - shown.length} more` : "")
    : "no other peers present";
  const principal = parsePrincipalKey(agent.id);
  const access = agent.channelAccess();
  const joined = agent.joinedChannels?.() ?? config.subscribe;
  const active = access.state === "current" ? joined.filter((channel) => access.knownRead(channel)) : joined;
  const accessNotice = (channelAccessNotice(access) + partialChannelAccessNotice(access)).trim();

  return {
    v: 1,
    generatedAt,
    identity: {
      state: agent.connected ? "bound" : "unbound",
      display: { name: agent.displayName, role: config.role ?? "unknown" },
      principal: principal ?? { owner: "unknown", actor: "unknown" },
      lifecycleUid: config.lifecycleUid ?? "unknown",
      replacement: {
        state: "unknown",
        predecessorLifecycleUid: "unknown",
      },
      name: agent.displayName,
      role: config.role,
      space: config.space,
      id: agent.id,
      cotalVersion: connectorVersion(),
      ...(config.model ? { model: config.model } : {}),
    },
    access: {
      // AUTHENTICATED, not "has static creds": a user-auth mesh has no static creds and its grants
      // are broker-enforced, so `!!config.creds` told every agent on one that its grants were
      // advisory and host-trusted. Nothing on the wire corrects a card that misstates the posture.
      authMode: isAuthed(config),
      state: access.state,
      ...(accessNotice ? { notice: accessNotice } : {}),
      read: active,
      readAcl: [...access.read],
      post: [...access.post],
      ...(access.partialRead?.length ? { partialRead: [...access.partialRead] } : {}),
      ...(access.partialPost?.length ? { partialPost: [...access.partialPost] } : {}),
      joinable: access.read
        .filter((c) => isConcreteChannel(c) && !active.includes(c))
        .map((channel) => {
          const note = agent.channelInfo(channel).description?.trim();
          return note ? { channel, note } : { channel };
        }),
    },
    capabilities: config.capabilities ?? [],
    ...(capabilitiesUnavailable ? { capabilitiesUnavailable: true } : {}),
    endpoints: (config.endpoints ?? []).flatMap((e) => e.commands.map((c) => `${e.endpoint} ${c}${e.instanceId !== undefined ? ` (instance ${e.instanceId})` : ""}`)),
    tools: { core, more },
    peers: { present: peers.length, summary },
    presence: presenceLiveness(agent, read),
    status: agent.status,
    attention: agent.attention,
    unread: { total: agent.inboxCount(), history: agent.inboxPending().filter((i) => i.backlog).length },
    actions: { ...MESH_ACTIONS },
  };
}

/** The unread count, with old channel posts counted apart so that they don't look like new mail. */
function unreadLine({ total, history }: Orientation["unread"], inbox: boolean): string {
  if (!history) return String(total);
  return `${total - history} new, ${history} history${inbox ? ' (cotal_inbox with discard: "history" clears those from your inbox without showing them)' : ""}`;
}

/** Render the card as compact, glanceable text — the view the model reads. `launched` says that a launch
 *  set this session's capabilities, so the card also names those that would bring it another tool. An
 *  approval sets them for a conversation that joined by itself. */
export function renderOrientation(o: Orientation, launched = false): string {
  const fmt = (cs: string[]) => (cs.length ? cs.map((c) => `#${c}`).join(", ") : "—");
  const tools = new Set([...o.tools.core, ...o.tools.more].map((t) => t.name));
  const who = peerLabel(o.identity);
  const notGranted = launched && o.access.authMode && !o.capabilitiesUnavailable ? ["spawn", "run"].filter((c) => !tools.has(`cotal_${c}`)) : [];
  const aclDiffers =
    !!o.access.partialRead?.length ||
    o.access.readAcl.length !== o.access.read.length ||
    o.access.readAcl.some((c) => !o.access.read.includes(c));

  const lines: string[] = [
    `You are ${who} in space "${o.identity.space}" (id ${o.identity.id.slice(0, 8)}…).`,
    `Identity state: ${o.identity.state}`,
    `  • display: ${o.identity.display.name}/${o.identity.display.role}`,
    `  • principal: ${o.identity.principal.owner}.${o.identity.principal.actor}`,
    `  • lifecycle UID: ${o.identity.lifecycleUid}`,
    `  • replacement: ${o.identity.replacement.state} · predecessor lifecycle UID: ${o.identity.replacement.predecessorLifecycleUid}`,
    tools.has("cotal_docs")
      ? `Cotal v${o.identity.cotalVersion} — call cotal_docs for the version-exact spec, schema, and guides. ` +
        "Consult it before answering about Cotal or writing code against it; don't rely on training memory."
      : `Cotal v${o.identity.cotalVersion}.`,
    o.identity.model
      ? `Model pin: ${o.identity.model} (from COTAL_MODEL; the harness default is not knowable from here when this line is absent).`
      : "Model pin: none recorded (COTAL_MODEL was unset; the harness default is not knowable from here).",
    "",
    `Access — ${o.access.authMode ? "auth mode (grants are broker-enforced)" : "open mode (grants advisory, host-trusted)"}:`,
    `  • read: ${fmt(o.access.read)}`,
  ];
  if (o.access.notice) lines.push(`  • ${o.access.notice}`);
  if (aclDiffers) lines.push(`  • may join (read ACL): ${channelAccessList(o.access.state, o.access.readAcl, o.access.partialRead, "—")}`);
  if (o.access.joinable.length)
    lines.push(`  • not on yet: ${o.access.joinable.map((j) => `#${j.channel}${j.note ? ` (${j.note})` : ""}`).join(", ")}${tools.has("cotal_join") ? " · join one with cotal_join" : ""}`);
  const endpointHelp = tools.has("cotal_endpoints") ? "cotal_endpoints lists what your credential's grants cover" : "";
  const pinHelp = o.endpoints.some((e) => e.includes("(instance ")) && tools.has("cotal_describe") && tools.has("cotal_invoke")
    ? "pass a command's instance to cotal_describe and cotal_invoke as instance" : "";
  const endpointAdvice = [endpointHelp, pinHelp].filter(Boolean).join("; ");
  lines.push(
    `  • post: ${channelAccessList(o.access.state, o.access.post, o.access.partialPost, "— (read-only; no post channels)")}`,
    `  • capabilities: ${o.capabilitiesUnavailable ? "current grant unavailable" : o.capabilities.length ? o.capabilities.join(", ") : "none beyond defaults"}`,
    ...(notGranted.length ? [`  • not granted: ${notGranted.map((c) => `${c} (cotal_${c})`).join(", ")} · whoever runs this agent can add ${notGranted.length > 1 ? "them" : "it"} to its persona's capabilities and start it again`] : []),
    ...(o.endpoints.length ? [`  • endpoint commands handed at launch: ${o.endpoints.join(", ")}${endpointAdvice ? ` (${endpointAdvice})` : ""}`] : []),
    "",
    `Tools — core loop: ${o.tools.core.map((t) => t.name).join(", ") || "—"}`,
    `Tools — more: ${o.tools.more.map((t) => t.name).join(", ") || "—"}`,
    "",
    `Right now (snapshot @ ${new Date(o.generatedAt).toISOString()}):`,
    `  • status: ${honestStatus(o.status)} · attention: ${o.attention}`,
    `  • peers present: ${o.peers.present} — ${o.peers.summary}`,
    `  • presence view: ${o.presence.live ? "live" : `NOT LIVE — ${o.presence.detail}`}`,
    `  • unread: ${unreadLine(o.unread, tools.has("cotal_inbox"))}`,
  );
  const actions = ([
    ["read", o.actions.read], ["reply on a channel", o.actions.replyChannel],
    ["private", o.actions.replyPrivate], ["ask a role", o.actions.askRole],
  ] as const).filter(([, tool]) => tools.has(tool)).map(([action, tool]) => `${action}: ${tool}`);
  if (actions.length) lines.push("", `Act → ${actions.join(" · ")}`);
  return lines.join("\n");
}
