/**
 * Subject naming — the routing half of the wire contract (v0). SPEC.md §3 is normative.
 *
 * Every principal rides the subject as two tokens, `<owner>.<actor>`. The builders below
 * (chatSubject, anycastSubject, unicastSubject, controlServiceSubject) emit these shapes.
 *
 *   cotal.<space>.chat.<owner>.<actor>.<channel>
 *                                     multicast to a channel (dotted + hierarchical: team.backend,
 *                                     subscribe chat.*.*.team.>)
 *   cotal.<space>.svc.<service>.<owner>.<actor>
 *                                     anycast to any one instance of a service (queue group)
 *   cotal.<space>.inst.<recipOwner>.<recipActor>.<sndOwner>.<sndActor>
 *                                     unicast to one principal; the sender is the last two tokens
 *   cotal.<space>.ctl.<service>.<owner>.<actor>
 *                                     control request/reply to a SERVER-SIDE service — the delivery
 *                                     daemon's delivery/delivery-admin carve-outs ONLY.
 *                                     The manager's ctl tiers were deleted in 1d, and the auth
 *                                     plane's rail moved to ep.one.auth in #350: both serve their
 *                                     control surface as v0.4 endpoints on the ep.* rails.
 *   cotal.<space>.take.<role>.<owner>.<actor>
 *                                     a role holder's take of one anycast request, served by the
 *                                     delivery daemon (request/reply)
 *   cotal.<space>.ep.<one|all|inst|reply>.…
 *                                     v0.4 endpoint control surface; SPEC.md §13.2 defines each rail
 *   cotal.<space>.ep.<generation>.<one|all|inst|reply>.…
 *                                     the same rails for an issued caller; the generation segment is
 *                                     spelled only by the builders in endpoint-subjects.ts (SPEC.md §13.15)
 *   cotal.<space>.trace.<instance>    ambient lifecycle trace (later)
 *
 * Presence lives in a JetStream KV bucket, not a subject (see presenceBucket()).
 */
import { fromPublic } from "@nats-io/nkeys";
import type { Presence, PresenceAgentEndpoint, PresenceStatus } from "./types.js";
import { classifyChannel, PLUGIN_CHANNEL_ROOT } from "./plugin-channel-route.js";
import {
  token,
  ROOT,
  spacePrefix,
  assertValidRole,
  routeToken,
  ownerToken,
  isConcreteChannel,
  isChannelFamily,
  subjectMatches,
  assertValidChannel,
  chatSubjectPrefix,
  principalKey,
  LIFECYCLE_TOKEN,
  assertLifecycleToken,
  lifecycleNameKey,
  parsePrincipalKey,
} from "./subject-grammar.js";

export {
  token,
  ROOT,
  spacePrefix,
  MENTION_NOTICE_KEY,
  normalizeMentions,
  mentionsIn,
  assertValidRole,
  chatSubject,
  chatSubjectPrefix,
  chatStream,
  isConcreteChannel,
  isChannelFamily,
  familiesCovering,
  subjectMatches,
  assertValidChannel,
  MAX_CHANNEL_LENGTH,
  assertValidOwnerToken,
  principalKey,
  assertLifecycleToken,
  mintLifecycleUid,
  lifecycleNameKey,
  lifecycleSubjectKey,
  parseLifecycleSubjectKey,
  principalSubjectKey,
  principalNameKey,
  deprovisionTargetPrincipal,
  parsePrincipalKey,
  assertInboxConnId,
  assertUserInboxConnId,
  userInboxConnId,
  PRINCIPAL_TAG_PREFIX,
  principalTags,
  principalFromTags,
  principalFromName,
  principalFromConnz,
  DEV_OWNER,
  DERIVED_OWNER_PREFIX,
  assertDerivedOwnerToken,
  isDerivedOwner,
  PLATFORM_OWNER_PREFIX,
  assertPlatformOwnerToken,
  assertPrincipalOwnerToken,
  isPrincipalOwnerToken,
} from "./subject-grammar.js";
export type { DeprovisionTarget } from "./subject-grammar.js";

function sameChannelRail(cap: string, pattern: string): boolean {
  try {
    const held = classifyChannel(cap), requested = classifyChannel(pattern);
    return held.kind === PLUGIN_CHANNEL_ROOT
      ? requested.kind === PLUGIN_CHANNEL_ROOT && held.plugin === requested.plugin
      : requested.kind === held.kind;
  } catch {
    return false;
  }
}

/** Is `channel` within a read/post ACL `allow` (a list of channel patterns)? True when some
 *  entry covers it — exact, or a wildcard subtree (`team.>` covers `team.backend`). Channels are
 *  dotted token strings, so this rides {@link subjectMatches}. The single covering rule shared by
 *  the load-time invariant (`subscribe ⊆ allowSubscribe`), the connector subset check, and the
 *  manager's mediated-join validation (`channel ∈ allowSubscribe`) so they can't drift. */
export function channelInAllow(allow: readonly string[], channel: string, pluginChannelsEnabled = false): boolean {
  return allow.some((a) => (!pluginChannelsEnabled || sameChannelRail(a, channel)) && subjectMatches(a, channel));
}

/** The read ACL an agent's lists resolve to: an omitted or empty `allowSubscribe` reads exactly
 *  `subscribe`. Throws when a subscription lies outside it: a concrete channel must match an entry,
 *  and a pattern must lie inside one entry ({@link patternInAllow}), as `cotal_join` checks it, so
 *  `perm.>` is outside `perm.*`. Every site that resolves an agent's read list calls this, so a
 *  launcher, the session it starts and the provisioner cannot disagree on the default. */
export function resolveReadAcl(subscribe: string[], allowSubscribe: string[] | undefined, pluginChannelsEnabled = false): string[] {
  const allow = allowSubscribe?.length ? allowSubscribe : subscribe;
  assertSubscribeWithin(subscribe, allow, pluginChannelsEnabled);
  return allow;
}

/** Throws when a subscription lies outside `allow`, as {@link resolveReadAcl} says. An empty `allow` holds none. */
export function assertSubscribeWithin(subscribe: readonly string[], allow: readonly string[], pluginChannelsEnabled = false): void {
  for (const ch of subscribe)
    if (!(isConcreteChannel(ch) ? channelInAllow : patternInAllow)(allow, ch, pluginChannelsEnabled))
      throw new Error(`subscribe "${ch}" is not within allowSubscribe [${allow.join(", ")}]`);
}

/** Does policy pattern `cap` COVER policy pattern `pattern` — i.e. is every channel matched by
 *  `pattern` also matched by `cap`? Both sides use the {@link assertValidChannel} grammar
 *  (`*` = one token, `>` = one-or-more trailing). This is the DELEGATION primitive
 *  ({@link patternInAllow}): where {@link channelInAllow} asks "is this concrete channel readable
 *  under this ACL", this asks "is this ACL *entry* grantable under this ACL" — pattern vs pattern,
 *  so `review.>` is within `review.>` but exceeds `review.pua`. */
export function patternCovers(cap: string, pattern: string, pluginChannelsEnabled = false): boolean {
  return (!pluginChannelsEnabled || sameChannelRail(cap, pattern)) && subjectPatternCovers(cap, pattern);
}

/** Check containment of two NATS subject filters without interpreting them as channel names. */
export function subjectPatternCovers(cap: string, pattern: string): boolean {
  const c = cap.split(".");
  const p = pattern.split(".");
  // A non-terminal '>' is outside the policy grammar (assertValidChannel) — fail closed on BOTH
  // sides: a malformed cap must never widen an envelope (`review.>.x` is not `review.>`), and a
  // malformed request must never be admitted.
  if (c.slice(0, -1).includes(">") || p.slice(0, -1).includes(">")) return false;
  for (let i = 0; i < c.length; i++) {
    if (c[i] === ">") return p.length > i; // every match of `pattern` has ≥ i+1 tokens iff pattern still has a token here
    if (i >= p.length) return false; // pattern's matches are exactly p.length tokens — shorter than cap requires
    if (p[i] === ">") return false; // pattern fans out into arbitrary depth this cap segment can't cover
    if (c[i] === "*") continue; // any single token is covered
    if (p[i] === "*") return false; // pattern admits tokens this literal cap segment does not
    if (c[i] !== p[i]) return false;
  }
  return c.length === p.length;
}

/** Do two NATS subject filters match at least one subject in common? */
export function subjectsOverlap(a: string, b: string): boolean {
  const x = a.split("."), y = b.split(".");
  for (let i = 0; ; i++) {
    if (x[i] === undefined || y[i] === undefined) return x[i] === y[i];
    if (x[i] === ">" || y[i] === ">") return true;
    if (x[i] !== "*" && y[i] !== "*" && x[i] !== y[i]) return false;
  }
}

/** Do two policy channel names or patterns share a channel? With the plugin route on, a chat pattern and a plugin pattern never do. */
export function patternsOverlap(a: string, b: string, pluginChannelsEnabled = false): boolean {
  return (!pluginChannelsEnabled || sameChannelRail(a, b)) && subjectsOverlap(a, b);
}

