/** A mesh agent's outgoing messages: channel sends and their receipt, role anycasts and their
 *  status and cancel, DMs with peer resolution, and the reply correlation that stamps each one and
 *  remembers who asked what. The mesh agent keeps one forwarder per public member. */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  normalizeMentions, parsePrincipalKey, principalKey, assertLifecycleToken,
  isConcreteChannel,
  resolvePeer as resolvePeerInRoster,
  shownPeerName,
  type AnycastStatus,
  type ArtifactsShareRecipient,
  type ChannelAccess,
  assertValidRole,
  type Part,
  type Presence,
  type CotalMessage,
} from "@cotal-ai/core";
import { attributionSafe } from "./framing.js";
import type { MeshAgentOptions } from "./agent-support.js";
import type { InboxItem } from "./agent-inbox.js";
import type { Correlation, MeshAgent } from "./agent.js";
import type { LogicPort } from "./agent-port.js";
import { hasPluginRoot, ROUTING_UNKNOWN } from "./agent-channels.js";
import { channelAccessNotice, defaultPostChannel, outsideChannelAccess, PostRefused } from "./channel-access.js";

/** How many unanswered directed messages, asked questions, and DM or anycast senders one session
 *  remembers for reply correlation. */
export const MAX_CORRELATIONS = 1024;
const MAX_REPLY_EXCERPT = 120;
/** Which of the peer's messages a DM answers: the one `replyTo` names, none with `newConversation`,
 *  else see {@link AgentMessaging.answering}. */
export interface DmOptions { replyTo?: string; newConversation?: boolean }
/** A copy of an excerpt that holds only its own text. V8 keeps a slice as a view of the whole message
 *  and an appended string as a chain of its parts. UTF-16 keeps half a surrogate pair as it is. */
const ownCopy = (excerpt: string): string => Buffer.from(excerpt, "utf16le").toString("utf16le");
/** How many present names a DM miss lists before it starts counting them instead. */
const NAMED_SIMILAR = 5;

/** Why a roster whose read failed cannot support an absence verdict (#1229). The roster, the
 *  orientation card and the mention and DM refusals all print this clause, so none of them can word
 *  one failure differently. */
export function presenceReadCondition(failure: Error): string {
  return `the presence read failed (${failure.message})`;
}

/** Names already known that differ from `channel` by one insertion, deletion, or substitution. */
export function closeChannelNames(channel: string, known: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of known) {
    if (name !== channel && editDistanceAtMostOne(channel, name)) out.push(name);
  }
  out.sort((a, b) => a.localeCompare(b));
  return out.slice(0, 3);
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  const da = a.length - b.length;
  if (da > 1 || da < -1) return false;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return true;
}

/** What {@link AgentMessaging} reads from the MeshAgent. Every entry is read at use, so a field the handler
 *  assigns after construction is always current, and a handler method a suite replaces is the one that runs. */
export interface AgentMessagingDeps {
  addressAuthority?: () => MeshAgentOptions["ownDmAddress"];
  config: () => MeshAgent["config"];
  /** The agent logic's port: every mesh read and write goes through it. */
  port: () => LogicPort;
  id: () => MeshAgent["id"];
  readRoster: (...args: Parameters<MeshAgent["readRoster"]>) => ReturnType<MeshAgent["readRoster"]>;
  requireConnected: (...args: Parameters<MeshAgent["requireConnected"]>) => ReturnType<MeshAgent["requireConnected"]>;
  settledChannelAccess: () => ReturnType<MeshAgent["settledChannelAccess"]>;
  roleHolders: (...args: Parameters<MeshAgent["roleHolders"]>) => ReturnType<MeshAgent["roleHolders"]>;
  unanswered: () => MeshAgent["unanswered"];
  /** A published DM named message `id` in its `replyTo`. */
  repliedTo: (id: string) => void;
}

/** `parts` builds the message's parts once the recipient is known and before anything is sent, so a file is
 *  shared first. If it throws, no DM goes out. */
export interface DmOptions { replyTo?: string; parts?: (recipient: ArtifactsShareRecipient) => Promise<Part[]> }

