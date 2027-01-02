// Generate docs/mcp-tools.mdx from the live cotal_* tool specs (run: pnpm gen:tooldocs,
// which invokes this through tsx so the TS import below resolves).
//
// The names, titles, descriptions, and argument schemas come straight from
// `extensions/connector-core/src/tool-specs.ts` — the single source every connector
// renders — so the catalog cannot drift from the shipped surface. Side-effect labels and
// failure notes are not modelled on the specs, so they live in the ANNOTATIONS table
// below; the script FAILS LOUD when a tool is missing an annotation (or an annotation is
// orphaned), so adding or removing a tool forces the catalog to keep up.
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cotalToolSpecs } from "../extensions/connector-core/src/tool-specs.ts";
import { markdownToMdx } from "@cotal-ai/docs-content/generate";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "docs", "mcp-tools.mdx");

// A representative config: open-mode-ish (no creds ⇒ the capability-gated tools are
// included and marked below), holding `artifacts` and `tags` for tools with no open-mode exception,
// subscribed to `general` so channel-defaulted arguments render a concrete example. Channels are NOT a default: an agent whose persona lists none joins none, and
// its `cotal_send` renders "no default" instead. The preamble below says so.
const config = {
  space: "main",
  name: "you",
  servers: "nats://127.0.0.1:4222",
  subscribe: ["general"],
  allowSubscribe: ["general"],
  allowPublish: ["general"],
  kind: "agent",
  capabilities: ["artifacts", "tags"],
};