/** The one pattern that matches what the overlapping patterns `a` and `b` both match. */
function sharedPattern(a: string, b: string): string {
  const x = a.split("."), y = b.split("."), shared: string[] = [];
  for (let i = 0; i < x.length || i < y.length; i++) {
    if (x[i] === ">") return [...shared, ...y.slice(i)].join(".");
    if (y[i] === ">") return [...shared, ...x.slice(i)].join(".");
    shared.push(x[i] === "*" ? y[i]! : x[i]!);
  }
  return shared.join(".");
}

/** The channels that both read lists admit. No entry of the result reaches past an entry of either
 *  list: `a.*` and `a.b.>` share nothing, `a.>` and `a.b` share `a.b`. A malformed entry admits nothing.
 *  `pluginChannelsEnabled` is the space's plugin route, as for {@link channelInAllow}, but it is on unless
 *  the caller says `false`: a chat wildcard then holds no plugin channel, so a caller that doesn't know the
 *  space gets the shorter list. */
export function intersectReadLists(a: readonly string[], b: readonly string[], pluginChannelsEnabled = true): string[] {
  const wellFormed = (name: string) => { try { assertValidChannel(name); return true; } catch { return false; } };
  const shared = new Set<string>();
  for (const x of a.filter(wellFormed))
    for (const y of b.filter(wellFormed)) {
      if (x === y) shared.add(x);
      else if (patternsOverlap(x, y, pluginChannelsEnabled)) shared.add(sharedPattern(x, y));
    }
  const entries = [...shared];
  return entries.filter((entry) => !entries.some((other) => other !== entry && patternCovers(other, entry, pluginChannelsEnabled)));
}

/** Is ACL entry `pattern` within capability list `allow` — covered by SOME single entry? A union of
 *  entries is deliberately NOT considered (`[a.b, a.c]` does not admit `a.*`): per-entry containment
 *  is conservative — it can refuse a technically-covered pattern, never admit an uncovered one —
 *  and keeps the refusal explainable ("name the entry that covers it, or widen the grant"). */
export function patternInAllow(allow: readonly string[], pattern: string, pluginChannelsEnabled = false): boolean {
  return allow.some((a) => patternCovers(a, pattern, pluginChannelsEnabled));
}

/** Does read ACL `allow` admit a durable membership on `channel`? A family must lie inside one entry
 *  ({@link patternInAllow}), so every channel under it is readable; a concrete channel must be covered
 *  ({@link channelInAllow}). */
export function membershipInAllow(allow: readonly string[], channel: string, pluginChannelsEnabled = false): boolean {
  return isChannelFamily(channel) ? patternInAllow(allow, channel, pluginChannelsEnabled) : channelInAllow(allow, channel, pluginChannelsEnabled);
}

// ---- Principal-keyed channel grants ----
//
// A channel keyed on a principal (`<prefix…>.<owner>.<actor>`) costs one token MORE than the flat,
// name-keyed form it replaced, and that re-key is invisible to an operator holding an OLD grant: a
// single-token wildcard (`<prefix>.*`) matched the flat form and matches NOTHING under the keyed
// one. A grant matching nothing is indistinguishable at the broker from a channel with no traffic —
// the stream is mute and the launch that armed it reports success. So the mismatch is named at
// grant/spawn time, where it is still fixable, rather than discovered later as silence.
//
// The question asked is INTERSECTION, not containment: "does this grant match any principal-keyed
// channel at all". Containment would refuse `events.u_a.>` against `events.*.*`, which is the
// owner-wide grant the two-token key exists to make expressible.

/** A WITNESS subject that `pattern` matches and that `channelFor` would really build — or `undefined`
 *  when no such subject exists, i.e. the grant is mute against every principal-keyed channel.
 *
 *  Witness-based ON PURPOSE. The decision could be made by inspecting tokens, but then this function
 *  would hold a SECOND copy of the channel's shape and could drift from the builder silently — the
 *  drift being, once again, invisible. Instead the candidate is handed to `channelFor` (which
 *  validates its own tokens and THROWS on an impossible one, e.g. a literal carrying the `-` that
 *  owner/actor tokens ban) and the verdict is delegated to {@link subjectMatches}, the shipped
 *  matcher the broker's rule is expressed in. The prefix and arity are read off a probe built by
 *  `channelFor` itself, so nothing here names a particular namespace.
 *
 *  Returning the witness rather than a boolean is what makes the refusal explainable: a caller can
 *  show an operator a subject their grant WOULD have covered, or state that none exists.
 *
 *  DEEPER-THAN-PRINCIPAL PATTERNS YIELD NO WITNESS. A grant naming more tokens than the principal key
 *  (a per-session sub-channel, say) matches no principal-keyed channel, so it is reported mute here
 *  like any other. That is the conservative reading and it is deliberate: such a grant is minted by
 *  whatever change starts emitting on those subjects, in that same change. */
export function principalChannelWitness(
  pattern: string,
  channelFor: (principal: { owner: string; actor: string }) => string,
): string | undefined {
  const probe = channelFor({ owner: WITNESS_OWNER, actor: WITNESS_ACTOR });
  const prefix = probe.split(".").slice(0, -2);
  const tokens = pattern.split(".");

  const confirm = (owner: string, actor: string): string | undefined => {
    let witness: string;
    try {
      witness = channelFor({ owner, actor });
    } catch {
      return undefined; // the literal cannot BE an owner/actor, so it names no reachable channel
    }
    return subjectMatches(pattern, witness) ? witness : undefined;
  };

  for (let i = 0; i < prefix.length; i++) {
    if (i >= tokens.length) return undefined; // shorter than the namespace it would have to reach into
    if (tokens[i] === ">") return confirm(WITNESS_OWNER, WITNESS_ACTOR); // fans out over everything below
    if (tokens[i] !== "*" && tokens[i] !== prefix[i]) return undefined; // a different namespace entirely
  }

  const rest = tokens.slice(prefix.length);
  if (rest.length === 1 && rest[0] === ">") return confirm(WITNESS_OWNER, WITNESS_ACTOR);
  // REDUNDANT, AND SAID SO RATHER THAN LEFT TO LOOK LOAD-BEARING. This rejects the wrong arities —
  // one token short (the flat pre-principal form) or one too deep — but `confirm()` below already
  // rejects every one of them by a second route: `channelFor` throws on a token that cannot be an
  // owner or actor, and `subjectMatches` disagrees when the pattern is deeper than the witness.
  // Deleting this line was run as a mutation and the suite stayed green, because no input separates
  // the two mechanisms. It is kept for legibility — the arity is the whole point of the guard and
  // reading it here beats inferring it from what `channelFor` happens to throw on — but nothing
  // below it is protected by it alone, and no cell can be written that would be.
  if (rest.length !== 2) return undefined;
  return confirm(
    rest[0] === "*" ? WITNESS_OWNER : rest[0],
    rest[1] === "*" || rest[1] === ">" ? WITNESS_ACTOR : rest[1],
  );
}

// Two tokens that are valid under any owner/actor grammar this repo enforces ([A-Za-z0-9_]), used
// only to probe shape. They never reach a grant or a wire subject: `principalChannelWitness` returns
// a witness for the CALLER to render, and every caller here renders it into an error string.
const WITNESS_OWNER = "u_witness";
const WITNESS_ACTOR = "witness";

/** Refuse, by name, any `patterns` entry that sits in `channelFor`'s namespace but can never match a
 *  principal-keyed channel in it. Entries OUTSIDE that namespace are not this function's business and
 *  pass untouched — `chat.>` is not a broken event grant, it is a different grant.
 *
 *  Namespace membership is tested LITERALLY (the entry spells the prefix out) rather than by match,
 *  so a deliberately broad grant like `*.>` is left alone: it genuinely covers, and refusing it would
 *  turn a guard against mute streams into a guard against working ones.
 *
 *  Throws rather than filtering. A filtered grant list would launch, and the operator would learn
 *  they had asked for something impossible only from the absence of data.
 *
 *  THE REFUSAL WITNESSES, IT DOES NOT MERELY REFUSE. "invalid grant" would absorb the fact and emit
 *  only a verdict, leaving the operator to re-derive what this function already knew. So the message
 *  reports WHAT WAS SEEN — the grant as written, the arity it actually addresses, and the arity the
 *  keying requires — and only then what to write instead. The difference is an operator fixing it in
 *  ten seconds versus filing a bug against this guard. */
