import type { ConversationSelection } from "@cotal-ai/core";
import type { AgentConfig } from "./config.js";

/** One thing a `cotal_connect` asked for that the opened connection does not hold. `asked` is the
 *  access a channel was asked with. `granted` is the access it holds, set only for kind `access`. */
export interface LeftOut {
  kind: "channel" | "access" | "capability" | "role";
  name: string;
  asked?: string;
  granted?: string;
}

/** What `asked` names that `config` does not hold. A channel is compared as the host returned it:
 *  a pattern is held only when the configuration lists that same pattern. The connect-time read set is
 *  empty for a conversation, so reading is judged by the read ACL. */
export function leftOut(asked: ConversationSelection | undefined, config: AgentConfig): LeftOut[] {
  if (!asked) return [];
  const items: LeftOut[] = [];
  for (const { channel, access } of asked.channels) {
    if (!config.allowSubscribe.includes(channel)) items.push({ kind: "channel", name: channel, asked: access });
    else if (access === "read-post" && !config.allowPublish.includes(channel)) items.push({ kind: "access", name: channel, asked: access, granted: "read" });
  }
  const held = config.capabilities ?? [];
  for (const capability of asked.capabilities)
    if (!capability.startsWith("role:") && !held.includes(capability)) items.push({ kind: "capability", name: capability });
  if (asked.role !== null && config.role !== asked.role) items.push({ kind: "role", name: asked.role });
  return items;
}

function sentence(item: LeftOut): string {
  switch (item.kind) {
    case "channel": return `Requested #${item.name} with ${item.asked}. Not granted.`;
    case "access": return `Requested ${item.asked} on #${item.name}. Granted ${item.granted}; posting not granted.`;
    case "capability": return `Requested the ${item.name} capability. Not granted.`;
    case "role": return `Requested the role ${item.name}. Not granted.`;
  }
}

/** One line per item, each led by a newline so the text follows the access line directly, and
 *  empty when nothing is left out. */
export function renderLeftOut(items: readonly LeftOut[]): string {
  return items.map((item) => `\n${sentence(item)}`).join("");
}
