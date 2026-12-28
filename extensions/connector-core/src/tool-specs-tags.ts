import { z } from "zod";
import {
  assertValidChannel, DISPLAY_LABEL_BATCH_LIMIT, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY,
  EpEnvelopeError, isConcreteChannel, TAGS_CAPABILITY, validDisplayLabel,
  type DisplayLabelBatchData, type EpError,
} from "@cotal-ai/core";
import { logicPortOf } from "./agent-port-held.js";
import { err, ok, type CotalToolSpecDecl } from "./tool-specs-shared.js";

/** Open meshes serve no label commands, so they get no exception to the capability gate. */
export function tagsOffered(config: { capabilities?: string[] }, name: string): boolean {
  return name !== "cotal_tags" || (config.capabilities?.includes(TAGS_CAPABILITY) ?? false);
}

const actions = ["list", "add", "remove", "set"] as const;
const actionHelp = "Pass action `list` with `channels`, or action `add`, `remove` or `set` with `channel` and `tag`.";
const listHelp = `Pass only action \`list\` and \`channels\`, with 1 to ${DISPLAY_LABEL_BATCH_LIMIT} distinct concrete channel names.`;
const editHelp = "Pass only the edit action, one concrete `channel`, and a lowercase `tag` such as `triage` or `status:ready`.";
const setHelp = "Pass only action `set`, one concrete `channel`, and a `category:value` tag such as `status:ready`.";
const unknownChange = "The tag change may have been made. Do not send it again. Check the channel's tags first, with `list` if you may read them.";

function concreteName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const channel = assertValidChannel(value.replace(/^#/, ""));
    return isConcreteChannel(channel) ? channel : undefined;
  } catch { return undefined; }
}

type TagsInput = { command: typeof DISPLAY_LABEL_LIST_MANY; channels: string[] }
  | { command: typeof DISPLAY_LABEL_COMMANDS["add" | "remove" | "set"]; channel: string; tag: string };

function parseTagsInput(input: Record<string, unknown>): TagsInput | string {
  const { action, channels, channel, tag } = input;
  const keys = Object.keys(input);
  if (action === "list") {
    if (keys.some(key => key !== "action" && key !== "channels") ||
      !Array.isArray(channels) || channels.length < 1 || channels.length > DISPLAY_LABEL_BATCH_LIMIT) return listHelp;
    const names = Array.from(channels, concreteName);
    if (!names.every(name => name !== undefined) || new Set(names).size !== names.length) return listHelp;
    return { command: DISPLAY_LABEL_LIST_MANY, channels: names };
  }
  if (action !== "add" && action !== "remove" && action !== "set") return actionHelp;
  const name = concreteName(channel);
  if (keys.some(key => key !== "action" && key !== "channel" && key !== "tag") ||
    name === undefined || !validDisplayLabel(tag) || (action === "set" && !tag.includes(":"))) return action === "set" ? setHelp : editHelp;
  return { command: DISPLAY_LABEL_COMMANDS[action], channel: name, tag };
}

function renderList(requested: string[], { channels, restore }: DisplayLabelBatchData): string {
  const lines = channels.map(({ channel, labels }) => `#${channel}: ${labels.length ? labels.join(", ") : "no tags"}`);
  const returned = new Set(channels.map(row => row.channel));
  const missing = requested.filter(name => !returned.has(name));
  if (missing.length) lines.push(`${missing.map(name => `#${name}`).join(", ")}: each does not exist or cannot be read here.`);
  if (restore) lines.push("Tags are read-only on this restored mesh. " + (restore.history === "empty"
    ? "Labels started empty when this space was restored."
    : restore.cut === null ? "The backup did not record an as-of time for these labels."
    : `This restore includes labels as of ${restore.cut}.`));
  return lines.join("\n");
}

function tagFailure(error: EpError, editing: boolean) {
  if (editing && (error.outcome === undefined || error.outcome === "unknown")) return err(unknownChange);
  if (error.code === "unimplemented" && (!editing || error.outcome === "not-executed"))
    return err("This mesh's auth service does not offer channel tags.");
  return err(`${error.code}: ${error.message}`);
}

export const tagsToolSpec: CotalToolSpecDecl = {
  name: "cotal_tags",
  title: "Cotal: list or change channel tags",
  description:
    "List or change the tags on channels. A channel tag is a short label such as `triage` or `status:ready` that people and agents sort channels by. It gives nobody access and changes no permission. " +
    "`set` replaces every value of one category; `add` keeps the others. This action needs `tags` and read access to the channel for you and everyone who started you. Do not repeat a change whose outcome is unknown.",
  annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: false },
  schema: {
    action: z.enum(actions, { error: actionHelp }).describe("List tags with `list`, or change them with `add`, `remove` or `set`."),
    channels: z.array(z.string({ error: listHelp }), { error: listHelp }).optional().describe(`List only: 1 to ${DISPLAY_LABEL_BATCH_LIMIT} distinct concrete channel names.`),
    channel: z.string({ error: editHelp }).optional().describe("Edits only: one concrete channel name."),
    tag: z.string({ error: editHelp }).optional().describe("Edits only: a lowercase tag such as `triage` or `status:ready`; `set` requires `category:value`."),
  },
  async run(agent, _config, args: Record<string, unknown>) {
    const input = parseTagsInput(args);
    if (typeof input === "string") return err(input);
    const { command } = input;
    try {
      const { displayLabels } = logicPortOf(agent).call;
      if (command === DISPLAY_LABEL_LIST_MANY) {
        const { reply } = await displayLabels(command, { channels: input.channels });
        return reply.ok ? ok(renderList(input.channels, reply.data)) : tagFailure(reply.error, false);
      }
      const { channel, tag } = input;
      const { reply } = await displayLabels(command, { channel, tag });
      if (!reply.ok) return tagFailure(reply.error, true);
      const { labelVersion, status } = reply.data;
      const result = status === "stored" ? "Saved the tag change" : "Nothing to change";
      return ok(`${result} for ${tag} on #${channel} (label version ${labelVersion}).`);
    } catch (error) {
      const editing = command !== DISPLAY_LABEL_LIST_MANY;
      if (error instanceof EpEnvelopeError) return tagFailure(error.toEpError(), editing);
      return err(editing ? unknownChange : error instanceof Error ? error.message : String(error));
    }
  },
};