export function assertPrincipalChannelGrants(
  patterns: readonly string[] | undefined,
  channelFor: (principal: { owner: string; actor: string }) => string,
  context: string,
): void {
  if (!patterns?.length) return;
  const probe = channelFor({ owner: WITNESS_OWNER, actor: WITNESS_ACTOR });
  const prefix = probe.split(".").slice(0, -2);
  const live = `${prefix.join(".")}.<owner>.<actor>`;

  for (const pattern of patterns) {
    const inNamespace = prefix.every((seg, i) => pattern.split(".")[i] === seg);
    if (!inNamespace) continue;
    if (principalChannelWitness(pattern, channelFor)) continue;
    // What was actually SEEN, measured off this pattern rather than described in general terms: how
    // many tokens it addresses past the namespace, against the two the keying requires. `>` is
    // reported as a subtree rather than counted, because counting it would state a falsehood — it
    // spans any depth, and when it is refused the reason is never arity.
    const rest = pattern.split(".").slice(prefix.length);
    const seen = rest.includes(">")
      ? `the subtree "${rest.join(".")}" below ${prefix.join(".")}`
      : `${rest.length} token${rest.length === 1 ? "" : "s"} below ${prefix.join(".")}` +
        ` (${rest.map((t) => `"${t}"`).join(", ") || "none"}), and a channel there has exactly 2`;
    throw new Error(
      `${context}: the grant "${pattern}" can never match a channel under "${prefix.join(".")}", so ` +
        `it would publish nowhere. What it addresses: ${seen}. Those channels are keyed on the agent's ` +
        `principal (${live}), and a grant that matches nothing is indistinguishable at the broker ` +
        `from a channel with no traffic — the stream would simply be mute while this launch reported ` +
        `success. Write "${prefix.join(".")}.<owner>.>" for every actor of one owner, "${live}" for ` +
        `one agent, or "${prefix.join(".")}.>" for all of them.`,
    );
  }
}

/** Drop exact duplicates and any subject subsumed by a more-general one — JetStream
 *  rejects a consumer whose `filter_subjects` overlap, so `[team.>, team.backend]`
 *  must collapse to `[team.>]` before binding the chat consumer. A parent and its subtree
 *  (`[review, review.>]`) are disjoint in NATS (`review.>` never matches bare `review`), so
 *  both are kept — that's how a peer subscribes to a channel *and* everything under it. */
export function collapseFilterSubjects(subjects: string[]): string[] {
  const uniq = [...new Set(subjects)];
  return uniq.filter((x) => !uniq.some((y) => y !== x && subjectMatches(y, x)));
}

/** Unicast: `inst.<recipOwner>.<recipActor>.<sndOwner>.<sndActor>` — the recipient principal, then the
 *  sender principal (owner+actor grammar). The 4-token form is deliberate: it lets a native publish grant
 *  forge-lock the sender suffix (`inst.*.*.<myOwner>.<myActor>`), so the daemon needn't re-verify a
 *  payload sender claim. Any slot may be `*` for allow rules (`inst.*.*.<o>.<a>` to send as me;
 *  {@link unicastRecvFilter} for the receive side). */
export function unicastSubject(
  space: string,
  recipOwner: string,
  recipActor: string,
  sndOwner: string,
  sndActor: string,
): string {
  return `${spacePrefix(space)}.inst.${ownerToken(recipOwner)}.${ownerToken(recipActor)}.${ownerToken(sndOwner)}.${ownerToken(sndActor)}`;
}

/** Authority marker in the DM stream. Its two post-inst tokens cannot be a DM's four,
 * and its first token cannot be a principal owner. No recipient's inbox filter matches it. */
export function dmAddressFenceSubject(space: string, owner: string, actor: string, lifecycleUid: string): string {
  return `${spacePrefix(space)}.inst.dm-fence.${lifecycleNameKey(owner, actor, lifecycleUid)}`;
}

/** The receive-side DM filter/grant for a recipient principal: `inst.<owner>.<actor>.>` — every DM
 *  addressed to me, from any sender. (The send side is the 4-token {@link unicastSubject}.) */
export function unicastRecvFilter(space: string, owner: string, actor: string): string {
  return `${spacePrefix(space)}.inst.${ownerToken(owner)}.${ownerToken(actor)}.>`;
}

/** Anycast: `svc.<service>.<owner>.<actor>` — a service (role), tagged with the sender principal.
 *  Subscribers join a queue group so one instance receives. Identity slots accept `*`. */
export function anycastSubject(space: string, service: string, owner: string, actor: string): string {
  return `${spacePrefix(space)}.svc.${routeToken(service)}.${ownerToken(owner)}.${ownerToken(actor)}`;
}

/** The serve-side TASK filter/grant for a role: `svc.<role>.>` — every anycast to the role, from any
 *  sender principal (the sender slot widened from one token to two, so the tail is `.>`). */
export function anycastServeFilter(space: string, service: string): string {
  return `${spacePrefix(space)}.svc.${routeToken(service)}.>`;
}

/** The route token of the anycast TAKE rail: `take.<role>.<owner>.<actor>`. A holder of a role
 *  asks the delivery daemon to record its take of one request it was delivered, before its
 *  connector shows the request (SPEC §8.1). The role rides the subject so the broker confines a take
 *  to the roles a credential holds, as it confines the queue bind; the daemon then checks the role
 *  against the request's own stored subject. */
export const TAKE_ROUTE = "take" as const;

/** The take REQUEST subject for one role and caller principal. A holder's credential may publish
 *  only its own principal's form, and only for the roles it binds: its own and each `role:<r>`
 *  token's (SPEC §13.15). */
export function takeSubject(space: string, role: string, owner: string, actor: string): string {
  return `${spacePrefix(space)}.${TAKE_ROUTE}.${routeToken(role)}.${ownerToken(owner)}.${ownerToken(actor)}`;
}

/** The delivery daemon's serve filter for takes: every role, every caller principal. */
export function takeServeFilter(space: string): string {
  return `${spacePrefix(space)}.${TAKE_ROUTE}.*.*.*`;
}

/** The daemon's reply-PUBLISH grant for takes, bounded to the `.reply.` leaf under a caller's own
 *  request subject, the same shape as `ctl.delivery.*.*.reply.>`. */
export function takeReplyGrant(space: string): string {
  return `${spacePrefix(space)}.${TAKE_ROUTE}.*.*.*.reply.>`;
}

/** Split a take subject into its role and caller principal, or `null` for any other shape. */
export function parseTakeSubject(subject: string): { role: string; owner: string; actor: string; sender: string } | null {
  const parts = subject.split(".");
  if (parts.length !== 6 || parts[0] !== ROOT || parts[2] !== TAKE_ROUTE) return null;
  return { role: parts[3], owner: parts[4], actor: parts[5], sender: `${parts[4]}.${parts[5]}` };
}

/** Control request/reply to a service — since 1d ONLY the delivery daemon (`ctl.delivery` /
 *  `ctl.delivery-admin`); the manager's own control moved to its v0.4 `service` endpoint on the
 *  `ep.*` rails, and the auth plane's rail followed it there (#350).
 *  `ctl.<service>.<owner>.<actor>` — tagged with the
 *  caller principal; anycast via queue group. Identity slots accept `*` (serve side: `ctl.<svc>.*.*`). */
export function controlServiceSubject(space: string, service: string, owner: string, actor: string): string {
  return `${spacePrefix(space)}.ctl.${routeToken(service)}.${ownerToken(owner)}.${ownerToken(actor)}`;
}

/** The delivery service — a control service served by the server-side **delivery daemon** (NOT the
 *  manager), carrying the runtime durable `join` / `leave` / `listMemberships` ops agents call. Agents
 *  publish a request to `ctl.delivery.<agentId>` and receive the reply on `ctl.delivery.<agentId>.…`,
 *  a subtree both sides scope tightly: the agent gets pub on `ctl.delivery.<id>` + sub on
 *  `ctl.delivery.<id>.>`, and the daemon gets sub on `ctl.delivery.*.*` (queue) + pub on
 *  `ctl.delivery.*.*.reply.>` (replies). This keeps the daemon least-privilege — it never needs broad
 *  inbox-publish to answer an agent. */
export const CONTROL_DELIVERY = "delivery" as const;
/** The delivery daemon's PRIVILEGED admin rail (the D5 rail-split): control-plane ops the daemon
 *  EXECUTES for the mesh's renewal/repair owner — credential reload (`reloadCreds`, the class-2
 *  standing-renewal adoption step); the store-identity challenge (`reloadStoreIdentity`,
 *  so a two-root composition is refused before that remint, including a late-binding daemon); the live-eviction executor
 *  rides here next. Cred-enforced
 *  caller set: only the manager's `supervisor` profile holds the request-publish grant (every agent
 *  cred is default-denied — nats-server is the boundary);
 *  the `delivery` cred holds the serve + bounded-reply side. */
export const CONTROL_DELIVERY_ADMIN = "delivery-admin" as const;

// ---- the peer-readable liveness rail (#1577) ----