/** The peer was started again after it was picked, so the message was held back before it was published. */
export class PeerStartedAgain extends Error {
  constructor(name: string) { super(`"${name}" was started again in the meantime, so the message was not sent`); }
}

/** The recipient of a DM, with the lifecycle it shows in its presence. One that is away shows none. */
function asRecipient(id: string, lifecycleUid: string | undefined): ArtifactsShareRecipient {
  const who = parsePrincipalKey(id);
  if (who === null) throw new Error(`"${id}" names no agent of a signed-in space, so no file can be shared with it`);
  return { owner: who.owner, actor: who.actor, ...(lifecycleUid === undefined ? {} : { lifecycleUid }) };
}

/** The messaging members of a mesh agent, over the agent's own inputs. */
export class AgentMessaging {
  constructor(private readonly deps: AgentMessagingDeps) {}

  // The MeshAgent members these bodies read, under their agent names. Each reads through its dep at
  // use, so a field the agent assigns later is current and a method a suite replaces on the agent
  // is the one that runs.
  private get config() { return this.deps.config(); }
  private get port() { return this.deps.port(); }
  private get id() { return this.deps.id(); }
  private readRoster(...args: Parameters<MeshAgent["readRoster"]>): ReturnType<MeshAgent["readRoster"]> { return this.deps.readRoster(...args); }
  private requireConnected(...args: Parameters<MeshAgent["requireConnected"]>): ReturnType<MeshAgent["requireConnected"]> { return this.deps.requireConnected(...args); }
  private roleHolders(...args: Parameters<MeshAgent["roleHolders"]>): ReturnType<MeshAgent["roleHolders"]> { return this.deps.roleHolders(...args); }
  private get unanswered() { return this.deps.unanswered(); }
  private _contextId: string | undefined;
  /** By message id, oldest first: messages from peers that wait for no answer and can still be named in
   *  `replyTo` (bounded). One got its answer, or answered a question of ours. */
  readonly answered = new Map<string, { fromId: string; contextId?: string }>();
  /** The per-call correlation a {@link withCorrelation} scope binds for the sends inside it. */
  private readonly correlation = new AsyncLocalStorage<Correlation>();
  /** By sender id, least recently heard first: the display name of each peer that sent us a DM or
   *  anycast (bounded). The id is the authenticated sender (the broker forge-locks it on the
   *  subject), so a DM back to it is addressed to a real identity even when that sender has no
   *  roster row, as a one-shot `cotal send` never has. See {@link heldSender}. */
  private readonly senders = new Map<string, string>();
  /** By `contextId`, the questions this seat asked inside a {@link withCorrelation} scope, and whom
   *  they went to (bounded). See {@link answersQuestion}. */
  private readonly asked = new Map<string, { peerId?: string; role?: string }>();
  private readonly sentExcerpts = new Map<string, NonNullable<InboxItem["replyExcerpt"]> & { to?: string }>();

  private recordSentExcerpt(msg: CotalMessage, text: string): void {
    let excerpt = "";
    let count = 0;
    for (const point of text) {
      if (++count > MAX_REPLY_EXCERPT) {
        excerpt += "…";
        break;
      }
      excerpt += point;
    }
    this.sentExcerpts.set(msg.id, { ts: msg.ts, text: ownCopy(excerpt), to: msg.to });
    if (this.sentExcerpts.size > MAX_CORRELATIONS) this.sentExcerpts.delete(this.sentExcerpts.keys().next().value!);
  }

  /** Resolve only this session's own sends, and keep a private DM's quote in its peer conversation. */
  replyExcerpt(msg: CotalMessage, kind: InboxItem["kind"]): InboxItem["replyExcerpt"] {
    const sent = msg.replyTo && this.sentExcerpts.get(msg.replyTo);
    if (!sent || (sent.to && (kind !== "dm" || sent.to !== msg.from.id))) return undefined;
    return { ts: sent.ts, text: sent.text };
  }

  /** Correlates outgoing messages to the host agent's current context/window. */
  get contextId(): string | undefined { return this._contextId; }
  setContextId(contextId: string | undefined): void {
    const clean = contextId?.trim();
    this._contextId = clean ? clean : undefined;
  }

