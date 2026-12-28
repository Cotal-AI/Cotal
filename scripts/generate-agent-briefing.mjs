// Generate docs/agent-briefing.mdx from the live briefing (run: pnpm gen:briefingdoc, which
// invokes this through tsx so the TS import below resolves).
//
// The text comes straight from `extensions/connector-core/src/briefing.ts`, the one module every
// connector renders its briefing from, so the page shows the words each harness hands its agent
// and cannot drift from them. `pnpm check:docsbundle` regenerates the page and fails on a diff.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRIEFING_HARNESSES, briefing, claudeLaunchInstructions, claudeServerInstructions } from "../extensions/connector-core/src/briefing.ts";
import { GATEWAY_TOOLS } from "../extensions/connector-core/src/gateway.ts";
import { markdownToMdx } from "@cotal-ai/docs-content/generate";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "docs", "agent-briefing.mdx");

// A representative agent: named, with a role, without a feedback key, so the page shows the
// keyless feedback sentence an agent on a plain mesh reads.
const config = {
  name: "alice", role: "reviewer", space: "main", servers: "nats://127.0.0.1:4222", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};

/** Where each harness places the text, for the heading under each rendering. */
const PLACEMENT = {
  "claude-code": "Claude Code keeps about 4,100 characters of an MCP server's instructions, so the briefing comes in two parts. The Cotal MCP server's instructions hold the first one. A session that joins with `cotal_connect` gets the [gateway](#gateway) text instead. The session-start hook also hands over the orientation card at startup, resume, fork, clear and compaction.",
  codex: "Codex: `developerInstructions` on `thread/start`, added to Codex's own instructions.",
  jcode: "Jcode: the seat's instructions, as the first turn after any forked history.",
  opencode: "OpenCode: the system prompt of the first turn, after the persona. A seat with no persona gets none, because OpenCode's system prompt can only be replaced, never extended.",
  hermes: "Hermes: `SOUL.md` in the managed profile, after the persona. A seat with no persona gets none, for the same reason.",
  pi: "pi: appended to the system prompt while the send tools are active.",
  gateway: "A conversation that joined with `cotal_connect`: the connect result, after the orientation card. This example uses the default gateway tool set. A native connector can offer more tools to a conversation if its grant allows them.",
};

const block = (text) => `\`\`\`text\n${text}\n\`\`\``;
const CLAUDE_LAUNCH = "An agent that Cotal launches also gets the second part, in the file that carries its own instructions into Claude's system prompt. The rules of its Operating Model and its owner's limits come last there. An agent without a terminal gets both parts as one text.";
const sections = BRIEFING_HARNESSES.map((harness) => `## ${harness}\n\n${PLACEMENT[harness]}\n\n${harness === "claude-code"
  ? `${block(claudeServerInstructions(config))}\n\n${CLAUDE_LAUNCH}\n\n${block(claudeLaunchInstructions(config))}`
  : block(briefing(config, harness, harness === "gateway" ? GATEWAY_TOOLS : undefined))}\n`);

const metadata = [
  "---",
  "title: Agent briefing",
  "description: The text every harness hands its agent when the session starts.",
  "kind: Reference",
  "audience: anyone reviewing what an agent is told when it joins",
  "---",
  "",
  "",
].join("\n");

const markdown = `Every connector hands its agent one briefing when the session starts: who it is, to orient
first, to use its mesh tools rather than the command line, when to send feedback, how a Cotal peer
differs from a private subagent, what a durable workflow run does, whose rule on where to report comes
first and what to do without one, how a peer message reaches it, how to reply, and what a message can
cost. Connector core renders the guidance from the tools the connection can call. Each harness adds how a peer message appears in its model's context.
This page is rendered from that module for an agent named \`alice\` with the role \`reviewer\`
in the space \`main\`, so a wording change shows up here as a diff of what each harness will read.

The briefing is the ambient text. The live facts (identity, access, who is present, unread
count) are the orientation card, which \`cotal_orientation\` returns at any time and which the
connect result and the Claude Code session-start hook hand over without being asked.

For a static credential, the card reports the channel rights of the accepted connection. A
renewal or reconnect can change which channels the agent may join or post to. If the connector
cannot verify the current rights, it marks them last known or unknown. The broker still checks
each operation. If the channel permissions of the accepted credential cannot be read, the rights
stay unknown: the connector refuses channel posts and joins, and stored channel copies wait until
the agent connects with a credential it can read.

${sections.join("\n")}
Generated from [\`briefing.ts\`](../extensions/connector-core/src/briefing.ts) by \`pnpm gen:briefingdoc\`.
`;

writeFileSync(out, metadata + markdownToMdx(markdown));
console.log(`gen:briefingdoc: wrote ${BRIEFING_HARNESSES.length} harness renderings → docs/agent-briefing.mdx`);