/** The route token of the PEER-READABLE LIVENESS rail: `live.<plane>.<owner>.<actor>`.
 *
 *  ITS OWN TIER, and the choice is load-bearing in two directions.
 *
 *  NOT `ctl`. Since 1d `ctl.<service>` is ONLY the delivery daemon (`ctl.delivery` /
 *  `ctl.delivery-admin`); the manager's control moved to its v0.4 `service` endpoint. Answering
 *  MANAGER liveness on a `ctl` tier would re-introduce a manager ctl rail by accident — exactly what
 *  that change deleted, and it would arrive spelled like a control rail while carrying none of its
 *  authority, which is the worst of both.
 *
 *  NOT `ep`. The endpoint rails carry the typed command surface with its authz/target grammar and
 *  its capability mints. A presence-only probe must not acquire that reach, and a reader auditing
 *  the ep plane must not have to except one subject from every statement about it.
 *
 *  Its own token means it can be granted, denied, audited and reasoned about as ONE thing: a grep
 *  for `.live.` finds the entire liveness surface. */
export const LIVENESS_ROUTE = "live" as const;

/** The liveness REQUEST subject: `live.<plane>.<owner>.<actor>` — the same four-token shape as a
 *  control service subject, so the caller principal is pinned in the subject exactly as it is
 *  everywhere else and the broker forge-locks the identity slots against the minted grant. A peer
 *  publishes only its own principal's form; the responder subscribes the `*.*` caller form.
 *
 *  THE PLANE RIDES THE SUBJECT, NOT THE PAYLOAD, and that is a permissions decision rather than a
 *  stylistic one: a subject token is what a credential can be scoped to, so a credential can be
 *  granted "may ask about delivery" and nothing else, enforced by the broker. A plane carried in the
 *  body would be invisible to nats-server and gradeable only by the responder — the weaker boundary,
 *  since it would make the responder the only thing standing between a caller and a plane it was
 *  never meant to ask about. */
export function livenessSubject(space: string, plane: string, owner: string, actor: string): string {
  return `${spacePrefix(space)}.${LIVENESS_ROUTE}.${routeToken(plane)}.${ownerToken(owner)}.${ownerToken(actor)}`;
}

/** The SERVE-side filter a responder subscribes for one plane: `live.<plane>.*.*` — every caller
 *  principal, queue-grouped by the responder so a plane with several instances answers a probe once
 *  rather than N times. Held by the plane's own credential and by nothing else: an agent that could
 *  subscribe this could impersonate a responder and answer a peer's probe with a comforting lie. */
export function livenessServeFilter(space: string, plane: string): string {
  return `${spacePrefix(space)}.${LIVENESS_ROUTE}.${routeToken(plane)}.*.*`;
}

/** The responder's reply-PUBLISH grant for one plane, bounded to the `.reply.` leaf beneath a
 *  caller's own request subject — the same shape as the delivery daemon's `ctl.delivery.*.*.reply.>`
 *  and for the same two reasons: the responder can answer any requester without holding broad
 *  inbox-publish, and because the row stops at the leaf it can NOT publish to the request subjects
 *  themselves, so a responder cannot forge a probe that appears to come from a peer. */
export function livenessReplyGrant(space: string, plane: string): string {
  return `${spacePrefix(space)}.${LIVENESS_ROUTE}.${routeToken(plane)}.*.*.reply.>`;
}
// The AUTH service's rail is NO LONGER a `ctl` control service. §13.11 retires the v0 ctl rail in
// full and "MUST NOT be handled"; the auth-admin rows that served on it were spec defects written
// onto a deleted rail, and they are rewritten onto the v0.4 endpoint surface (Cotal #350). The
// generic "retire a lifecycle" op now rides `ep.one.auth.retire-lifecycle.handle.…` — see
// `AUTH_ENDPOINT` / `EP_CMD_RETIRE_LIFECYCLE` in `endpoint-subjects.ts`. No `CONTROL_AUTH_ADMIN`
// token survives: a vocabulary constant is how a retired rail gets re-minted by the next lane.

export function traceSubject(space: string, agentId: string): string {
  return `${spacePrefix(space)}.trace.${token(agentId)}`;
}

/** Wildcard matching every subject within a space. */
export function spaceWildcard(space: string): string {
  return `${spacePrefix(space)}.>`;
}

/** Wildcard matching every chat (multicast) subject in a space — the read surface an
 *  observer is allowed (DM/anycast stay confidential). */
export function chatWildcard(space: string): string {
  return `${chatSubjectPrefix(space)}>`;
}

const MEDIATED_CHAT_SENDER = "via-post";

export function mediatedChatPublishGrant(space: string): string {
  return `${chatSubjectPrefix(space)}${MEDIATED_CHAT_SENDER}.>`;
}

export function mediatedChatSubject(space: string, owner: string, actor: string, channel: string): string {
  if (!isConcreteChannel(channel)) throw new Error("a mediated post requires a concrete channel");
  return `${chatSubjectPrefix(space)}${MEDIATED_CHAT_SENDER}.${principalKey(owner, actor).name}.${assertValidChannel(channel)}`;
}

/** The three peer-message delivery modes (control/trace/presence are not deliveries). */
export type DeliveryMode = "chat" | "anycast" | "unicast";

/** A subject parsed into its routing parts (owner+actor grammar, Shape A). `owner`/`actor` are the
 *  publishing principal's two tokens; `sender` is their canonical dot-form `<owner>.<actor>` (=
 *  {@link principalKey}`.key`), so guards that compare `msg.from.id === parsed.sender` keep working
 *  verbatim once `from.id` carries the principal dot-form. `rest` is the logical channel (CHAT or plugin) or the routed
 *  target/role/service (inst → recipient principal dot-form; svc → role; ctl → service). */
export interface ParsedSubject {
  kind: "chat" | typeof PLUGIN_CHANNEL_ROOT | "evp" | "inst" | "svc" | "ctl";
  owner: string;
  actor: string;
  /** The sender principal in canonical dot-form `<owner>.<actor>`. */
  sender: string;
  /** chat/ext → logical channel (possibly hierarchical); inst → recipient principal `<owner>.<actor>`; svc → role; ctl → service. */
  rest: string;
  /** The broker reserved the publishing subject for the channel delivery service. */
  mediated?: true;
}

/**
 * The single authority on the subject layout — every reader of a wire subject goes through this, so the
 * owner+actor sender positions live in exactly one place (`kind` stays at [2]):
 *   chat.<owner>.<actor>.<channel…>              sender owner[3] actor[4], channel is everything after
 *   ext.<owner>.<actor>.<plugin>.<resource…>    same sender slots, restore `ext.` to the logical channel
 *   inst.<recipOwner>.<recipActor>.<sndOwner>.<sndActor>   sender owner[5] actor[6], recipient = [3].[4]
 *   svc.<role>.<owner>.<actor>                   sender owner[4] actor[5], role = [3]
 *   ctl.<service>.<owner>.<actor>                sender owner[4] actor[5], service = [3]
 * Legacy subjects retain their structural parse. The plugin rail also checks token syntax and
 * requires a literal plugin ID and a resource path. Parsing a subject does not authenticate its sender,
 * authorize the route, or say whether the space uses it.
 */
export function parseSubject(subject: string): ParsedSubject | null {
  const parts = subject.split(".");
  if (parts[0] !== ROOT) return null; // cotal.<space>.<kind>.…
  const kind = parts[2];
  const mk = (kind: ParsedSubject["kind"], owner: string, actor: string, rest: string): ParsedSubject =>
    ({ kind, owner, actor, sender: `${owner}.${actor}`, rest });
  if (kind === "evp") {
    if (parts.length !== 5) return null;
    return mk(kind, parts[3], parts[4], `events.${parts[3]}.${parts[4]}`);
  }
  if (kind === "chat") {
    if (parts.length < 6) return null; // cotal.<space>.chat.<owner>.<actor>.<channel…>
    if (parts[3] === MEDIATED_CHAT_SENDER) {
      const sender = parts[4]!.split("-");
      const channel = parts.slice(5).join(".");
      if (sender.length !== 2 || !isConcreteChannel(channel)) return null;
      try {
        principalKey(sender[0]!, sender[1]!);
        assertValidChannel(channel);
        return { ...mk(kind, sender[0]!, sender[1]!, channel), mediated: true };
      } catch { return null; }
    }
    return mk(kind, parts[3], parts[4], parts.slice(5).join("."));
  }
  if (kind === PLUGIN_CHANNEL_ROOT) {
    const space = parts[1];
    if (parts.length < 7 || !space || space !== token(space)) return null;
    const rest = `${PLUGIN_CHANNEL_ROOT}.${parts.slice(5).join(".")}`;
    try {
      ownerToken(parts[3]);
      ownerToken(parts[4]);
      classifyChannel(rest);
    } catch {
      return null;
    }
    return mk(kind, parts[3], parts[4], rest);
  }
  if (kind === "inst") {
    if (parts.length !== 7) return null; // cotal.<space>.inst.<recipOwner>.<recipActor>.<sndOwner>.<sndActor>
    return mk(kind, parts[5], parts[6], `${parts[3]}.${parts[4]}`);
  }
  if (kind === "svc" || kind === "ctl") {
    if (parts.length !== 6) return null; // cotal.<space>.<kind>.<route>.<owner>.<actor>
    return mk(kind, parts[4], parts[5], parts[3]);
  }
  return null;
}