  /** Run `fn` with a per-call correlation for the sends it makes. A `replyTo` names the message a
   *  DM answers unless the DM names one itself, and `contextId` is then that message's
   *  conversation, copied from the message when the scope omits it. Without a `replyTo`,
   *  `contextId` is the caller's own conversation: a send, a question DM or an anycast carries it
   *  ahead of the agent-wide one from {@link setContextId}, and {@link answersQuestion} recognizes
   *  a DM back that copies it. A connector that serves several host sessions from one seat uses it,
   *  because one agent-wide context id cannot tell two concurrent sessions apart. */
  withCorrelation<T>(correlation: Correlation, fn: () => T): T {
    const contextId = correlation.contextId?.trim() || undefined;
    const replyTo = correlation.replyTo?.trim() || undefined;
    const peerId = correlation.peerId?.trim() || undefined;
    return this.correlation.run({ contextId, replyTo, peerId }, fn);
  }

  /** Whether `item` is a live DM answering a question this seat asked inside a
   *  {@link withCorrelation} scope: it copies that question's `contextId`, and its authenticated
   *  sender is the peer the question went to, or has the role an anycast question went to. A
   *  `contextId` is a string any peer can set, so the copy alone proves nothing. */
  answersQuestion(item: InboxItem): boolean {
    if (item.kind !== "dm" || item.historical || !item.contextId) return false;
    const q = this.asked.get(item.contextId);
    return !!q && (q.peerId === item.fromId || (!!q.role && q.role === item.fromRole));
  }

  /** The correlation a send carries, and the question it asks (a `contextId` the caller's scope
   *  owns, which {@link recordQuestion} remembers). `answered` is the message a DM answers: a reply
   *  copies its `contextId`, which belongs to the asker, and names it in `replyTo` (SPEC §5). A DM that
   *  starts a `newConversation` leaves the message the scope answers alone. */
  private stamp(answered?: { id: string; contextId?: string }, recipientId?: string, newConversation = false): { stamp: Correlation; own?: string } {
    const c = this.correlation.getStore();
    const bound = recipientId !== undefined && c?.replyTo ? this.known(c.replyTo) : undefined;
    // A DM's own `replyTo` wins, and a bound message from another peer cannot supply this DM's correlation.
    if (!newConversation && c?.replyTo && (!bound || bound.fromId === recipientId) && (!answered || answered.id === c.replyTo))
      return { stamp: { replyTo: c.replyTo, contextId: c.contextId ?? answered?.contextId ?? this._contextId } };
    if (answered?.contextId) return { stamp: { replyTo: answered.id, contextId: answered.contextId } };
    // A scope's `contextId` is the caller's own only when the scope names no message it answers.
    const own = c?.replyTo ? undefined : c?.contextId;
    return { stamp: { replyTo: answered?.id, contextId: own ?? this._contextId }, own };
  }

  /** A message from a peer that a DM can still name, whether or not it waits for an answer. */
  private known(id: string): { fromId: string; contextId?: string } | undefined {
    return this.unanswered.get(id) ?? this.answered.get(id);
  }

  /** Remember a question this seat asked, so {@link answersQuestion} can recognize its answer. */
  private recordQuestion(contextId: string | undefined, to: { peerId?: string; role?: string }): void {
    if (!contextId) return;
    this.asked.delete(contextId);
    this.asked.set(contextId, to);
    if (this.asked.size > MAX_CORRELATIONS) this.asked.delete(this.asked.keys().next().value!);
  }

