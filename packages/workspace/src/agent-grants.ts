import { PLUGIN_CHANNEL_ROOT, chatSubjectPrefix, importNativeSubjectPermissions, issuedPermitsPattern, parseSubject, spacePrefix, subjectsOverlap, taskStream, type NatsUserClaims } from "@cotal-ai/core";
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

export interface UnrepresentableAgentGrant { direction: "read" | "post"; channel: string; reason: "partial-deny" | "foreign-space" }

/** The channel ACLs and role an agent credential carries, plus plugin rows a new mint cannot
 *  reproduce without either dropping a still-usable grant or widening it past a native deny. */
export interface AgentGrants {
  read: string[];
  post: string[];
  role: string | null;
  denyRead?: string[];
  denyPost?: string[];
  unrepresentable?: UnrepresentableAgentGrant[];
}

/** An agent credential's grants, read back from the rows the agent profile mints. Chat and plugin
 *  rail rows both return their logical channel names; native deny rows exclude a plugin row that
 *  the broker would not admit. The `svc_<role>` TASK bind row carries its role. */
export function agentGrants(nats: { pub?: { allow?: string[]; deny?: string[] }; sub?: { allow?: string[]; deny?: string[] } }, space: string, plugin = true): AgentGrants {
  const prefix = `${spacePrefix(space)}.`;
  const chat = chatSubjectPrefix(space);
  const allowed = (rows: unknown): string[] => Array.isArray(rows) ? rows.filter((row): row is string => typeof row === "string") : [];
  const unrepresentable: UnrepresentableAgentGrant[] = [];
  const denied = { read: [] as string[], post: [] as string[] };
  const channels = (direction: "sub" | "pub", own: boolean) => {
    const rows = allowed(nats[direction]?.allow), deny = allowed(nats[direction]?.deny);
    const names: string[] = [];
    for (const row of rows) {
      if (row.startsWith(chat)) {
        const parts = row.slice(chat.length).split(".");
        if ((own ? parts[0] !== "*" && parts[1] !== "*" : parts[0] === "*" && parts[1] === "*") && parts.length > 2)
          names.push(parts.slice(2).join("."));
        continue;
      }
      if (!plugin) continue;
      const parsed = parseSubject(row);
      if (parsed?.kind !== PLUGIN_CHANNEL_ROOT || (own ? parsed.owner === "*" || parsed.actor === "*" : parsed.owner !== "*" || parsed.actor !== "*")) continue;
      const logicalDirection = direction === "sub" ? "read" : "post";
      if (!row.startsWith(prefix)) {
        unrepresentable.push({ direction: logicalDirection, channel: parsed.rest, reason: "foreign-space" });
        continue;
      }
      names.push(parsed.rest);
      for (const deniedRow of deny.filter((candidate) => subjectsOverlap(row, candidate))) {
        const deniedParsed = parseSubject(deniedRow);
        const sameCoordinate = deniedParsed?.kind === PLUGIN_CHANNEL_ROOT && deniedRow.startsWith(prefix)
          && (own ? deniedParsed.owner === parsed.owner && deniedParsed.actor === parsed.actor : deniedParsed.owner === "*" && deniedParsed.actor === "*");
        if (sameCoordinate) denied[logicalDirection].push(deniedParsed.rest);
        else unrepresentable.push({ direction: logicalDirection, channel: parsed.rest, reason: "partial-deny" });
      }
    }
    return [...new Set(names)];
  };
  const task = `$JS.API.CONSUMER.INFO.${taskStream(space)}.svc_`;
  const post = allowed(nats.pub?.allow);
  const role = post.find((row) => row.startsWith(task))?.slice(task.length);
  const grants = { read: channels("sub", false), post: channels("pub", true), role: role && /^[A-Za-z0-9_-]+$/.test(role) ? role : null,
    ...(denied.read.length ? { denyRead: [...new Set(denied.read)] } : {}), ...(denied.post.length ? { denyPost: [...new Set(denied.post)] } : {}) };
  return unrepresentable.length ? { ...grants, unrepresentable } : grants;
}

/** The `auth mint` flags that give a new key these grants, each led by a space. A new key holds only
 *  the grants its mint names, so both ACL flags are named even when empty and persona defaults
 *  are disabled, including a role the original credential did not hold. */
export function grantMintFlags(grants: AgentGrants): string {
  const read = grants.read.join(",");
  return ` --allow-subscribe${read.startsWith("-") ? "=" : " "}${shellPath(read)} --allow-publish ${shellPath(grants.post.join(","))}${grants.role ? ` --role ${grants.role}` : ""} --no-persona`;
}

/** Why channel-name flags cannot reproduce this credential without changing its authority. */
export function unrepresentableGrantRefusal(grants: AgentGrants): string | undefined {
  if (!grants.unrepresentable?.length) return undefined;
  return `plugin grants with native denies cannot be reproduced without widening or dropping them: ${grants.unrepresentable.map((row) => `${row.direction} ${row.channel}`).join(", ")}`;
}