/**
 * Classify a subject's legacy delivery mode, or `null` for other rails. A thin map over
 * {@link parseSubject}. Plugin channels need a scoped route, not the legacy observer mode.
 */
export function deliveryOf(subject: string): DeliveryMode | null {
  const p = parseSubject(subject);
  if (!p) return null;
  return p.kind === "chat" ? "chat" : p.kind === "svc" ? "anycast" : p.kind === "inst" ? "unicast" : null;
}

/** Name of the KV bucket holding presence for a space. */
export function presenceBucket(space: string): string {
  return `cotal_presence_${token(space)}`;
}

/** The publish subject of one principal's own presence key. Every agent mint carries it; an
 *  operator instrument's never does. */
export function presenceKeySubject(space: string, owner: string, actor: string): string {
  return `$KV.${presenceBucket(space)}.${principalKey(owner, actor).key}`;
}

/** The publish subject of one sleeping agent's presence key (`$KV.cotal_presence_<space>.<owner>.<actor>`),
 *  using `presenceKeySubject`'s strict `owner` and `actor` token checks (`.`/`*`/`>`/`-` refused,
 *  never widened). Because NATS KV writes on a key (puts and key-level delete/purge markers) ride
 *  this `<owner>.<actor>` subject without carrying `lifecycleUid`, broker permissions on it confine
 *  the writer to this one actor key without inspecting KV headers/payloads or binding `lifecycleUid`;
 *  verifying the `asleep` table or current lifecycle head before minting, writing `status: "asleep"`,
 *  and closing/revoking the keeper before wake or handoff belong to the holding Manager and authority. */
export function presenceAsleepKeySubject(space: string, owner: string, actor: string): string {
  return presenceKeySubject(space, owner, actor);
}

const PRESENCE_STATUSES: Record<PresenceStatus, true> = { idle: true, waiting: true, working: true, asleep: true, offline: true };
const AGENT_ENDPOINT_FLAGS: readonly (keyof PresenceAgentEndpoint)[] = ["interrupt", "turn", "images", "usage"];
/** A flag a newer process adds: absent from an older one's record, and a boolean where present. */
const AGENT_ENDPOINT_LATER_FLAGS: readonly (keyof PresenceAgentEndpoint)[] = ["setModel", "sent", "steer", "sessionSteer", "options", "setOption", "nativeControls", "nativeActions",
  "turnNow"];
/** A member a newer process adds that is one word. A reader keeps a word it does not know, as it does
 *  for `attention`, so a newer process never hides its row from an older reader. */
const AGENT_ENDPOINT_LATER_WORDS: readonly (keyof PresenceAgentEndpoint)[] = ["steerReach", "steerAs"];

function presenceRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function presenceOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

/** The presence row shape every reader relies on (SPEC §6). A record whose `card.id` differs from
 *  its KV key, whose `card.name` is blank or has the wrong type, whose `status` has the wrong type,
 *  whose `ts` is not finite, whose printed display fields are present and not strings, whose
 *  `condition` is present and is not an object with a string `code`, whose `prompts` is present
 *  and is not an object with non-negative integer `open` and `seq`, whose `sent` is present and is not
 *  an object with non-negative integer `waiting` and `seq`, or whose `agentEndpoint` is
 *  present and is not an object with boolean `interrupt`, `turn`, `images` and `usage` and, where
 *  present, a boolean `setModel` and `sent`, is not a row. `card.id` must be
 *  a non-empty string and equal the key it was read under: the key is the identity the write grant
 *  proves, and an empty id matches no key. `card.name` must be a non-blank string: a blank name
 *  cannot identify the participant a refusal prints. */
export function isPresenceRow(value: unknown, key: string): value is Presence {
  return presenceRowProblem(value, key) === undefined;
}

/** The status token of an invalid row, when the status is the field the reader rejects. */
export function unknownPresenceStatus(value: unknown, key: string): string | undefined {
  if (presenceRowProblem(value, key) !== "status" || !presenceRecord(value)) return undefined;
  return typeof value.status === "string" ? value.status : undefined;
}

function presenceRowProblem(value: unknown, key: string): string | undefined {
  if (!presenceRecord(value)) return "row";
  if (!presenceRecord(value.card)) return "card";
  const card = value.card;
  if (typeof card.id !== "string" || card.id.length === 0 || card.id !== key) return "card.id";
  if (typeof card.name !== "string" || card.name.trim().length === 0) return "card.name";
  if (!presenceOptionalString(card.role)) return "card.role";
  if (typeof value.status !== "string" || !Object.hasOwn(PRESENCE_STATUSES, value.status)) return "status";
  if (typeof value.ts !== "number" || !Number.isFinite(value.ts)) return "ts";
  if (!presenceOptionalString(value.activity)) return "activity";
  if (!presenceOptionalString(value.attention)) return "attention";
  if (value.condition !== undefined) {
    if (!presenceRecord(value.condition)) return "condition";
    if (typeof value.condition.code !== "string") return "condition.code";
  }
  if (value.prompts !== undefined) {
    if (!presenceRecord(value.prompts)) return "prompts";
    for (const k of ["open", "seq"] as const)
      if (!Number.isSafeInteger(value.prompts[k]) || (value.prompts[k] as number) < 0) return `prompts.${k}`;
  }
  if (value.options !== undefined) {
    if (!presenceRecord(value.options)) return "options";
    if (!Number.isSafeInteger(value.options.seq) || (value.options.seq as number) < 0) return "options.seq";
  }
  if (value.nativeControls !== undefined) {
    if (!presenceRecord(value.nativeControls)) return "nativeControls";
    if (!Number.isSafeInteger(value.nativeControls.seq) || (value.nativeControls.seq as number) < 0) return "nativeControls.seq";
  }
  if (value.sent !== undefined) {
    if (!presenceRecord(value.sent)) return "sent";
    for (const k of ["waiting", "seq"] as const)
      if (!Number.isSafeInteger(value.sent[k]) || (value.sent[k] as number) < 0) return `sent.${k}`;
  }
  if (value.agentEndpoint !== undefined) {
    if (!presenceRecord(value.agentEndpoint)) return "agentEndpoint";
    for (const k of AGENT_ENDPOINT_FLAGS) if (typeof value.agentEndpoint[k] !== "boolean") return `agentEndpoint.${k}`;
    for (const k of AGENT_ENDPOINT_LATER_FLAGS)
      if (value.agentEndpoint[k] !== undefined && typeof value.agentEndpoint[k] !== "boolean") return `agentEndpoint.${k}`;
    for (const k of AGENT_ENDPOINT_LATER_WORDS)
      if (value.agentEndpoint[k] !== undefined && typeof value.agentEndpoint[k] !== "string") return `agentEndpoint.${k}`;
  }
  return undefined;
}

/** Enforce the same wire shape as {@link isPresenceRow}, naming the invalid field without
 *  coercing it or including its value. Writers call this before changing their local state. */
export function assertPresenceRow(value: unknown, key: string): asserts value is Presence {
  const field = presenceRowProblem(value, key);
  if (field !== undefined) throw new TypeError(`invalid presence ${field}`);
}

/** Name of the KV bucket holding the channel registry (config) for a space — sibling of
 *  the presence bucket. Key = the concrete channel token (`review`, `team.backend`). */
export function channelBucket(space: string): string {
  return `cotal_channels_${token(space)}`;
}

/** Display label history is held separately from channel settings. */
export const displayLabelBucket = (space: string): string => `cotal_display_labels_${space}`;
export const displayLabelStream = (space: string): string => `KV_${displayLabelBucket(space)}`;
export const DISPLAY_LABEL_KEY_PREFIX = "channel.";

/** Reserved registry key for the space-wide channel defaults. `=` is a valid KV-key
 *  character (`/^[-/=.\w]+$/`) but one `token()` can never produce (it maps every char
 *  outside `[A-Za-z0-9_-]` to `_`), so this key can never collide with a real channel. */
export const CHANNEL_DEFAULTS_KEY = "=defaults";

/** Name of the KV bucket holding the durable-membership registry (Plane-3) for a space — a
 *  privileged-write sibling of the channels/presence buckets. One record per (concrete channel,
 *  owner) under {@link memberKey}; the source of truth for `channelMembers()` and the fan-out's
 *  member list, moved off JetStream consumer topology (which core-sub joins don't create). */
export function membersBucket(space: string): string {
  return `cotal_members_${token(space)}`;
}