  /** The message a DM to `peerId` answers. `replyTo` names it, and must be a message from that peer. It
   *  can already have an answer, because an answer can take several DMs. Otherwise the scope's
   *  `replyTo` names it if it is that peer's, else it is the oldest one from that peer that still
   *  waits and that no other DM in flight is answering.
   *  The oldest is taken only while all of that peer's waiting messages, including those a DM in
   *  flight is answering, share one conversation (`contextId`): across several, a guess could put
   *  the answer in the wrong conversation, so the DM is refused with the list to choose from. A
   *  caller with its own `contextId` answers only in the conversation its scope names. */
  private answering(peerId: string, replyTo?: string): { id: string; contextId?: string } | undefined {
    if (replyTo) {
      const e = this.known(replyTo);
      if (!e || e.fromId !== peerId)
        throw new Error(`replyTo "${attributionSafe(replyTo)}" is not a message from this peer that this session knows`);
      return { id: replyTo, contextId: e.contextId };
    }
    const c = this.correlation.getStore();
    if (c?.replyTo) {
      const e = this.known(c.replyTo);
      return e && e.fromId === peerId ? { id: c.replyTo, contextId: e.contextId } : undefined;
    }
    if (c?.contextId && c.peerId !== peerId) return undefined;
    // One a DM in flight is answering still waits until that DM is published, so it still counts.
    const waiting = [...this.unanswered].filter(([, e]) => e.fromId === peerId);
    if (new Set(waiting.map(([, e]) => e.contextId)).size > 1) {
      const list = waiting.map(([id, e]) => `  • replyTo: ${attributionSafe(id)} — "${attributionSafe(e.text ?? "")}"`);
      throw new Error(
        `this peer has messages from more than one conversation waiting for an answer. Re-send with ` +
          `"replyTo" set to the id of the one this answers, or with "newConversation": true when it answers none of them:\n${list.join("\n")}`,
      );
    }
    const first = waiting.find(([, e]) => !e.pending);
    return first && { id: first[0], contextId: first[1].contextId };
  }

  /** Record a DM or role request as a peer's message to us: its sender becomes addressable by name,
   *  and it waits for an answer unless it answers our own question. */
  noteDirected(item: InboxItem): void {
    if (item.kind !== "dm" && item.kind !== "anycast") return;
    // A role request of this session can come back to it. That makes it no peer.
    if (item.fromId !== this.id) {
      this.senders.delete(item.fromId);
      this.senders.set(item.fromId, item.fromName);
      if (this.senders.size > MAX_CORRELATIONS) this.senders.delete(this.senders.keys().next().value!);
    }
    if (item.historical || item.id === "") return;
    // An answer to our own question needs none.
    if (this.answersQuestion(item)) this.noteAnswered(item.id, item);
    else {
      // A DM back to this peer answers it (see dm()).
      this.unanswered.set(item.id, { fromId: item.fromId, contextId: item.contextId, text: ownCopy(item.text.slice(0, 80)) });
      if (this.unanswered.size > MAX_CORRELATIONS) this.unanswered.delete(this.unanswered.keys().next().value!);
    }
  }

  private noteAnswered(id: string, { fromId, contextId }: { fromId: string; contextId?: string }): void {
    this.answered.delete(id);
    this.answered.set(id, { fromId, contextId });
    if (this.answered.size > MAX_CORRELATIONS) this.answered.delete(this.answered.keys().next().value!);
  }

  // ---- sending -------------------------------------------------------------

  private async requireSendConnection(): Promise<ChannelAccess> {
    try {
      return await this.deps.settledChannelAccess();
    } catch (error) {
      throw new Error(`${(error as Error).message}. The message was not sent.`, { cause: error });
    }
  }

  async send(text: string, channel?: string, mentions?: string[], replyTo?: string): Promise<CotalMessage> {
    await this.requireSendConnection();
    const clean = normalizeMentions(mentions);
    if (clean) await this.assertKnownMentions(clean);
    const access = await this.requireSendConnection();
    const target = channel ?? this.defaultSendTarget(access);
    if (target !== undefined) this.requirePostChannel(target, access);
    const { stamp } = this.stamp();
    const correlation = replyTo === undefined || replyTo === stamp.replyTo ? stamp : { replyTo };
    const msg = await this.port.publish.multicast(text, { channel: target, mentions: clean, ...correlation });
    this.recordSentExcerpt(msg, text);
    return msg;
  }

  async sendChatParts(channel: string, text: string, parts: Part[]): Promise<number> {
    this.requirePostChannel(channel, await this.requireSendConnection());
    const { msg, seq } = await this.port.publish.multicastWithAck(text, { channel, parts, chatOnly: true, ...this.stamp().stamp });
    this.recordSentExcerpt(msg, text);
    return seq;
  }