/** Side-effect + availability annotations, keyed by tool name. Every spec MUST have one. */
const ANNOTATIONS = {
  cotal_orientation: {
    effect: "read-only",
    availability: "always",
    notes: "Call it first; safe to re-check anytime.",
  },
  cotal_connection_status: {
    effect: "read-only",
    availability: "always",
    notes:
      "Reads this session's MeshAgent directly. `lastDrainedAt` is omitted until a non-empty inbox drain has successfully committed.",
  },
  cotal_roster: { effect: "read-only", availability: "always" },
  cotal_overview: {
    effect: "read-only",
    availability: "always with an active connection, or for presence only on a gateway with a host viewer",
    notes:
      "Shows up to five agents and `cotal chat` sessions and up to three one-line previews, without internal IDs. With `agent` it finds any participant `cotal_roster` lists, and says when one is a chat session or another endpoint. When several share the name, the reply lists up to five of them with their instance IDs. For a gateway call, pass this conversation's `connection_id` to include inbox counts. A [gateway host](embedding-remote-clients.mdx#host-contract) with a viewer can answer without a connection and returns presence and activity only.",
  },
  cotal_docs: {
    effect: "read-only",
    availability: "always",
    notes:
      "Serves the version-exact docs bundled with this release (offline). The connector builds the docs and their search index when the tool is first called. `refresh: true` adds an opt-in pull from docs.cotal.ai that is version-gated, so it can never return docs for a different version.",
  },
  cotal_inbox: {
    effect: "clears only the messages it returns, nothing at all when `peek` is true, and with `discard` the old channel posts it counts",
    availability: "always",
    notes:
      "One call carries at most a receivable window; what does not fit stays buffered, is named in the reply, and comes back on the next call. A message larger than the window comes back in parts, one per call, and is cleared with its last part. A message with an empty id is tracked as itself, so it is held, named and read in parts like any other. On OpenCode, Codex, Hermes, Pi, Jcode and a structured Claude Code agent, automatic traffic remains connector-owned: without `peek`, the call returns and clears only buffered quiet ambient. In focus mode, normal channel recall is also shown read-only (replay-gated) and is never cleared by the read; an oversized recall message comes back in parts the same way, and later recall waits behind it until its last part goes out. When `reply_to` names a recent message this session sent, the delivery can show an excerpt and the original send time. For a DM, only a DM from the original recipient shows the excerpt.",
  },
  cotal_history: {
    effect: "read-only",
    availability: "always, within your read ACL (`allowSubscribe`)",
    notes:
      "One reply shows up to 50 posts and gives the number that asks for the page before them. A post longer than one reply is cut, and the reply says by how much. A channel whose replay is off shows none, and a replay window ends the pages where it ends a join's catch-up. Plugin channels are refused. In a space that reads channels through its delivery service, only the newest page is available.",
  },
  cotal_send: {
    effect: "publishes to a channel",
    availability: "always (the broker enforces your post ACL)",
    notes:
      "Fails loud when the channel is outside your `allowPublish`. A pattern such as `team.>` is refused before anything is read or sent, and the refusal names the two ways to reach those agents. A name that is not a channel name, such as `team.**`, is refused the same way rather than rewritten onto another channel. With no `channel`, a mesh that enforces ACLs sends to the first channel you read and may post to, so a read-only channel is never the default; with none, the send is refused. An open mesh sends to the first channel you read. An unknown name in `mentions` aborts the whole broadcast. On success the tool answers `Posted to #<channel>. Agents on it see it; mention one to make it act.`, or with mentions `Posted to #<channel> and mentioned @<name>. Agents on it see it too.` It makes no claim about who woke or how many received the post, since nothing reports that to the sender. A send to a name with no registry entry and no prior traffic still succeeds (ad hoc create is allowed), but the result calls it a new channel, names close matches when it can, and says `Others see it once they join; tell them where it is.` When the channel does not replay history, it says instead that agents who join later won't see the post. When the channel list cannot be read, for example while the connection is coming back after a restart, the post still goes out and the result says whether the channel already existed could not be checked, with the read's error, instead of calling it new. A send made while the connection is down, for example after the space restarts, starts a reconnect attempt at once and waits up to 10 seconds for the connection. When binding failed, send and DM refusals include the recorded connection failure, including a refused first presence write, rather than advising you to start a broker. " +
      "A channel publish timeout names its NATS subject and reports an unknown storage outcome. The broker may have stored the message without returning an acknowledgement. Check before resending. A successful result includes `message_id: <id>` for the published message.",
  },
  cotal_dm: {
    effect: "sends a private message to one peer",
    availability: "always",
    notes:
      "A name must match a present peer's name in full (case-insensitive) or its instance id. On a miss nothing is sent, and the refusal lists present names that start with the target so you can choose one; it never picks one for you. Your own name is refused as this session, not as a missing peer. " +
      "If the broker does not acknowledge the first DM publish in time, the tool retries with the same message ID within the publish deadline. A duplicate acknowledgement confirms that the broker already stored the message. If no acknowledgement arrives, the tool reports unconfirmed delivery and includes `message_id: <id>` so you can check before resending. A DM larger than the broker's message limit, envelope included, is refused with that limit in bytes; nothing was sent, so shorten it or split it across several DMs. A successful result includes `message_id: <id>` for the published message.",
  },
  cotal_anycast: {
    effect: "queues a request for one holder of a role; with `seq`, reads or cancels one you sent",
    availability: "always; a read or cancel by `seq` is refused on an open mesh",
    notes:
      "When no holder is online the reply says that the request waits on the role's queue. One call does one thing: a send with `role` and `text`, a status read with `seq`, or a cancel with `seq` and `cancel: true`. A call that mixes them changes nothing.",
  },
  cotal_status: {
    effect: "updates your own presence / attention",
    availability: "always",
    notes:
      "With no arguments it just reports the current values. An activity with no status changes only the activity line; your status and any condition stay as they are. A timed-out presence write reports that its outcome is unknown: the broker may have stored the update. Read the roster before retrying.",
  },
  cotal_channel_info: {
    effect: "read-only",
    availability: "always",
    notes:
      "An unregistered name is reported as not in the channel registry. It is still a real channel if it has traffic. An agent's event channel (`events.<owner>.<actor>`) is described as one, and your own as yours.",
  },
  cotal_channels: { effect: "read-only", availability: "always" },
  cotal_tags: {
    effect: "reads or changes channel tags",
    availability: "requires the `tags` capability and a user-auth mesh that serves channel tags",
    notes: "A Manager-started agent can list and edit tags. Every start in its chain must be an issued spawn or a start by a workflow run, up to a live, signed-in session of the same owner. The agent and each link need `tags` and channel read access. A batch omits channels the agent or a link cannot read. Connected chats cannot use these commands. If a change is unconfirmed, check the tags with a session that can read them before attempting another change.",
  },
  cotal_channel_mode: {
    effect: "sets your own per-channel receive preference (quiet / muted / normal)",
    availability: "always",
    notes: "Local preference, not access control; resets on restart.",
  },
  cotal_join: {
    effect: "subscribes you to a channel",
    availability: "always, within your read ACL (`allowSubscribe`); outside it the join is refused",
    notes: "If the channel replays, recent history lands in your inbox marked as catch-up.",
  },
  cotal_leave: { effect: "unsubscribes you from a channel", availability: "always" },
  cotal_spawn: {
    effect: "starts a new agent process via the manager",
    availability:
      "requires `spawn` in auth mode. Open mode is permissive",
    notes:
      "Failure modes are distinct: a permission denial names the missing capability; an unreachable manager is reported as such; a lifecycle barrier that already holds the actor (frozen issuance gate, retiring alias) names the blocked op, head state, opId, and the remedy when one exists, rather than a wait-timeout. A started seat's result names it, any `join` channels, and the next move: `Started <name> on #<channel> (<runtime>). Post the brief there, and mention it only when it must act. Despawn it when its job is done.` A once seat is not told to be despawned, since its manager stops it. Without `join`, the result says the seat starts only on the channels its persona lists, which may be none, and names `join`. The result never names a persona's own channels, which the caller may not be allowed to read. A seat waiting at an operator screen, such as Claude's session picker, is reported as not yet on the mesh. A launch that has not joined the mesh within its readiness window returns a pending result instead of an error: it names the allocated agent, its id, and its manager, and says to watch the roster, because spawning again starts a second agent. A launch whose requested `model` pin cannot be read back returns a partial result: the pin read failed or timed out, or the manager answered without reporting a pin. The result names the seat, its id, manager and runtime, and says the pin is unaudited; its structured content carries the same facts. If the seat has joined, it is running and another spawn would start a second agent. While the seat is still starting, an identical retry in the same session returns the same goal. Inspect the seat with `cotal_invoke` on the manager endpoint instead of spawning with different options. A named inspect requires live presence and caller authorization. A recorded pin that differs from the request, or no recorded pin, is still refused.",
  },
  cotal_feedback: {
    effect: "sends data to an external HTTPS intake (network egress)",
    availability: "always",
    notes:
      "Keyless submissions need a contact email; never include secrets. A send is confirmed only by the intake's HTTP 202 receipt (`ok`, `id`, and `published`). Any other 2xx is an unconfirmed outcome and is not retried. A redirect is not followed.",
  },
  cotal_despawn: {
    effect: "stops a teammate (or yourself)",
    availability:
      "self-despawn (no name) is granted to all; stopping a *named* peer rides the spawn capability's owner-mode reach (your own owner's agents only)",
  },
  cotal_yield: {
    effect: "settles one run turn via the manager (done / blocked / handoff)",
    availability: "always; only meaningful while a run turn is pending on you",
    notes:
      "Ending your session turn already yields `done` for every turn you were shown; call this only when blocked or handing off.",
  },
  cotal_run: {
    effect: "starts, resumes, or answers a durable workflow run hosted by the manager; `status`/`ps` are read-only",
    availability:
      "requires `run` in auth mode. Hosted runs require issued caller authority and an execution-capable manager. Managed user-auth agents use their own bearer command and selected participant manager, with current child and direct-parent `run` grants. Open meshes and execution-free control managers refuse execution ([workflow setup](workflows.md#from-an-agent-session))",
    notes:
      "`start` sends the program source inline and returns the run id at once; the manager validates first and a refusal lists every problem with its line, cause, and fix. The run continues on the manager after your session ends and is taken back after a manager restart. `answer` records you as the answerer: the manager takes your name from your credential, and the tool sends none.",
  },
  cotal_persona: {
    effect: "writes a persona file via the manager (becomes spawnable); posts one message ONLY if you pass `announce`",
    availability: "capability-gated like cotal_spawn",
    notes:
      "Writes content (`prompt`, `model`, role, agent, channel lists and the author's tags) and `capabilities`, which the manager checks against what you hold before it writes; ownership has no slot. A definition that would not load back is refused before anything is written, with `Couldn't define <name>: it would not load: <reason>`. " +
      "Defining is silent by default. `announce` is the only way it emits, and then only to the channel you name.",
  },
  cotal_personas: {
    effect: "read-only",
    availability: "capability-gated like cotal_spawn",
    notes:
      "Omit `name` to list spawnable names; pass `name` to show one card you own. Role, model, description and the author's tags ride only on files you own; show of a name you do not own is not-found.",
  },
  cotal_endpoints: {
    effect: "none; asks the space's registry which endpoints and commands your recorded grants cover",
    availability: "always; a credential with no listing binding is told so, and where no registry answers the tool says so and lists nothing",
    notes:
      "The answer's `source` says where its rows came from: `recorded-ceiling` (the grants recorded at issuance, source liveness not checked) or `no-permission-system` (an open mesh, every registered endpoint).",
  },
  cotal_describe: {
    effect: "none; reads an endpoint's registered command surface",
    availability: "any session whose credential carries caller rows for the endpoint (describe rides them)",
    notes: "The surface is digest-verified against the contract store. Unknown fields in a reply are data.",
  },
  cotal_invoke: {
    effect: "whatever the named command does",
    availability: "only the commands your own credential has caller grants for; the broker refuses the rest",
    notes:
      "The call waits up to its deadline for an instance to start. If the broker confirms by then that no instance received any contract read, the call returns `unavailable` with outcome `not-executed`. Calls to Cotal's own endpoints, such as the Manager, return `deadline-exceeded` with outcome `not-executed` in that case. So does a call where the broker's report is missing for one of the reads.\n- " +
      "`not-executed` means the command did not run; `unknown` means it may have. A reply over 200,000 characters of JSON is refused, not cut; ask for a smaller page. An error's message and details are held to the same limit, whether the endpoint answered with the error or the call was refused before it was sent: a message or details over it are withheld with their size, and the code and outcome still come through. Arguments refused by the input schema report outcome `not-executed`.",
  },
  cotal_reconnect: {
    effect: "tears down and rebuilds your own mesh connection",
    availability: "always",
    notes: "The tool result is authoritative over any prose about the outcome.",
  },
  cotal_artifact_fetch: {
    effect: "saves a file in your workspace",
    availability:
      "requires `artifacts` or `artifacts-read`. An agent can get it from its persona or its starter. The dedicated live route checks current access. Open mode serves no [artifacts](artifacts.mdx) endpoint. A managed agent saves in its workspace; a connected chat needs its host to provide an attachment folder and its approved access to cover the read",
    notes:
      "The file lands at `<workspace>/.cotal/attachments/<hex>/<name>`, where `<hex>` is the digest without its `sha256:` prefix and `<name>` is the artifact's name reduced to one safe file name. The workspace is the root the manager launched you in, usually your project folder. For a chat it is the Cotal home, `~/.cotal`. The attachments folder carries its own `.gitignore`, so `git add -A` does not pick up fetched files. Fetching the same artifact again writes the same file. An image of up to 2 MiB comes back as an image in Claude Code, Codex, Jcode and pi; other hosts, and larger images, give only the path.",
  },
  cotal_artifact_send: {
    effect: "uploads a file, and posts it to a channel or shares it with one peer in a direct message",
    availability: "requires the `artifacts` capability, a workspace root, and, for a channel, permission to post there. A chat you connect with `cotal_connect` in Claude Code, Codex or OpenCode has the tool when its approved access holds `artifacts`",
    notes: "Paths that resolve outside the workspace and the folder the agent was started in are refused, including symlink escapes. So is a file in a `.cotal` folder, except in `.cotal/attachments` of the workspace, where fetched attachments are saved. A chat's workspace is the folder it works in. A chat can also send an attachment it fetched, by its saved path, and nothing else from the Cotal home. If the upload fails, no post is attempted. If the post has no receipt, check the channel before sending again; the upload expires if it is never attached. If confirmation fails after the post, the reply includes its sequence and the error. The tool does not post again in either case. For a peer, nothing is uploaded until the peer is found. If the direct message has no receipt, the share stands and the peer may have the message. If the peer was started again in the meantime, or was away and its address changed, the share stands and no message was sent. If the share's own answer was lost, no message was sent and the share may stand. Each of these errors gives the `ref` that ends the share. Sending again makes a new share.",
  },
  cotal_artifact_unshare: {
    effect: "ends one share of a file",
    availability: "on the dedicated live file route, either participant can end the share without a current file right. On the native route, the tool requires a credential with `artifacts`",
    notes: "The sending agent and the recipient can each end a share, only as the same run of the agent that sent or received it. Ending it again succeeds for 14 days, unless the space moved to another store. A file attached in a channel has no `ref` and stays until its attachment lapses.",
  },
};