/** KV key for one membership record: `<channel>/<principal>.<lifecycleUid>`, where the tail is the
 *  member's lifecycle-scoped dot-form ({@link lifecycleSubjectKey}, SPEC §13.1: membership rows are
 *  lifecycle-keyed, so a same-alias successor starts unjoined and inherits no cursors — the
 *  join/leave cursors ride this row). The channel is a valid concrete channel or a family
 *  ({@link isChannelFamily}); anything else throws. A family's final `>` is stored as `=`
 *  (`review.=/…`): a raw `>` in this key would be a wildcard in every grant and purge built from it,
 *  reaching every member row. `=` never occurs in a channel segment (`[A-Za-z0-9_-]`), so the two forms
 *  cannot collide. The channel is `/`-free and the tail is `[A-Za-z0-9_.]`, so the single `/`
 *  separates them unambiguously — both halves recover via {@link parseMemberKey}. `/`, `.`, `=` and
 *  `[A-Za-z0-9_-]` are all legal KV-key chars (`/^[-/=.\w]+$/`). */
export function memberKey(channel: string, principal: string, lifecycleUid: string): string {
  const family = isChannelFamily(channel);
  if (!family && !isConcreteChannel(assertValidChannel(channel)))
    throw new Error(`member key: "${channel}" must be a concrete channel or a family such as review.>`);
  return `${family ? `${channel.slice(0, -1)}=` : channel}/${principal}.${assertLifecycleToken(lifecycleUid)}`;
}

/** Inverse of {@link memberKey}: split a member key back into `{ channel, principal, lifecycleUid }`,
 *  or `null` if it isn't one (no `/`, an `=` anywhere but a whole last channel segment, or the tail
 *  is not a lifecycle-scoped dot-form). Splits on the single `/`, decodes a final `=` back to `>`,
 *  then peels the trailing `.<uid>` token — owner/actor tokens are dot-free, so the last dot separates
 *  the uid unambiguously. */
export function parseMemberKey(key: string): { channel: string; principal: string; lifecycleUid: string } | null {
  const i = key.indexOf("/");
  if (i <= 0 || i >= key.length - 1) return null;
  let channel = key.slice(0, i);
  const eq = channel.indexOf("=");
  if (eq !== -1) {
    if (eq !== channel.length - 1 || !channel.endsWith(".=")) return null;
    channel = `${channel.slice(0, -1)}>`;
  }
  const tail = key.slice(i + 1);
  const dot = tail.lastIndexOf(".");
  if (dot <= 0 || dot >= tail.length - 1) return null;
  const principal = tail.slice(0, dot);
  const uid = tail.slice(dot + 1);
  if (!LIFECYCLE_TOKEN.test(uid) || parsePrincipalKey(principal) === null) return null;
  return { channel, principal, lifecycleUid: uid };
}

/** Name of the KV bucket holding the durable read-ACL registry (Plane-3) for a space — a
 *  privileged-write sibling of the members/channels buckets. One record per OWNER (key = owner id),
 *  holding that owner's current read ACL (`allowSubscribe`). The delivery daemon's trusted reader
 *  re-authorizes every durable entry against this — moved off the manager's in-memory ledger so a
 *  stateless, server-side daemon re-reads it on boot (fixes the restart-fragility nak-loop). It is
 *  ALSO what the daemon validates a runtime durable-join against (channel ∈ the owner's ACL). */
export function aclBucket(space: string): string {
  return `cotal_acl_${token(space)}`;
}

/** KV key for one lifecycle's read-ACL record: `<owner>.<actor>.<lifecycleUid>` (SPEC §13.1: ACL rows
 *  are lifecycle-keyed, so the deprovisioner's exact-key delete grant can never name a same-alias
 *  successor's row). The dot-form is a legal KV key (`/^[-/=.\w]+$/`); pass it through UNCHANGED — do
 *  NOT run it through `token()`, which rewrites `.`→`_` and would alias distinct principals onto one
 *  key. Alias-level lookups that hold no uid enumerate `aclAliasFilter` and REFUSE ambiguity. */
export function aclKey(principal: string, lifecycleUid: string): string {
  return `${principal}.${assertLifecycleToken(lifecycleUid)}`;
}

/** KV key filter matching every lifecycle row of one alias: `<owner>.<actor>.*`. For the bounded
 *  alias-level enumeration (join authz, deprovision-by-alias refusal): AT MOST ONE live row per alias
 *  is the §13.1 invariant, and a reader that finds two MUST fail loud, never take first-match. */
export function aclAliasFilter(principal: string): string {
  return `${principal}.*`;
}

// ---- Authoritative channel membership (broker CONNZ → derived feed) ----
//
// The graph view needs "who is subscribed to each channel" — incl. silent readers and `live` channels
// that keep no enumerable roster. That truth lives in the broker's connection view (CONNZ), a
// system-account service. A privileged daemon reads it on a scoped `$SYS` cred and publishes a derived,
// non-`$SYS` feed in the data account; the web app consumes that. See graph-membership-connz.md.

/** Name of the KV bucket holding the derived channel-membership feed for a space (data-account, derived
 *  from CONNZ ∪ the members registry). One entry per AGENT (key = the agent nkey / `card.id`); value is a
 *  {@link import("./types.js").ChannelMembership}. Per-agent keying (not per-channel) keeps keys dot-free
 *  and each value tiny — cap-safe under `max_payload`. Privileged-write (the `membership-rw` cred), read
 *  by the admin/observer dashboard only (exposing the silent-reader set is a trust shift). */
export function membershipBucket(space: string): string {
  return `cotal_membership_${token(space)}`;
}

/** KV key for one agent's membership-feed record: the agent's owner+actor dot-form (`<owner>.<actor>` =
 *  {@link principalKey}`.key`) — one record per agent (owner+actor), keyed like acl/members. Pass the
 *  dot-form through UNCHANGED — do NOT run it through `token()` (which rewrites `.`→`_` and would alias
 *  distinct principals). Both feed sources (the CONNZ live side and the durable members side) must
 *  resolve to this same dot-form so the union does not double-key one agent. */
export function membershipKey(principal: string): string {
  return principal;
}

/** Reserved membership-bucket key for the feed's freshness heartbeat — the daemon re-stamps it every
 *  successful poll (even when no membership changed), so the dashboard can tell "feed is live" from "feed
 *  is stale/dead" WITHOUT the per-agent diff-before-put suppressing the signal. `=` is a valid KV-key char
 *  that `token()` can never emit, so it can never collide with an agent nkey (same trick as
 *  {@link CHANNEL_DEFAULTS_KEY}). */
export const MEMBERSHIP_FEED_KEY = "=feed";

/** The scoped client inbox prefix the membership observer connects under, so its `$SYS` request/reply
 *  replies land on a subject its (least-privilege) cred is allowed to subscribe (`<prefix>.>`) — never
 *  the global `_INBOX.>`. A constant so the cred's `sub.allow` and the connection's `inboxPrefix` can't
 *  drift. */
export const MEMBERSHIP_INBOX_PREFIX = "_INBOX.cotal-membership";

/** The account-scoped CONNZ request subject (`$SYS.REQ.ACCOUNT.<accountID>.CONNZ`, nats-server
 *  `events.go` `accDirectReqSubj`). `accountID` is the DATA account's public key. The request **fans
 *  out** — every server replies for its local conns — so the caller paginates per-server and unions by
 *  nkey. Account-scoped (over server-wide `$SYS.REQ.SERVER.PING.CONNZ`) keeps the cred to one account. */
export function connzRequestSubject(accountId: string): string {
  return `$SYS.REQ.ACCOUNT.${accountId}.CONNZ`;
}

/** The account-census credential and reader share an account-qualified reply namespace. */
export function accountCensusInboxPrefix(accountId: string): string {
  const canonical = fromPublic(accountId).getPublicKey();
  if (canonical !== accountId || !canonical.startsWith("A")) throw new Error("account census requires one account public key");
  return `_INBOX.cotal-account-census.${accountId}`;
}

/** Account connection-lifecycle event subjects (`$SYS.ACCOUNT.<accountID>.CONNECT|DISCONNECT`). The
 *  observer subscribes these as **re-poll triggers** only — there is no SUB/UNSUB event, so the periodic
 *  CONNZ poll is the primary signal (these just shorten join/leave-the-mesh latency). Pinned to the one
 *  account id, never `$SYS.ACCOUNT.*` (every tenant's events the moment two spaces share a broker). */
export function accountConnectSubject(accountId: string): string {
  return `$SYS.ACCOUNT.${accountId}.CONNECT`;
}
export function accountDisconnectSubject(accountId: string): string {
  return `$SYS.ACCOUNT.${accountId}.DISCONNECT`;
}

/** The per-server client-KICK request subject (`$SYS.REQ.SERVER.<serverID>.KICK`, nats-server
 *  `events.go` `clientKickReqSubj`). Payload `{cid}` → the server disconnects that live client by
 *  connection id. PER-SERVER: `serverID` MUST come from the SAME CONNZ reply that yielded the cid
 *  (KICK is not fan-out; a cid is only meaningful on its own server). System-account only. There is
 *  no per-cid success ack — the caller re-scans CONNZ to confirm the connection is gone. This is the
 *  kill-live half of revocation; it is ALWAYS paired with a deny-new (ledger revoke / cred expiry /
 *  signer strip / ACL removal), since a kicked client reconnects with a fresh cid until its cred dies. */
