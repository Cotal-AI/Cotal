import { PLUGIN_CHANNEL_ROOT, chatSubjectPrefix, importNativeSubjectPermissions, issuedPermitsPattern, parseSubject, spacePrefix, taskStream, type NatsUserClaims } from "@cotal-ai/core";
import { shellPath } from "./protected-records.js";

/** Offline display only. These claims do not establish a live route or authorize a replacement
 *  credential. `all` covers chat alone. With plugin grants the chat wildcard stays a literal `>`. */
export function reportedChannelGrants(nats: NatsUserClaims, space: string, owner?: string, actor?: string) {
  const prefix = `${spacePrefix(space)}.`;
  const chat = chatSubjectPrefix(space);
  const channels = (direction: "sub" | "pub"): readonly string[] | "all" => {
    const ordinary: string[] = [], plugins: string[] = [];
    let allChat = false;
    for (const row of nats[direction]?.allow ?? []) {
      if (row.startsWith(chat)) {
        const parts = row.slice(chat.length).split(".");
        const channel = parts.slice(2).join(".");
        if (parts.slice(0, 2).includes(">") || channel === ">") allChat = true;
        else if (channel) ordinary.push(channel);
        continue;
      }
      if (!row.startsWith(prefix)) continue;
      const parsed = parseSubject(row);
      if (parsed?.kind !== PLUGIN_CHANNEL_ROOT) continue;
      if (direction === "sub") {
        if (parsed.owner !== "*" || parsed.actor !== "*") continue;
      } else if (parsed.owner !== owner || parsed.actor !== actor) continue;
      // Limit native validation to this claim and its exclusions. Other rows may be queue subscriptions.
      const grant = { allow: [row], deny: nats[direction]?.deny ?? [] };
      const permissions = importNativeSubjectPermissions({ [direction]: grant });
      if (issuedPermitsPattern(direction === "sub" ? permissions.subscribe : permissions.publish, row)) plugins.push(parsed.rest);
    }
    if (allChat && !plugins.length) return "all";
    return [...new Set([...(allChat ? [">"] : ordinary), ...plugins])];
  };
  return { read: channels("sub"), post: channels("pub") };
}

/** The channel ACLs and role an agent credential carries. */
export interface AgentGrants { read: string[]; post: string[]; role: string | null }

/** An agent credential's grants, read back from the rows the agent profile mints: the
 *  `chat.*.*.<channel>` subscribe rows are its read ACL, its own `chat.<owner>.<actor>.<channel>`
 *  publish rows its post ACL, and the `svc_<role>` TASK bind row its role. */
export function agentGrants(nats: { pub?: { allow?: string[] }; sub?: { allow?: string[] } }, space: string): AgentGrants {
  const chat = chatSubjectPrefix(space);
  const allowed = (rows: unknown): string[] => Array.isArray(rows) ? rows.filter((row): row is string => typeof row === "string") : [];
  const channels = (rows: readonly string[], own: boolean) => [...new Set(rows.filter((row) => row.startsWith(chat))
    .map((row) => row.slice(chat.length).split("."))
    .filter(([owner, actor]) => own ? owner !== "*" && actor !== "*" : owner === "*" && actor === "*")
    .map((parts) => parts.slice(2).join(".")).filter(Boolean))];
  const task = `$JS.API.CONSUMER.INFO.${taskStream(space)}.svc_`;
  const post = allowed(nats.pub?.allow);
  const role = post.find((row) => row.startsWith(task))?.slice(task.length);
  return { read: channels(allowed(nats.sub?.allow), false), post: channels(post, true), role: role && /^[A-Za-z0-9_-]+$/.test(role) ? role : null };
}

/** The `auth mint` flags that give a new key these grants, each led by a space. A new key holds only
 *  the grants its mint names, so both ACL flags are named even when empty and persona defaults
 *  are disabled, including a role the original credential did not hold. */
export function grantMintFlags(grants: AgentGrants): string {
  const read = grants.read.join(",");
  return ` --allow-subscribe${read.startsWith("-") ? "=" : " "}${shellPath(read)} --allow-publish ${shellPath(grants.post.join(","))}${grants.role ? ` --role ${grants.role}` : ""} --no-persona`;
}