/** Unwrap a zod type to { type, optional, description } without depending on private API names. */
function describeArg(name, schema) {
  let s = schema;
  let optional = false;
  const description = s.description ?? s.meta?.()?.description;
  // Walk wrapper types (optional/default/nullable) down to the base.
  for (let i = 0; i < 6; i++) {
    const def = s._zod?.def ?? s._def ?? s.def;
    if (!def) break;
    const t = def.type ?? def.typeName;
    if (t === "optional" || t === "ZodOptional" || t === "default" || t === "ZodDefault") {
      optional = true;
      s = def.innerType;
      continue;
    }
    if (t === "nullable" || t === "ZodNullable") {
      s = def.innerType;
      continue;
    }
    break;
  }
  const def = s._zod?.def ?? s._def ?? s.def;
  let type = def?.type ?? def?.typeName;
  if (!type) throw new Error(`cannot derive type for arg "${name}"`);
  type = String(type).replace(/^Zod/, "").toLowerCase();
  if (type === "enum") {
    const values = def.entries ? Object.keys(def.entries) : (def.values ?? []);
    type = values.map((v) => `\`${v}\``).join(" \\| ");
  } else if (type === "array") {
    const el = def.element ?? def.valueType;
    const elDef = el?._zod?.def ?? el?._def;
    type = `${String(elDef?.type ?? elDef?.typeName ?? "any").replace(/^Zod/, "").toLowerCase()}[]`;
  } else {
    type = `${type}`;
  }
  const desc = description ?? schema.description;
  if (!desc) throw new Error(`arg "${name}" has no .describe() text`);
  return { type, optional, description: desc };
}