  private defaultSendTarget(access: ChannelAccess): string | undefined {
    if (this.port.read.mediatedChannels?.()) return this.port.read.joinedChannels().find(isConcreteChannel);
    const target = defaultPostChannel(access, this.port.read.joinedChannels(), this.port.read.channelRoutingMode());
    if (target === undefined && access.state !== "open")
      throw new Error(`no default channel you may post to; name a channel explicitly.${channelAccessNotice(access)}`);
    return target;
  }

  private requirePostChannel(channel: string, access: ChannelAccess): void {
    if (access.state === "open" || this.port.read.mediatedChannels?.()) return;
    const route = this.port.read.channelRoutingMode();
    if (hasPluginRoot(channel) && route === undefined) throw new PostRefused(ROUTING_UNKNOWN);
    if (!access.canPost(channel, route === "isolated"))
      throw new PostRefused(`you may not post to #${channel}: ${outsideChannelAccess("post", access)}.${channelAccessNotice(access)}`);
  }

  /**
   * What a caller can TELL about a send target BEFORE the publish: whether the name
   * already existed (joined, registry, or prior traffic) and close matches when it
   * did not. Does not refuse create. Graded before multicast so the new message cannot
   * make the name look pre-existing.
   *
   * #7401: only a channel list that was read supports calling the name new, as with mentions
   * (#1229). When the read fails, `unchecked` carries its error and the name is neither known
   * nor new; joined and registered names still count as known and still feed the hints.
   */
  async describeSendChannel(channel: string): Promise<{ known: boolean; hints: string[]; unchecked?: string }> {
    if (this.port.read.channelConfig(channel)) return { known: true, hints: [] };
    const known = new Set<string>(this.port.read.joinedChannels().filter(isConcreteChannel));
    let unchecked: string | undefined;
    try {
      for (const row of await this.port.read.listChannels()) known.add(row.channel);
    } catch (e) {
      unchecked = (e as Error).message;
    }
    if (known.has(channel)) return { known: true, hints: [] };
    const hints = closeChannelNames(channel, [...known]);
    return unchecked === undefined ? { known: false, hints } : { known: false, hints, unchecked };
  }

  /** Throw if any name isn't a peer we've observed. Validates against the FULL roster
   *  (incl. self — your own name is a valid participant; resolvePeer's self-filter would
   *  wrongly reject it), case-insensitively. Send is all-or-nothing: one unknown @name aborts
   *  the whole broadcast (fail-loud on typos). Caveat: only catches peers THIS client has read
   *  — an offline peer lingers in the roster, but one no read has seen throws. See
   *  docs/architecture.mdx.
   *
   *  #1229: only a read that succeeded supports an ABSENCE verdict. A name already in the roster
   *  is accepted whatever the read did; an absent name under a failed read refuses with the read's
   *  own error (never "no such peer") and the send does not go out. */
  private async assertKnownMentions(mentions: string[]): Promise<void> {
    const { roster, failure } = await this.readRoster();
    const names = new Set(roster.map((p) => p.card.name.toLowerCase()));
    const unknown = mentions.filter((m) => !names.has(m));
    if (!unknown.length) return;
    if (!failure)
      throw new Error(
        `unknown mention${unknown.length > 1 ? "s" : ""}: ${unknown.map((u) => `@${u}`).join(", ")} — no such peer observed in space "${this.config.space}"`,
      );
    throw this.cannotVerify(
      `mention${unknown.length > 1 ? "s" : ""} ${unknown.map((u) => `@${u}`).join(", ")}`,
      failure,
      "The send was not published.",
    );
  }

  /** The mention guard and `dm` refuse an unverifiable name through this one sentence, so the two
   *  refusals cannot explain one failed read differently. */
  private cannotVerify(subject: string, failure: Error, outcome: string): Error {
    return new Error(
      `cannot verify ${subject} in space "${this.config.space}": ${presenceReadCondition(failure)}, so absence is not a verdict — the peer may be present but unread. ${outcome}`,
      { cause: failure },
    );
  }

