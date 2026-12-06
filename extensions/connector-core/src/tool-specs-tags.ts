import { z } from "zod";
import { DISPLAY_LABEL_COMMANDS, EpEnvelopeError, MAX_CHANNEL_LENGTH } from "@cotal-ai/core";
import { err, type CotalToolSpecDecl } from "./tool-specs-shared.js";

const action = z.enum(["list", "add", "remove", "set"]);

function refusal(command: string, action: string, error: { code: string; message: string; outcome?: string }) {
  const outcome = error.outcome ? ` (outcome ${error.outcome})` : "";
  const next = error.outcome === "unknown" && action !== "list" ? " Use cotal_tags with action list to check the current labels." : "";
  return err(`${command}: ${error.code}${outcome}: ${error.message}${next}`);
}

export const tagsToolSpec: CotalToolSpecDecl = {
  name: "cotal_tags",
  title: "Cotal: list or edit channel display labels",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  description: "A channel tag is a short display label (`name` or `name:value`) for grouping and finding channels. You need the `tags` permission and read access to that channel.",
  schema: {
    action: action.describe("List, add, remove, or set a channel tag."),
    channel: z.string().min(1).max(MAX_CHANNEL_LENGTH + 1).describe("A concrete channel name, with an optional leading #."),
    tag: z.string().min(1).max(129).optional().describe("Required for add, remove, and set; omit for list. Set requires name:value."),
  },
  async run(agent, _config, input: { action: z.infer<typeof action>; channel: string; tag?: string }) {
    const { action, tag } = input;
    const channel = input.channel.replace(/^#/, "");
    const command = DISPLAY_LABEL_COMMANDS[action];
    try {
      const { reply } = await agent.displayLabels.invoke(action, { channel, ...(tag === undefined ? {} : { tag }) });
      if (reply.ok) {
        const result = reply.data as Record<string, unknown>;
        if (result.channel !== channel) return err(`${command}: failed-precondition: the reply names another channel.`);
        return { text: JSON.stringify(result), structured: result };
      }
      return reply.error ? refusal(command, action, reply.error)
        : err(`${command}: failed-precondition: the auth service returned no result.`);
    } catch (error) {
      if (!(error instanceof EpEnvelopeError)) return err(`${command}: unavailable: display label authority could not be reached.`);
      return refusal(command, action, error);
    }
  },
};
