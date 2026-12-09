import { EpEnvelopeError } from "./endpoint-error.js";
import { DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_PURGE } from "./display-label-commands.js";
import { AUTH_ENDPOINT } from "./endpoint-subjects.js";

/** After shape and responder checks, bind a stock Auth label result to its serialized request. */
export function assertDisplayLabelReply(endpoint: string, command: string, args: Record<string, unknown> | undefined, data: unknown): void {
  if (endpoint !== AUTH_ENDPOINT) return;
  const result = data as { channel?: string; channels?: { channel: string }[] } | undefined;
  const { list, add, remove, set } = DISPLAY_LABEL_COMMANDS;
  if (command === DISPLAY_LABEL_LIST_MANY) {
    const requested = args?.channels as string[] | undefined;
    let previous = -1;
    if (Array.isArray(requested) && Array.isArray(result?.channels) && result.channels.every(row => {
      const index = requested.indexOf(row?.channel, previous + 1);
      if (index < 0) return false;
      previous = index;
      return true;
    })) return;
  } else {
    if (command !== list && command !== add && command !== remove && command !== set && command !== DISPLAY_LABEL_PURGE) return;
    if (typeof args?.channel === "string" && result?.channel === args.channel) return;
  }
  throw new EpEnvelopeError("internal", `Display label protocol error: ${command} reply does not match the request.`,
    undefined, command === list || command === DISPLAY_LABEL_LIST_MANY ? undefined : "unknown");
}
