import { z } from "zod";
import {
  assertValidChannel, DISPLAY_LABEL_BATCH_LIMIT, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY,
  EpEnvelopeError, isConcreteChannel, TAGS_CAPABILITY, validDisplayLabel,
  type DisplayLabelBatchData, type DisplayLabelClaimData, type EpError,
} from "@cotal-ai/core";
import { logicPortOf } from "./agent-port-held.js";
import { err, ok, type CotalToolSpecDecl } from "./tool-specs-shared.js";

/** Open meshes serve no label commands, so they get no exception to the capability gate. */
export function tagsOffered(config: { capabilities?: string[] }, name: string): boolean {
  return name !== "cotal_tags" || (config.capabilities?.includes(TAGS_CAPABILITY) ?? false);
}

const actions = ["list", "add", "remove", "set", "claim"] as const;
const actionHelp = "Pass action `list` with `channels`, or action `add`, `remove`, `set` or `claim` with `channel` and `tag`.";
const listHelp = `Pass only action \`list\` and \`channels\`, with 1 to ${DISPLAY_LABEL_BATCH_LIMIT} distinct concrete channel names.`;
const editHelp = "Pass only the edit action, one concrete `channel`, and a lowercase `tag` such as `triage` or `status:ready`.";
const setHelp = "Pass only action `set`, one concrete `channel`, and a `category:value` tag such as `status:ready`.";
const claimHelp = "Pass only action `claim`, one concrete `channel`, and a `category:value` tag that names you, such as `owner:ana`.";
const unknownChange = "The tag change may have been made. Do not send it again. Check the channel's tags first, with `list` if you may read them.";
const claimNeedsNewSignIn = "Nothing was changed. This session may have signed in before `claim` was offered: call `cotal_reconnect` once and claim again. If that is refused too, this session may not use channel tags.";

function concreteName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const channel = assertValidChannel(value.replace(/^#/, ""));
    return isConcreteChannel(channel) ? channel : undefined;
  } catch { return undefined; }
}

type TagsInput = { command: typeof DISPLAY_LABEL_LIST_MANY; channels: string[] }
  | { command: typeof DISPLAY_LABEL_COMMANDS["add" | "remove" | "set" | "claim"]; channel: string; tag: string };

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
  if (action !== "add" && action !== "remove" && action !== "set" && action !== "claim") return actionHelp;
  const valued = action === "set" || action === "claim";
  const name = concreteName(channel);
  if (keys.some(key => key !== "action" && key !== "channel" && key !== "tag") ||
    name === undefined || !validDisplayLabel(tag) || (valued && !tag.includes(":"))) return action === "set" ? setHelp : action === "claim" ? claimHelp : editHelp;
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

function claimAnswer(tag: string, channel: string, data: DisplayLabelClaimData): string {
  const version = `(label version ${data.labelVersion})`;
  if (data.status === "taken") return `Taken: #${channel} already has ${data.held.join(", ")} ${version}. Nothing was changed.`;
  return data.status === "stored" ? `You have it: saved ${tag} on #${channel} ${version}.`
    : `${tag} is already on #${channel} ${version}. If you did not put it there, somebody else uses the same tag.`;
}

function tagFailure(error: EpError, command: TagsInput["command"]) {
  const { claim } = DISPLAY_LABEL_COMMANDS, editing = command !== DISPLAY_LABEL_LIST_MANY;
  if (command === claim && error.outcome === "not-executed") {
    if (error.code === "unimplemented") return err("This mesh's auth service does not offer `claim` yet. Nothing was changed.");
    if (error.code === "permission-denied" && error.message.startsWith(`the call for auth.${claim} was REFUSED BY THE BROKER,`)) return err(claimNeedsNewSignIn);
  }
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
    "`set` replaces every value of one category; `add` keeps the others. `claim` saves a `category:value` tag only while the channel has no other value of that category, and otherwise says who has it: take a piece of work with a tag that names you, such as `owner:ana`. This action needs `tags` and read access to the channel for you and everyone who started you. Do not repeat a change whose outcome is unknown.",
  annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: false },
  schema: {
    action: z.enum(actions, { error: actionHelp }).describe("List tags with `list`, or change them with `add`, `remove`, `set` or `claim`."),
    channels: z.array(z.string({ error: listHelp }), { error: listHelp }).optional().describe(`List only: 1 to ${DISPLAY_LABEL_BATCH_LIMIT} distinct concrete channel names.`),
    channel: z.string({ error: editHelp }).optional().describe("Edits only: one concrete channel name."),
    tag: z.string({ error: editHelp }).optional().describe("Edits only: a lowercase tag such as `triage` or `status:ready`; `set` and `claim` require `category:value`."),
  },
  async run(agent, _config, args: Record<string, unknown>) {
    const input = parseTagsInput(args);
    if (typeof input === "string") return err(input);
    const { command } = input;
    try {
      const { displayLabels } = logicPortOf(agent).call;
      if (command === DISPLAY_LABEL_LIST_MANY) {
        const { reply } = await displayLabels(command, { channels: input.channels });
        return reply.ok ? ok(renderList(input.channels, reply.data)) : tagFailure(reply.error, command);
      }
      const { channel, tag } = input;
      if (command === DISPLAY_LABEL_COMMANDS.claim) {
        const { reply } = await displayLabels(command, { channel, tag });
        return reply.ok ? ok(claimAnswer(tag, channel, reply.data)) : tagFailure(reply.error, command);
      }
      const { reply } = await displayLabels(command, { channel, tag });
      if (!reply.ok) return tagFailure(reply.error, command);
      const { labelVersion, status } = reply.data;
      const result = status === "stored" ? "Saved the tag change" : "Nothing to change";
      return ok(`${result} for ${tag} on #${channel} (label version ${labelVersion}).`);
    } catch (error) {
      if (error instanceof EpEnvelopeError) return tagFailure(error.toEpError(), command);
      return err(command !== DISPLAY_LABEL_LIST_MANY ? unknownChange : error instanceof Error ? error.message : String(error));
    }
  },
};