export function serverKickSubject(serverId: string): string {
  return `$SYS.REQ.SERVER.${serverId}.KICK`;
}

/** Extract the channel pattern from a live chat SUBSCRIPTION subject in this space, or `null` if it
 *  isn't one. A subscription's sender slots are `*` (an agent's `sub.allow` is `chat.*.*.<channel>`), so
 *  the channel portion (wildcards preserved, e.g. `team.>`) is everything after the two identity tokens.
 *  This is the ALLOWLIST the membership daemon uses to turn a connection's subscription list into its
 *  channel-subscription set — matched against the chat grammar (not a denylist of known plumbing, which
 *  rots when a new plumbing subject is added). Drops `_INBOX`, JetStream API, other-space, and non-chat
 *  subjects. The whole-chat god-view (`chat.*.*.>` → rest `">"`) IS returned here; the SHORT-wildcard
 *  taps (`chat.>`, `chat.*.>`) fail the ≥6-token arity and return `null` — the caller's god-tap detector
 *  must surface those as reads-all separately (a length-checking parse must not let them vanish).
 *
 *  COUPLING (mitnick): both this extraction AND the membership daemon's god-tap detection ride
 *  {@link parseSubject}'s owner+actor chat layout (channel after [4]). A future grammar reorder would move
 *  where the channel portion begins and silently break both — revisit this + the daemon's exclusion
 *  (and their tests) together. */
export function channelFromChatSubscription(space: string, subject: string): string | null {
  if (!subject.startsWith(chatSubjectPrefix(space))) return null;
  const p = parseSubject(subject);
  return p && p.kind === "chat" ? p.rest : null;
}

/** Name of the KV bucket holding the delivery daemon's single-flight lease + readiness signal for a
 *  space. One key per shard ({@link leaseKey}); writable only by the `delivery` cred, world-readable
 *  (an agent reads it for the non-gating delivery-health surface). The bucket holds ONLY lease keys,
 *  so a bucket-level TTL (`max_age`) cleanly expires a crashed holder's lease. (Per-key KV TTL via
 *  `Nats-TTL`/marker TTL is also available on this stack — `@nats-io/kv` 3.4 + server 2.14 — so the
 *  bucket-level TTL is a deliberate simplicity choice for a one-purpose bucket, not a capability gap.) */
export function deliveryBucket(space: string): string {
  return `cotal_delivery_${token(space)}`;
}

/** Name of the KV bucket holding the delivery daemon's anycast request records: one row per role
 *  request that a holder took or its sender cancelled (SPEC §8.1). Only the `delivery` cred reads or
 *  writes it; agents learn a request's status through the daemon. */
export function anycastBucket(space: string): string {
  return `cotal_anycast_${token(space)}`;
}

/** KV key for one shard's delivery lease/readiness (N=1 → `lease.0`). */
export function leaseKey(shardIndex: number): string {
  return `lease.${shardIndex}`;
}

/** Name of the KV bucket holding the per-space MANAGER liveness leases — ONE KEY PER LOGICAL MANAGER
 *  INSTANCE ({@link managerLeaseKey}), each the live-liveness marker of one manager instance in the
 *  space (two managers = two workspace roots = two instance ids = two keys, so they coexist).
 *  Bucket-level TTL (max_age = LEASE_TTL_MS) auto-expires a crashed instance's key so a replacement
 *  can re-acquire. */
export function managerBucket(space: string): string {
  return `cotal_manager_${token(space)}`;
}

/** Name of the per-space **Object Store bucket** holding artifact bytes (SPEC §5's `artifact` part).
 *
 *  Its backing stream is `OBJ_<bucket>` over `$O.<bucket>.C.>` (chunks) and `$O.<bucket>.M.>`
 *  (metadata) — a grammar owned by the Object Store, so it sits **outside** the `cotal.<space>.>`
 *  subject tree while staying **inside** the per-space account. Account isolation therefore holds,
 *  but the space's own subject audit cannot see it: it has to be enumerated by NAME everywhere a
 *  space's resources are listed, never swept by prefix. {@link objectStoreStream} is that name. */
export function artifactBucket(space: string): string {
  return `cotal_artifacts_${token(space)}`;
}

/** The artifact attachment index: `<channel>.<digestToken>` rows, plus `=d.<digestToken>.<channel>`
 *  digest-index rows. Written only by the delivery daemon's artifacts service. */
export function artifactAttachBucket(space: string): string {
  return `cotal_artattach_${token(space)}`;
}

/** The artifact possession rows: `<digestToken>.<owner>.<actor>.<lifecycleUid>`. */
export function artifactPossessBucket(space: string): string {
  return `cotal_artpossess_${token(space)}`;
}

/** The artifact commit reservations: `<digestToken>.<owner>.<actor>.<lifecycleUid>`. */
export function artifactReserveBucket(space: string): string {
  return `cotal_artreserve_${token(space)}`;
}

/** Name of one manager instance's **transfer bucket**: the Object Store a carried resume transcript
 *  travels through to that instance (docs/design/resume-transfer.md). One bucket per receiving
 *  instance, because a grant matches whole subject tokens and nothing inside one bucket carries the
 *  target in a whole token: the stream name is the only place the read partition can live. Like
 *  {@link artifactBucket} it sits outside `cotal.<space>.>`, so it is enumerated by name. */
export function transferBucket(space: string, instanceId: string): string {
  return `cotal_xfer_${token(space)}_${token(instanceId)}`;
}

/** Whether `stream` backs one of `space`'s transfer buckets. Instance ids are `[a-z0-9]` lifecycle
 *  tokens, so another space whose token extends this one with `_` never matches. */
export function isTransferStream(space: string, stream: string): boolean {
  const prefix = objectStoreStream(`cotal_xfer_${token(space)}_`);
  return stream.startsWith(prefix) && /^[a-z0-9]+$/.test(stream.slice(prefix.length));
}

/** The JetStream stream backing an Object Store bucket. The `OBJ_` prefix is the Object Store's own
 *  convention, not Cotal's — measured against `@nats-io/obj` 3.4.0 rather than assumed, because this
 *  name is what every stream inventory, teardown list and backup check matches on. */
export function objectStoreStream(bucket: string): string {
  return `OBJ_${bucket}`;
}
/** The lease-key PREFIX token in {@link managerBucket}. The demoted per-instance key is
 *  `${MANAGER_LEASE_KEY}.<instanceId>` ({@link managerLeaseKey}); this bare prefix is no longer written
 *  on its own (it stays exported as the grant/subtree anchor `${MANAGER_LEASE_KEY}.*`). */
export const MANAGER_LEASE_KEY = "lease";
/** The per-logical-instance liveness key in {@link managerBucket}. `instanceId` is a single lifecycle-uid
 *  token (lowercase alnum, no dots/wildcards), so it is a safe trailing subject token under `lease.*`. */
export function managerLeaseKey(instanceId: string): string {
  return `${MANAGER_LEASE_KEY}.${instanceId}`;
}

/** The per-SPACE daemon-credential renewal lease in {@link managerBucket} (#1634). Store identity
 *  alone cannot pick one renewal owner: `sameSecretStoreIdentity` is pure equality, carrying no
 *  holder and no tiebreak, so N managers sharing one store (a shared root, or one injected
 *  coordinate on both) all satisfy it at once and all remint. Whoever holds this one key remints;
 *  everyone else serves the space and skips it. Bucket TTL expires a crashed holder's key so a
 *  survivor takes over. Deliberately OUTSIDE the `lease.*` subtree, which is per-instance liveness:
 *  a manager's own-lease-only grant must not reach this one. */
export const MANAGER_RENEWAL_LEASE_KEY = "renewal";

/** Deterministic FNV-1a (32-bit) hash of `key` into `[0, n)` — stable across processes/restarts, so a
 *  shard assignment never moves under a running daemon. The Plane-3 partition seam (sharding):
 *  **N=1 is the only operating mode shipped** (`shards > 1` is hard-rejected at the daemon entrypoint)
 *  because a hash partition is not expressible as a NATS `sub.allow`/durable filter under the flat chat
 *  grammar — see core-sub-fabric.md. Present so the N>1 follow-up (with a channel-prefix grammar) is a
 *  small diff. */
export function partition(n: number, key: string): number {
  if (n <= 1) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % n;
}

// ---- JetStream streams (the durable backing for the three delivery modes) ----

/** Stream capturing `inst.>` — per-instance direct-message inboxes. */
export function dmStream(space: string): string {
  return `DM_${token(space)}`;
}

/** Stream capturing `svc.>` — anycast work queue. */
export function taskStream(space: string): string {
  return `TASK_${token(space)}`;
}

