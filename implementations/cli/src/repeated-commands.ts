import type { Command } from "@cotal-ai/core";
import { inputArguments, inputFlags, input, managedAgentComplete, ps, psFlags, stop, stopFlags, validateStopArguments } from "./commands/agents.js";
import { history, historyComplete, historyFlags, historySubcommands, validateHistoryArguments } from "./commands/history.js";
import { send, sendArguments, sendComplete, sendFlags } from "./commands/send.js";
import { status, statusFlags, validateStatusArguments } from "./commands/status.js";
import { who, whoFlags } from "./commands/who.js";
import { whoami, whoamiFlags } from "./commands/whoami.js";

// The commands an agent or a script repeats, declared apart from the others so that the binary can load
// them alone, through `repeated.ts`. `index.ts` lists them in their place among all commands.

export const sendCommand: Command = {
  kind: "command",
  name: "send",
  group: "Messaging",
  summary: "send one message to an agent, channel or role, then exit",
  usage: 'cotal send (--to/-t <agent> | --channel/-c <channel> | --role/-r <role>) ["<message>" | --file/-f <path> | --stdin] [--json|--plain]',
  positionals: '"<message>"',
  flags: sendFlags,
  outputs: ["json", "plain"],
  validate: (args) => { sendArguments(args); },
  examples: [{ command: "cotal send -t <agent> \"Please review the patch\"", note: "message one agent" }, { command: "cotal send -c <channel> \"The build is green\"", note: "post to a channel" }, { command: "cotal send -r <role> \"Who can take this?\"", note: "ask whichever agent holds a role" }],
  run: send,
  complete: sendComplete,
};

export const historyCommand: Command = {
  kind: "command",
  name: "history",
  aliases: ["h"],
  group: "Messaging",
  summary: "read the newest retained messages within this identity's read grant, clear history (`history clear`), or set how long it is kept (`history limit`)",
  usage:
    "cotal history [<channel> | --dms] [--since <time|seq>] [--limit <n>] [--from <name>] [--grep <text>] [--follow] [--json|--plain] | cotal history clear --yes [--dms] | cotal history limit [--max-age <age>] [--per-sender <n>] [--yes]",
  positionals: "[<channel> | clear | limit]",
  flags: historyFlags,
  outputs: ["json", "ndjson", "plain"],
  examples: [{ command: "cotal history <channel>", note: "read a channel's newest messages" }, { command: "cotal history <channel> --follow", note: "keep printing new ones as they arrive" }, { command: "cotal history --since 2h --grep <text>", note: "search the last two hours" }],
  reads: true,
  subcommands: historySubcommands,
  validate: validateHistoryArguments,
  run: history,
  complete: historyComplete,
};

export const stopCommand: Command = {
  kind: "command",
  name: "stop",
  group: "Agents",
  summary: "stop one managed agent",
  examples: [{ command: "cotal stop <name>", note: "stop one managed agent" }, { command: "cotal stop <name> --force", note: "stop it without a graceful shutdown" }],
  usage: "cotal stop <name> [--force] | cotal stop --self [--force] [--json|--plain]",
  positionals: "[<name>] | --self",
  flags: stopFlags,
  outputs: ["json", "plain"],
  prepareMeshTarget: false,
  validate: validateStopArguments,
  run: stop,
  complete: managedAgentComplete,
};

export const psCommand: Command = {
  kind: "command",
  name: "ps",
  group: "Agents",
  summary: "list managed agents + their mesh status",
  usage: "cotal ps [--json|--plain] [--wide | --slots] [--on <instance>]",
  flags: psFlags,
  flagNames: psFlags.filter((flag) => flag.name !== "creds").map((flag) => flag.name),
  outputs: ["json", "plain"],
  examples: [{ command: "cotal ps", note: "list your managed agents" }, { command: "cotal ps --wide", note: "add each agent's folder, process and host" }, { command: "cotal ps --json", note: "the same as one JSON document" }],
  reads: true,
  run: ps,
};

export const inputCommand: Command = {
  kind: "command",
  name: "input",
  group: "Agents",
  summary: "write native terminal input without attaching; this is not a chat message",
  examples: [{ command: "cotal input <agent> \"/compact\"", note: "type a slash command into it" }, { command: "cotal input <agent> \"<text>\" --no-enter", note: "type text without pressing Enter" }],
  usage: "cotal input <agent> <text> [--no-enter] [--on <instance>] [--json|--plain]",
  positionals: "<agent> <text>",
  flags: inputFlags,
  outputs: ["json", "plain"],
  validate: (args) => { inputArguments(args); },
  run: input,
  complete: managedAgentComplete,
};

export const whoCommand: Command = {
  kind: "command",
  name: "who",
  group: "Observe",
  summary: "the live roster of the selected space: status, attention, harness, model, host and whether a manager runs each seat",
  usage: "cotal who [--waiting] [--all] [--json|--plain] [--space <s>] [--server <url>] [--creds <path>]",
  flags: whoFlags,
  outputs: ["json", "plain"],
  examples: [{ command: "cotal who", note: "see who is in the space and what each is doing" }, { command: "cotal who --waiting", note: "only those waiting or reporting a problem" }, { command: "cotal who --all", note: "also list the manager and other services" }],
  reads: true,
  run: who,
};

export const whoamiCommand: Command = {
  kind: "command",
  name: "whoami",
  group: "Observe",
  summary: "the identity this CLI acts under in the selected space, and what it may read, post and do",
  usage: "cotal whoami [--json|--plain] [--space <s>] [--server <url>] | --creds <file> [--json|--plain]",
  flags: whoamiFlags,
  prepareMeshTarget: false,
  outputs: ["json", "plain"],
  examples: [{ command: "cotal whoami", note: "see who this CLI acts as and what it may do" }, { command: "cotal whoami --creds <file>", note: "read what a credential file allows" }],
  reads: true,
  run: whoami,
};

export const statusCommand: Command = {
  kind: "command",
  name: "status",
  aliases: ["s"],
  group: "Mesh",
  summary: "read-only status of this machine, its processes, the recorded meshes and the selected mesh",
  usage: "cotal status [<agent>] [--json|--plain] [--space <s>] | status [--all] [--verbose] | status <agent> [--on <manager-instance>] | status --components",
  positionals: "[<agent>]",
  flags: statusFlags,
  validate: validateStatusArguments,
  outputs: ["json", "plain"],
  examples: [{ command: "cotal status", note: "see this machine and the selected space" }, { command: "cotal status <agent>", note: "check one agent" }, { command: "cotal status --all", note: "check every recorded space" }],
  reads: true,
  run: status,
};