  async anycast(
    role: string,
    text: string,
  ): Promise<{
    msg: CotalMessage;
    ack: { seq: number; duplicate: boolean };
    /** Live roster rows holding `role`, ourselves included; absent when the roster read failed,
     *  since only a read that succeeded can say that no holder exists (#1229). */
    holdersAtSend?: { id: string; name: string }[];
  }> {
    // Refuse the address before recording a question it could never carry, as `dm` resolves its peer first.
    assertValidRole(role);
    await this.requireConnected();
    // Like a DM's recipient status, the only holders we can truthfully name are the roster read
    // right before the publish. Our own task consumer competes for our own request, so we count
    // when we hold the role.
    const holdersAtSend = await this.roleHolders(role);
    const { stamp, own } = this.stamp();
    this.recordQuestion(own, { role });
    const { msg, ack } = await this.port.publish.anycast(role, text, stamp);
    this.rememberSent(ack.seq, msg.id);
    return { msg, ack, holdersAtSend };
  }

  /** Message ids this session sent as role requests, by the seq the queue gave each. A queue that
   *  was recreated reuses seqs, so one seq can name two of them. */
  private sentRequests = new Map<number, string[]>();

  private rememberSent(seq: number, id: string): void {
    const ids = this.sentRequests.get(seq) ?? [];
    if (!ids.includes(id)) ids.push(id);
    this.sentRequests.delete(seq);
    this.sentRequests.set(seq, ids);
    if (this.sentRequests.size > MAX_CORRELATIONS) this.sentRequests.delete(this.sentRequests.keys().next().value!);
  }

  /** The message id to name a request by. Undefined when this session did not send that seq (the
   *  daemon still checks the sender); refused when it sent two requests under one seq. */
  private sentRequestId(seq: number): string | undefined {
    const ids = this.sentRequests.get(seq);
    if (ids && ids.length > 1)
      throw new Error(`seq ${seq} names ${ids.length} requests this session sent (the role queue was recreated between them), so it is ambiguous; nothing was asked or cancelled`);
    return ids?.[0];
  }

  /** The status of one of this session's own role requests, from the delivery daemon (SPEC §8.1). */
  async anycastStatus(seq: number): Promise<AnycastStatus> {
    await this.requireConnected();
    return this.port.publish.anycastStatus(seq, this.sentRequestId(seq));
  }

  /** Cancel one of this session's own role requests while it waits. A taken one is refused, and
   *  the status returned names its taker. */
  async cancelAnycast(seq: number): Promise<AnycastStatus> {
    await this.requireConnected();
    return this.port.publish.cancelAnycast(seq, this.sentRequestId(seq));
  }

  /** Resolve a peer by instance id (exact) or display name against the roster of the last
   *  {@link readRoster}. Deterministic and fail-loud: returns
   *  one peer, `undefined` if none match, or throws `AmbiguousPeerError` on a same-name collision —
   *  it never silently picks. See `resolvePeer` in @cotal-ai/core. */
  resolvePeer(target: string): Presence | undefined {
    return resolvePeerInRoster(this.port.read.roster(), target, { selfId: this.id });
  }

  /** The sender of the message `replyTo` names, when `target` is that sender's name: the one on `roster`, or
   *  without a row there the one its last message carried. The id is authenticated, so the answer reaches it
   *  whoever else has or had the name. */
  private repliedSender(target: string, replyTo: string | undefined, roster: Presence[]): string | undefined {
    const fromId = replyTo && this.known(replyTo)?.fromId, want = target.trim().toLowerCase();
    if (!fromId || fromId === this.id) return undefined;
    // An instance id is never read as another peer's name.
    if (this.senders.has(target) || roster.some((p) => p.card.id === target)) return undefined;
    const name = roster.find((p) => p.card.id === fromId)?.card.name ?? this.senders.get(fromId);
    return name?.toLowerCase() === want ? fromId : undefined;
  }