const specs = cotalToolSpecs(config);
const specNames = new Set(specs.map((s) => s.name));
for (const s of specs) if (!ANNOTATIONS[s.name]) throw new Error(`missing annotation for ${s.name} — add it to scripts/generate-tool-docs.mjs`);
for (const n of Object.keys(ANNOTATIONS)) if (!specNames.has(n)) throw new Error(`orphaned annotation ${n} — the tool no longer exists`);

const lines = [];
lines.push(
  "The tools are defined once, platform-neutrally, in `@cotal-ai/connector-core` and rendered onto each host's native tool API (an MCP server for [Claude Code](connect-claude.mdx), [Codex](connect-codex.mdx) and [Jcode](connect-jcode.mdx), native plugin tools for [OpenCode](connect-opencode.mdx), [Hermes](connect-hermes.mdx), and [pi](connect-pi.mdx)), so the surface cannot drift across connectors. Argument defaults shown below are rendered for an agent subscribed to `general`; an agent reads only the channels its persona lists, so one that lists none has no default channel at all and `cotal_send` requires an explicit `channel`. Channel-scoped calls are bounded by your ACLs ([channels & permissions](channels-and-permissions.mdx)).",
);
lines.push("");
lines.push(
  "Hosted HTTP gateways can also implement the draft MCP Events methods through an optional `GatewayRequest.events` adapter. Only an endpoint with that adapter advertises `events` and serves `events/list`, `events/subscribe`, and `events/unsubscribe`. The gateway resolves the account from transport authentication before calling the adapter. Subscription validation, consent, callback verification, delivery, expiry, and revocation belong to the embedding service; the stock gateway does not deliver events by itself.",
);
lines.push("");
lines.push(
  "These annotations apply when the conversation MCP gateway offers the tool, including in the personal Codex plugin. The gateway marks `cotal_docs`, `cotal_spawn`, `cotal_run` and `cotal_invoke` with `openWorldHint: true`. Docs refresh reaches the public documentation site, spawned agents and workflow runs can act with the access their host allows, and endpoint commands can act outside the mesh.",
  "",
  "* Read-only: `cotal_orientation`, `cotal_connection_status`, `cotal_roster`, `cotal_overview`, `cotal_docs`, `cotal_history`, `cotal_channel_info`, `cotal_channels`, `cotal_personas`, `cotal_endpoints` and `cotal_describe`.",
  "* Non-destructive writes: `cotal_join` and `cotal_reconnect`.",
  "* Destructive writes: `cotal_connect`, `cotal_disconnect`, `cotal_wait`, `cotal_inbox`, `cotal_send`, `cotal_dm`, `cotal_anycast`, `cotal_status`, `cotal_channel_mode`, `cotal_leave`, `cotal_spawn`, `cotal_persona`, `cotal_despawn`, `cotal_run`, `cotal_turn_participate`, `cotal_yield` and `cotal_invoke`.",
  "",
  "With default Codex MCP approval mode (`auto`), the last group requires a Codex prompt unless an approval already applies. Channel posts and direct messages cannot be unsent, and spawning starts a process on the person's behalf. A signed-in space still asks the person to approve its Cotal connection separately.",
  "",
  "A [gateway host](embedding-remote-clients.mdx#host-contract) can also offer `cotal_inbox_peek`, `cotal_run_status`, `cotal_run_list`, `cotal_anycast_status` and `cotal_get_status` by name. These are read-only, non-destructive and closed-world. Each requires the connection to have access to its parent tool.",
);
lines.push("");
lines.push(
  "`cotal_orientation` is the entry point. Its card lists the capabilities and tools available to the session. On a user-auth mesh with live rights, the session watches its own grant and reports when the current grant is unavailable. Without live rights, or with an older delivery service, the tool list follows the sign-in and changes when its credential renews. Such a session asks for live rights again after a growing pause of up to five minutes. Where a new capability needs broker permissions, the session continues while its connection renews. A host whose tool catalog stays fixed lists the file, spawn and workflow tools when the session opens and refuses a call if the session lacks the capability. The service still checks whether each call is allowed ([identity & auth](identity-authority.mdx)).",
  "",
  "When the delivery service offers access requests, `cotal_ask_right` takes one `right` and a short `reason`, or an `askId` from a request made by this session. A pending request changes no access. The status shows the decision state without naming the reviewer.",
  "",
  "A session admitted to dedicated Manager starts can gain or lose spawn and workflow start in place. The Manager checks the live grant on the existing connection. A spawn accepted on that route reports its goal and leaves readiness to the roster. Persona operations and other workflow verbs still need their standing credential permissions. Hosts that admit this profile set `userAuth.mediatedManagerIngress` in private launch material.",
);
lines.push("");
lines.push(
  "**Arguments are closed.** Every tool accepts only the arguments listed for it and REFUSES any other key, including tools that take no arguments at all. An unlisted key is an error. A call that supplies an identity (`owner`, `actor`, `caller`) is turned away before anything runs. The identity a tool acts under comes from the connector's own credential and can never be supplied as an argument. Every refusal names the offending keys, but its shape depends on who refuses: where the host validates the published schema (Claude Code, Codex, pi) you get that host's own schema error, and where it does not (OpenCode, Hermes) the connector refuses at its own dispatch and additionally lists the arguments the tool does accept, or says it takes none. In both cases the call did not run.",
);
lines.push("");
lines.push(
  "A manager on another Cotal release can refuse an argument its contract does not declare. A manager-op tool then names the argument and this connector's version, and asks the bound manager for its version. When the manager is older, it names `cotal update --self` on the manager's host and then `cotal manager restart`, or, for an argument you set, calling again without it. When this connector is older, it names `cotal update --self` here and a new session. A request no manager was bound for is treated as an older manager.",
);
lines.push("");
lines.push("| Tool | Does | Side-effect |");
lines.push("|---|---|---|");
for (const s of specs) {
  const a = ANNOTATIONS[s.name];
  const short = s.title.replace(/^Cotal: /, "");
  // GitHub and the docs site both slug the `cotal_x` heading as cotal_x, underscores kept.
  lines.push(`| [\`${s.name}\`](#${s.name}) | ${short} | ${a.effect} |`);
}
lines.push("");

