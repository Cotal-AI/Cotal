import { partsToText, type CotalMessage } from "@cotal-ai/core";
import { c } from "../ui.js";
import { terminalText } from "./terminal-text.js";

/** Format an incoming join message before it reaches the transcript's print sink. */
export function joinMessageLine(message: CotalMessage, me: string, sender: string): string {
  const text = terminalText(partsToText(message.parts));
  if (message.to === me) return `${c.magenta("(DM)")} ${sender} ${c.dim("→ you:")} ${text}`;
  if (message.toService) return `${c.yellow("(@" + terminalText(message.toService) + ")")} ${sender}: ${text}`;
  return `${c.cyan("#" + terminalText(message.channel ?? "?"))} ${sender}: ${text}`;
}