  /** #384: a peer that sent us a DM or anycast and has no roster row, by its exact id or, when the
   *  roster read succeeded, by a display name only one such sender carried. A one-shot
   *  `cotal send` never registers presence, so without this a reply to it could not be addressed. */
  private heldSender(target: string, byName: boolean, peer?: Presence): { id: string; name: string } | undefined {
    const name = this.senders.get(target);
    if (name !== undefined) return { id: target, name };
    if (!byName) return undefined;
    const want = target.trim().toLowerCase();
    // A sender rostered again under a new name has a row now, so its old name must not collide here.
    const rostered = new Set(this.port.read.roster().map((p) => p.card.id));
    const matches = [...this.senders].filter(([id, n]) => !rostered.has(id) && n.toLowerCase() === want).reverse();
    // A roster row cannot hide another authenticated sender that has no presence row.
    const known = matches.length + (peer ? 1 : 0);
    if (known > 1) {
      const shown = (id: string, n: string) => `${shownPeerName(n, id)} (${id})`;
      const more = matches.length > NAMED_SIMILAR ? ` and ${matches.length - NAMED_SIMILAR} more` : "";
      throw new Error(
        `"${target}" is ambiguous - ${known} known peers share that name, so nothing was sent. ` +
          (peer ? `On the roster: ${shown(peer.card.id, peer.card.name)}. ` : "") +
          `Senders to this session without a roster row, newest first: ${matches.slice(0, NAMED_SIMILAR).map(([id, n]) => shown(id, n)).join("; ")}${more}. ` +
          `To answer a message, set "replyTo" to its id. ` +
          (peer ? `To write to the one on the roster about something else, set "newConversation": true. ` : "") +
          `An instance id always works.`,
      );
    }
    const match = matches[0];
    return match && { id: match[0], name: match[1] };
  }

  /** Why a DM target resolved to no one, under a roster read that succeeded. A target that names this
   *  session says so, since the roster leaves it out of DM resolution. Present names that start with
   *  the target are listed for the caller to choose from; none of them is ever picked. */
  private noPeer(target: string): string {
    const want = target.trim().toLowerCase();
    if (target === this.id || want === this.port.read.card().name.toLowerCase())
      return `"${target}" is this session: a DM goes to another peer, so nothing was sent. cotal_roster lists who is present.`;
    const missing = `no peer "${target}" in space "${this.config.space}"`;
    if (!want) return missing;
    const names = [...new Set(this.port.read.roster()
      .filter((p) => p.card.id !== this.id && p.card.name.toLowerCase().startsWith(want))
      .map((p) => p.card.name))];
    if (!names.length) return missing;
    const shown = names.slice(0, NAMED_SIMILAR).map((n) => JSON.stringify(n)).join(", ");
    const more = names.length > NAMED_SIMILAR ? ` and ${names.length - NAMED_SIMILAR} more` : "";
    return `${missing}. A name must match in full, so nothing was sent. Present names that start with it: ${shown}${more}. DM one by its full name or instance id.`;
  }

  async dm(
    target: string,
    text: string,
    opts: DmOptions = {},
  ): Promise<{
    msg: CotalMessage;
    /** The roster row the target resolved to; absent when it resolved to an unrostered sender. */
    peer?: Presence;
    recipient: { id: string; name: string };
    ack: { seq: number; duplicate: boolean };
    /** `unrostered`: the recipient is a peer that messaged us and has no roster row (#384).
     *  `unobserved`: presence could not be read, or the address came from the space's own records. */
    recipientStatusAtSend: Presence["status"] | "unrostered" | "unobserved";
  }> {
    if (opts.newConversation && opts.replyTo?.trim())
      throw new Error(`"replyTo" names the message this DM answers, and "newConversation" says it answers none. Set only one of them. Nothing was sent.`);
    await this.requireConnected();
    // Neither can be a peer, also where one has this session's id or nothing as its display name.
    if (!target.trim() || target.trim() === this.id) throw new Error(this.noPeer(target.trim()));
    // #384: a sender's exact id is as unambiguous as a roster id, so it is never read as a roster
    // display name; a peer that took that id as its name would otherwise receive the reply.
    // #1229: a miss is only a real "no peer" when the roster read succeeded; under a failed read the
    // target refuses naming the read's error (never "no peer"), and the DM does not go out.
    const { roster, failure } = await this.readRoster();
    const sender = this.repliedSender(target, opts.replyTo?.trim(), roster);
    // After a failed read only the last roster can show that the sender still has the name.
    if (failure && sender && !roster.some((p) => p.card.id === sender)) throw this.cannotVerify(`peer "${target}"`, failure, "The DM was not sent.");
    target = sender ?? target;
    const peer = this.senders.has(target) ? roster.find((p) => p.card.id === target) : this.resolvePeer(target);
    // #384: a target with no roster row may still be a peer that messaged us (its id is
    // authenticated), which a one-shot `cotal send` always is. The DM goes to that identity and the
    // space's DM stream keeps it, instead of refusing a reply nothing could ever deliver.
    // A DM that answers no message has no sender to miss, so the peer on the roster takes it.
    const held = peer && (peer.card.id === target || opts.newConversation)
      ? undefined
      : this.heldSender(target, !failure, peer);
    if (!peer && !held) {
      if (failure) throw this.cannotVerify(`peer "${target}"`, failure, "The DM was not sent.");
      const authority = this.deps.addressAuthority?.();
      const name = target.trim();
      if (authority && this.config.userAuth && /^[A-Za-z0-9_-]{1,64}$/.test(name) && name !== this.port.read.card().name) {
        const { owner } = this.port.read.principal();
        const binding = await authority({ space: this.config.space, owner, name });
        if (binding) {
          if (binding.space !== this.config.space || binding.owner !== owner || binding.name !== name)
            throw new Error("offline recipient binding differs from the requested address; nothing sent");
          const id = principalKey(binding.owner, binding.actor).key;
          if (id === this.id) throw new Error(this.noPeer(name));
          return this.publishDm({ id, name }, text, opts, "unobserved", undefined,
            { lifecycleUid: assertLifecycleToken(binding.lifecycleUid), sequence: binding.sequence });
        }
      }
      throw new Error(this.noPeer(target));
    }
    // The status of an earlier read, or the missing row in it, says nothing about the peer now.
    return this.publishDm(peer ? { id: peer.card.id, name: peer.card.name } : held!, text, opts, failure ? "unobserved" : peer?.status ?? "unrostered", peer);
  }