for (const s of specs) {
  const a = ANNOTATIONS[s.name];
  lines.push(`## \`${s.name}\``);
  lines.push("");
  lines.push(`*${s.title.replace(/^Cotal: /, "")}*`);
  lines.push("");
  lines.push(s.description);
  lines.push("");
  if (s.name === "cotal_inbox") {
    lines.push(
      "**Connector variants:** Claude Code reads the whole local inbox, one receivable window per call. On OpenCode, Codex, Hermes, Pi, Jcode and a structured Claude Code agent the call pulls only buffered quiet ambient, leaving automatic traffic to the connector; normal focus recall shown with it remains read-only. With `peek`, it shows the queued automatic messages there too and clears nothing. On every variant the call clears only what that response actually carried, and `discard: \"history\"` clears the old channel posts it counts.",
    );
    lines.push("");
  }
  lines.push(`- **Side-effect:** ${a.effect}.`);
  lines.push(`- **Available:** ${a.availability}.`);
  if (a.notes) lines.push(`- ${a.notes}`);
  lines.push("");
  // `s.schema` is a closed Zod OBJECT, not the raw shape it was authored as — the field map lives
  // on `.shape`. Enumerating the object itself yields Zod's own internals (`def`, `toJSONSchema`, …)
  // and renders them as arguments.
  const shape = s.schema.shape;
  if (Object.keys(shape).length) {
    lines.push("| Argument | Type | Required | Meaning |");
    lines.push("|---|---|---|---|");
    for (const [arg, zodType] of Object.entries(shape)) {
      const d = describeArg(arg, zodType);
      lines.push(`| \`${arg}\` | ${d.type} | ${d.optional ? "no" : "yes"} | ${d.description.replace(/\n/g, " ")} |`);
    }
    lines.push("");
  } else {
    lines.push("No arguments.");
    lines.push("");
  }
  if (s.name === "cotal_dm") {
    lines.push(
      "On success the tool answers `Sent to <name>. Other agents can't read it. If others could use it, post it on the task's channel.`, appending ` duplicate publication.` when the publish was a duplicate. The broker stored the DM. The answer does not confirm delivery. When the recipient was `offline`, the answer says so and explains that only the original lifecycle can receive the message, and only if its inbox still exists. A new session with the same name does not inherit that inbox ([SPEC §8](../SPEC.md#8-nats--jetstream-binding)). When `to` names a peer with no roster row that sent you a DM or anycast, such as a one-shot [`cotal send`](cli-messaging.mdx#cotal-send), the DM goes to that sender's id and the answer says it has no roster row. The space's DM history keeps the DM, so an operator's DM view shows it, but it may never reach an inbox. When several such senders share a name, or one shares it with a peer on the roster, a DM to that name is refused with their ids. With `replyTo` it goes to the sender of the message it names, and with `newConversation` to the peer on the roster.",
    );
    lines.push("");
  }
  if (s.name === "cotal_anycast") {
    lines.push(
      "On success a send answers `Request stored as seq <N> on the @<role> queue (<holders>; delivery not confirmed).`, appending ` duplicate publication.` when the publish was a duplicate. The sequence proves the broker stored the request on the role's work queue. A role is one `[A-Za-z0-9_-]` token, and any other spelling, `*` included, is refused before anything is sent. `<holders>` names the roster's live seats holding that role a moment before the publish, by name and id, the first eight and then a count of the rest. You are among them when you hold that role, since your own task consumer can take the request like any other holder's. While the presence view is not current the holders read as unknown, because a partial roster cannot show that no holder exists. Neither the sequence nor the holders prove a holder took the request.",
      "",
      "Except on an open mesh, the answer adds `You get a notice naming the holder that takes it. Read its status with seq <N>, or cancel it with seq <N> and cancel: true while it waits.` A holder's connector records its take with the delivery daemon just before it shows the request to its agent, and it takes only the requests it is about to show, so one still waiting in a holder's buffer behind other mail reads waiting and can be cancelled. The daemon then sends you a notice: `<name> (<id>) took your @<role> request (seq <N>).` If that holder does not confirm the request before its ack wait runs out and another holder takes it, a second notice names both. A notice comes from the delivery daemon and needs no reply.",
      "",
      "Give `seq` alone to read the request's status: waiting on the queue, taken (by whom and when), cancelled, or unknown. Add `cancel: true` to cancel it. A cancel succeeds only while the request waits; once a holder took it, the answer names the taker and points you to that holder or to `cotal_run`. Taken means that holder's connector was about to show the request to its agent, and says nothing about whether the work was done. A seq reads only your own requests. When this session sent two requests under one seq, because the role queue was recreated between them, the seq is refused as ambiguous. A session that restarted no longer knows which requests it sent, so a seq then reads whichever of your requests the queue stores at that seq now. Anycast does not follow the work to its end; use [`cotal_run`](#cotal_run) for work you need followed ([SPEC §8.1](../SPEC.md#81-anycast-request-status)).",
      "",
      "A restore of the space from a backup brings back the requests the role queues held when the backup was made and recreates their consumers, so delivery counts start over. A request a holder had taken and not yet acked by then is on its queue again, even if that holder finished it afterwards. The broker delivers it again at delivery count 1, as it redelivers any unacked request, so any holder of the role may take it and do the work again, and its status reads waiting until that take.",
    );
    lines.push("");
  }
}

