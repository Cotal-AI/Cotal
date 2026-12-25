import type { EndpointIdentity } from "./endpoint-identity.js";
import { decodeChannelGrantClaims } from "./channel-grants.js";
import { credsClaims } from "./identity.js";
import { importNativeSubjectPermissions, issuedPermitsPattern, issuedPermitsSubject, type IssuedSubjectPermission, type IssuedSubjectPermissions } from "./issued-authority.js";
import { channelRoute, legacyPluginChannelFilters, PLUGIN_CHANNEL_ROOT } from "./plugin-channel-route.js";
import { channelInAllow, isConcreteChannel, patternInAllow, subjectPatternCovers } from "./subjects.js";

/** Local view of a lifecycle's channel access. The broker still authorizes each operation. */
export interface ChannelAccess {
  readonly state: "open" | "current" | "last-known" | "unknown";
  /** Set with `unknown` where the broker accepted a credential whose channel permissions could not be read. */
  readonly unreadable?: true;
  /** Set where the connection that stated these rights ended or its credential expired. Nothing is confirmed until the next bind. */
  readonly ended?: true;
  /** Fully covered filters, suitable for handing on as positive-only ACLs. */
  readonly read: readonly string[];
  readonly post: readonly string[];
  /** Rows with a deny inside them, neither fully covered nor safely passed on as a positive ACL. */
  readonly partialRead?: readonly string[];
  readonly partialPost?: readonly string[];
  canRead(channel: string, isolated?: boolean): boolean;
  canPost(channel: string, isolated?: boolean): boolean;
  /** Whether the rights last known let any post of `channel` reach this connection, a filter with a deny
   *  inside it included. It permits nothing and stays answered while {@link canRead} cannot, so it serves
   *  what a session shows and its own settings. */
  knownRead(channel: string, isolated?: boolean): boolean;
}

export function declaredChannelAccess(read: readonly string[], post: readonly string[], state: "open" | "last-known" | "unknown"): ChannelAccess {
  const reads = Object.freeze([...read]);
  const posts = Object.freeze([...post]);
  const permits = (list: readonly string[], channel: string, isolated = false) =>
    (isConcreteChannel(channel) ? channelInAllow : patternInAllow)(list, channel, isolated);
  const view: ChannelAccess = {
    state, read: reads, post: posts,
    canRead: (channel, isolated) => permits(reads, channel, isolated),
    canPost: (channel, isolated) => permits(posts, channel, isolated),
    knownRead: (channel, isolated) => permits(reads, channel, isolated),
  };
  return Object.freeze(view);
}

/** What the credential a dial presents says about its own rights. */
export interface PresentedCredential {
  readonly watchDelete?: IssuedSubjectPermission;
  /** Absent where the claims cannot be read. Without `permissions` the credential states no rights. */
  readonly rights?: { readonly permissions?: IssuedSubjectPermissions; readonly exp?: number };
}

/** Read the claims a dial presents. What unknown or malformed claims do not say stays absent, so a caller can
 *  tell rights it could not read from rights the credential does not state. */
export function readPresentedCredential(creds: string): PresentedCredential {
  let watchDelete: IssuedSubjectPermission | undefined;
  try {
    const { nats, exp } = credsClaims(creds);
    if (!nats) return {};
    if (nats.pub !== undefined) watchDelete = importNativeSubjectPermissions({ pub: nats.pub }).publish;
    const permissions = importNativeSubjectPermissions({ ...(nats.pub === undefined ? {} : { pub: nats.pub }), ...(nats.sub === undefined ? {} : { sub: nats.sub }) });
    // With no row in either direction the account's own defaults decide, so the credential states no rights.
    const stated = [permissions.publish, permissions.subscribe].some(({ allow, deny }) => allow.mode !== "all" || deny.length > 0);
    return { watchDelete, rights: { ...(stated ? { permissions } : {}), exp } };
  } catch {
    return { watchDelete };
  }
}