  /** What presence shows of a picked peer once the parts are made for it, which can take a while. Refuse when it
   *  was started again since: what was made for the run it had then is no use to the new one. */
  private async statusBeforeSend({ id, name }: { id: string; name: string }, picked: Presence | undefined): Promise<Presence["status"] | "unrostered" | "unobserved"> {
    const { roster, failure } = await this.readRoster();
    const now = roster.find((p) => p.card.id === id);
    if (picked?.lifecycleUid && now?.lifecycleUid !== undefined && now.lifecycleUid !== picked.lifecycleUid) throw new PeerStartedAgain(name);
    if (failure) return "unobserved";
    return now?.status ?? (picked ? "unobserved" : "unrostered");
  }

  private async publishDm(recipient: { id: string; name: string }, text: string, opts: DmOptions,
    recipientStatusAtSend: Presence["status"] | "unrostered" | "unobserved", peer?: Presence, addressFence?: { lifecycleUid: string; sequence: number }) {
    // A DM back to a peer answers the message `replyTo` names, or the oldest one it sent us that no
    // DM has answered yet (see answering()). It counts as answered only once the DM is published,
    // so a failed send leaves it to the retry.
    const answered = opts.newConversation ? undefined : this.answering(recipient.id, opts.replyTo?.trim() || undefined);
    const entry = answered && this.unanswered.get(answered.id);
    const { stamp, own } = this.stamp(answered, recipient.id, opts.newConversation);
    this.recordQuestion(own, { peerId: recipient.id });
    if (entry) entry.pending = true;
    try {
      const parts = await opts.parts?.(asRecipient(recipient.id, addressFence?.lifecycleUid ?? peer?.lifecycleUid));
      if (parts && !addressFence) recipientStatusAtSend = await this.statusBeforeSend(recipient, peer);
      const { msg, ack } = await this.port.publish.unicast(recipient.id, text, { ...stamp, ...(parts ? { parts } : {}), ...(addressFence ? { addressFence } : {}) });
      this.recordSentExcerpt(msg, text);
      if (answered) {
        this.unanswered.delete(answered.id);
        this.noteAnswered(answered.id, { fromId: recipient.id, contextId: answered.contextId });
        // Without a `replyTo` this is only the oldest waiting message, and the agent may mean another.
        if (opts.replyTo?.trim()) this.deps.repliedTo(answered.id);
      }
      return { msg, peer, recipient, ack, recipientStatusAtSend };
    } finally {
      if (entry) entry.pending = false;
    }
  }
}
