import { eventChannelPrincipal, parsePrincipalKey } from "@cotal-ai/core";
import type { ActorRow } from "./ledger.js";

type Grant = Pick<ActorRow, "owner" | "actor" | "parent" | "allowSubscribe">;
type ReadGrant = (owner: string, actor: string) => ActorRow | undefined;

function foreignEventReads(owner: string, reads: readonly string[]): string[] {
  return reads.filter(channel => {
    const principal = eventChannelPrincipal(channel);
    return principal !== null && principal.owner !== owner;
  });
}

/** A name in a grant is a request; each connect decides tool-detail access from the grants above it. */
export function unsupportedEventReads(read: ReadGrant, row: Grant): string[] {
  if (row.parent === undefined) return [];
  const foreign = foreignEventReads(row.owner, row.allowSubscribe);
  let inherited = foreign;
  let key: string | undefined = row.parent;
  const seen = new Set([`${row.owner}.${row.actor}`]);
  while (key !== undefined && inherited.length) {
    const principal = parsePrincipalKey(key);
    if (!principal || seen.has(key)) return foreign;
    seen.add(key);
    const starter = read(principal.owner, principal.actor);
    if (!starter) return foreign;
    if (starter.scope.includes("admin")) break;
    inherited = inherited.filter(channel => starter.allowSubscribe.includes(channel));
    key = starter.parent;
  }
  return foreign.filter(channel => !inherited.includes(channel));
}

export function eventReadAcl(read: ReadGrant, row: Grant): { allowSubscribe: string[]; literalSubscribe?: string[] } {
  const activityOnly = unsupportedEventReads(read, row);
  return activityOnly.length
    ? { allowSubscribe: row.allowSubscribe.filter(channel => !activityOnly.includes(channel)), literalSubscribe: activityOnly }
    : { allowSubscribe: row.allowSubscribe };
}