export interface AcceptedChannelAccess {
  readonly view: ChannelAccess;
  readonly hasRead: boolean;
  canReceive(channel: string): boolean;
}

type ChannelPrincipal = Pick<EndpointIdentity, "space" | "owner" | "actor">;

/** Project the native allow and deny rows together, after core has admitted the wire and its route. */
export function acceptedChannelAccess(identity: ChannelPrincipal, permissions: IssuedSubjectPermissions, isolated: boolean): AcceptedChannelAccess {
  const { space, owner, actor } = identity;
  const mode = isolated ? "isolated" : "legacy";
  const reserved = isolated ? legacyPluginChannelFilters(space) : [];
  // A publish row for any sender grants this sender's own.
  const asOwn = (row: string) => row.split(".").map((part, at) => part !== "*" ? part : at === 3 ? owner : at === 4 ? actor : part).join(".");
  const { allow: posts } = permissions.publish;
  const claims = decodeChannelGrantClaims(posts.mode !== "patterns" ? permissions
    : { ...permissions, publish: { ...permissions.publish, allow: { mode: "patterns", patterns: posts.patterns.map(asOwn) } } }, space);
  /** The rows of one direction a deny does not remove whole. A direction without an allow list, or with a
   *  row wider than the chat subjects, names no channel, so it stands here as every chat channel. */
  const surviving = (direction: "subscribe" | "publish", claimed: typeof claims.read) => {
    const { allow, deny } = permissions[direction];
    const sender = direction === "subscribe" ? ["*", "*"] as const : [owner, actor] as const;
    const every = { kind: "chat" as const, channel: ">", subject: channelRoute(space, ...sender, ">", mode).subject };
    const whole = allow.mode === "all" || (allow.mode === "patterns" && allow.patterns.some((row) => subjectPatternCovers(row, every.subject)));
    const rows = whole ? [every, ...claimed] : claimed;
    return [...new Set(rows.filter((row) =>
      (row.kind === "chat" ? !isolated || (row.channel !== PLUGIN_CHANNEL_ROOT && !row.channel.startsWith(`${PLUGIN_CHANNEL_ROOT}.`)) : isolated) &&
      !deny.some((pattern) => subjectPatternCovers(pattern, row.subject))).map(({ channel }) => channel))];
  };
  const permits = (channel: string, direction: "subscribe" | "publish", allSenders: boolean): boolean => {
    try {
      const route = channelRoute(space, allSenders ? "*" : owner, allSenders ? "*" : actor, channel, mode);
      const policy = permissions[direction];
      if (!allSenders && isConcreteChannel(channel)) return issuedPermitsSubject(policy, route.subject);
      const exclusions = route.rail.kind === "chat" && reserved.every((row) => policy.deny.includes(row)) ? reserved : [];
      return issuedPermitsPattern(policy, route.subject, exclusions);
    } catch { return false; }
  };
  const canRead = (channel: string) => permits(channel, "subscribe", true);
  const canPost = (channel: string) => permits(channel, "publish", false);
  const knownRead = (channel: string) => {
    try {
      const { subject } = channelRoute(space, "*", "*", channel, mode);
      return issuedPermitsPattern(permissions.subscribe, subject, permissions.subscribe.deny.filter((row) => !subjectPatternCovers(row, subject)));
    } catch { return false; }
  };
  const readable = surviving("subscribe", claims.read);
  const postable = surviving("publish", claims.post.filter((row) => row.owner === owner && row.actor === actor));
  // One rule decides a listed row and a checked channel, so no row reads as partial while its check permits it.
  const view: ChannelAccess = {
    state: "current",
    read: Object.freeze(readable.filter(canRead)),
    post: Object.freeze(postable.filter(canPost)),
    partialRead: Object.freeze(readable.filter((channel) => !canRead(channel))),
    partialPost: Object.freeze(postable.filter((channel) => !canPost(channel))),
    canRead, canPost, knownRead,
  };
  return {
    view: Object.freeze(view),
    canReceive: canRead,
    hasRead: readable.length > 0,
  };
}