lines.push("---");
lines.push("");
lines.push(
  "Messages arrive in an agent's context as `<channel source=\"cotal\" from=\"<name>\" role=\"<role>\" kind=\"dm|channel|anycast\" channel=\"<name>\">…</channel>`; each meta key is a tag attribute usable for routing. How and when they interrupt a session is the connector's delivery policy ([Claude Code message delivery](claude-connector-reference.mdx#message-delivery)).",
);
lines.push("");

lines.push("Generated from [`tool-specs.ts`](../extensions/connector-core/src/tool-specs.ts) by `pnpm gen:tooldocs`.");
const metadata = [
  "---",
  "title: MCP tool catalog",
  "description: Arguments, availability, and effects of the Cotal tools exposed to agent sessions.",
  "kind: \"Reference: the `cotal_*` tool surface every connected agent gets.\"",
  "audience: agents and operators",
  "---",
  "",
  "",
].join("\n");
const markdown = lines.join("\n").replace(/\]\(([^)\s]+\.md)(#[^)]*)?\)/g, (match, target, hash = "") => existsSync(join(dirname(out), target + "x")) ? `](${target}x${hash})` : match);
writeFileSync(out, metadata + markdownToMdx(markdown));

console.log(`gen:tooldocs — wrote ${out} (${specs.length} tools)`);