// ---- Plane-3 (durable backstop, SPEC §8) — two per-space streams ----
//
// `dinbox.<owner>` is the MIXED pre-auth store (fan-out target): the agent holds NO grant on
// {@link inboxStream} and the trusted reader (the delivery daemon) is its only consumer. `dlv.<owner>` is the
// per-member POST-auth handoff: the reader transfers each re-authorized copy here and the agent binds
// {@link dlvDurable} bind-only and acks it via native JetStream (§8 "an equivalent per-member
// at-least-once mechanism with the same ack semantics"). `dlv` carries channel messages only, so the
// receiver derives `kind=channel` from the delivery path — no payload/header kind (SPEC §4).

/** Stream capturing `dinbox.>` — the per-owner mixed durable inbox (fan-out target; agent unreadable). */
export function inboxStream(space: string): string {
  return `INBOX_${token(space)}`;
}

/** Stream capturing `dlv.>` — the per-member post-auth delivery store (agent binds + acks). */
export function dlvStream(space: string): string {
  return `DLV_${token(space)}`;
}

/** Subject of a lifecycle's mixed durable inbox: `cotal.<space>.dinbox.<owner>.<actor>.<lifecycleUid>`
 *  (one per LIFECYCLE, SPEC §13.1: the fan-out delivers a per-member copy addressed to the member
 *  row's recorded lifecycle, so a same-alias successor inherits no pending entries). Identity slots
 *  accept `*` for the daemon's fan-out write grant (`dinbox.*.*.*`). */
export function dinboxSubject(space: string, owner: string, actor: string, lifecycleUid: string): string {
  return `${spacePrefix(space)}.dinbox.${ownerToken(owner)}.${ownerToken(actor)}.${assertLifecycleToken(lifecycleUid)}`;
}

/** Subject of a lifecycle's post-auth delivery: `cotal.<space>.dlv.<owner>.<actor>.<lifecycleUid>`. */
export function dlvSubject(space: string, owner: string, actor: string, lifecycleUid: string): string {
  return `${spacePrefix(space)}.dlv.${ownerToken(owner)}.${ownerToken(actor)}.${assertLifecycleToken(lifecycleUid)}`;
}

/** Parse the lifecycle-scoped principal out of a mixed-inbox subject
 *  `cotal.<space>.dinbox.<owner>.<actor>.<lifecycleUid>`, or null. The trusted reader is a SINGLE
 *  consumer over `dinbox.>` (all principals), so it recovers the per-message owner+actor+lifecycle
 *  from the subject (split only — the broker forge-locked the slots at write). A 5-segment pre-cut
 *  subject parses to null and the reader refuses it loudly rather than delivering unattributed. */
export function parseDinboxPrincipal(subject: string): { owner: string; actor: string; lifecycleUid: string } | null {
  const parts = subject.split(".");
  // cotal.<space>.dinbox.<owner>.<actor>.<lifecycleUid>
  return parts.length === 6 && parts[0] === ROOT && parts[2] === "dinbox" && LIFECYCLE_TOKEN.test(parts[5])
    ? { owner: parts[3], actor: parts[4], lifecycleUid: parts[5] }
    : null;
}

/** A lifecycle's bind-only per-member consumer on {@link dlvStream} (filter
 *  `dlv.<owner>.<actor>.<lifecycleUid>`). The durable NAME is the lifecycle-scoped dash-form
 *  (`dlv_<owner>-<actor>-<lifecycleUid>`, SPEC §13.1/§8): the UID in the NAME is what lets the
 *  deprovisioner be target-pinned by exact name, so a stale teardown credential structurally cannot
 *  reach a same-alias successor's consumer. */
export function dlvDurable(owner: string, actor: string, lifecycleUid: string): string {
  return `dlv_${lifecycleNameKey(owner, actor, lifecycleUid)}`;
}

/** The single privileged fan-out consumer on the CHAT stream (delivery-daemon-pumped; routing, not
 *  auth). N=1 keeps this exact name (see {@link fanoutDurable}). */
export const FANOUT_DURABLE = "fanout" as const;

/** The single privileged trusted-reader consumer on {@link inboxStream} (filter `dinbox.>`,
 *  delivery-daemon-pumped). It re-authorizes each entry and transfers the authorized copy to
 *  `dlv.<owner>`. N=1 keeps this exact name (see {@link readerDurable}). */
export const INBOX_READER_DURABLE = "reader" as const;

/** Per-shard fan-out durable name (the sharding seam). N=1 (`shards <= 1`) keeps the exact legacy
 *  name `fanout` so a running space's existing durable + ack cursor carry over; N>1 (deferred until
 *  the channel-prefix grammar) → `fanout_<i>`. */
export function fanoutDurable(shard = 0, shards = 1): string {
  return shards <= 1 ? FANOUT_DURABLE : `${FANOUT_DURABLE}_${shard}`;
}

/** Per-shard trusted-reader durable name (the sharding seam). N=1 keeps `reader`; N>1 → `reader_<i>`. */
export function readerDurable(shard = 0, shards = 1): string {
  return shards <= 1 ? INBOX_READER_DURABLE : `${INBOX_READER_DURABLE}_${shard}`;
}

/** Name of the REMOVED per-instance chat live-tail durable. Retained only as the canonical name the
 *  read-ACL conformance test asserts an agent can NOT create — it has no live callers, the live read is
 *  now a native core subscription. Principal name-form (`chat_<owner>-<actor>`) for namespace consistency. */
export function chatDurable(owner: string, actor: string): string {
  return `chat_${principalKey(owner, actor).name}`;
}

/** Consumer name for a lifecycle's short-lived chat **history** reads (join-backfill, focus-recall,
 *  drop-marker). A single per-lifecycle name in the lifecycle-scoped dash-form
 *  (`chathist_<owner>-<actor>-<lifecycleUid>`, SPEC §13.1) so its create/info/fetch/delete grants
 *  name-scope to that lifecycle — a peer or a same-alias successor can never bind it — while the
 *  per-read single `filter_subject` is what the create-time ACL pins to `allowSubscribe`. */
export function chatHistDurable(owner: string, actor: string, lifecycleUid: string): string {
  return `chathist_${lifecycleNameKey(owner, actor, lifecycleUid)}`;
}

/** How many history reads one connection runs at once on one stream, and so how many reader
 *  consumer names its credential may delete there. A read past this many waits for a free name. */
export const HISTORY_READERS = 8;

/** Consumer name a connection's `channelHistory` / `multiChannelHistory` / `dmHistory` read uses:
 *  `hist_<readerId>_<slot>`, slot in `[0, HISTORY_READERS)`. The observer and admin profiles hold an
 *  exact-name `CONSUMER.DELETE` for these names and for no other consumer on the stream (#4123), so
 *  the reader id must name one authenticated connection. A static credential's is its nkey, which
 *  its holder proves by signing; an auth-callout connection's is {@link calloutReaderId}. It must be
 *  one name token. Injective: the slot is the digit after the last `_`. */
export function historyReaderConsumer(readerId: string, slot: number): string {
  if (typeof readerId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(readerId))
    throw new Error(`history reader id ${JSON.stringify(readerId)} must match [A-Za-z0-9_-]{1,120}`);
  if (!Number.isInteger(slot) || slot < 0 || slot >= HISTORY_READERS)
    throw new Error(`history reader slot must be an integer in [0, ${HISTORY_READERS}), received ${slot}`);
  return `hist_${readerId}_${slot}`;
}

/** The history-reader id of a connection the auth callout admitted: `<serverId>_<clientId>`, the
 *  admitting server's id and the client id that server assigned the connection. The callout reads
 *  both from its request and the client reads both from the server's INFO, and the client chooses
 *  neither. The callout's connId is the inbox nonce the client picked, so keying reader deletes on it
 *  would let one connection claim another's readers by naming the same nonce. A reconnect is a new
 *  connection and so gets a new id. */
export function calloutReaderId(serverId: string, clientId: number): string {
  if (typeof serverId !== "string" || !/^N[A-Z2-7]{55}$/.test(serverId))
    throw new Error(`history reader server id ${JSON.stringify(serverId)} is not a server public key`);
  if (!Number.isSafeInteger(clientId) || clientId < 1)
    throw new Error(`history reader client id must be a positive integer, received ${JSON.stringify(clientId)}`);
  return `${serverId}_${clientId}`;
}

/** Durable consumer name for a lifecycle's private DM inbox — the lifecycle-scoped dash-form
 *  (`dm_<owner>-<actor>-<lifecycleUid>`, SPEC §13.1). The DM SUBJECTS (`inst.>`) keep the alias
 *  grammar; the backing consumer is lifecycle-keyed and starts at the activation frontier
 *  ({@link import("./streams.js").dmDurableConfig}), so a successor inherits no predecessor DMs. */
export function dmDurable(owner: string, actor: string, lifecycleUid: string): string {
  return `dm_${lifecycleNameKey(owner, actor, lifecycleUid)}`;
}

/** Durable consumer name (shared across instances of a role) for the task queue. */
export function taskDurable(service: string): string {
  return `svc_${assertValidRole(service)}`;
}
