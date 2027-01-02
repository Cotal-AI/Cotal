import type { ConnectionState } from "./endpoint-connection-state.js";
import type { EndpointIdentity } from "./endpoint-identity.js";
import type { LifecycleState } from "./endpoint-lifecycle-state.js";
import type { EndpointParts } from "./endpoint-parts.js";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldToLoop, setTimeout as delay } from "node:timers/promises";
import { nanos, type MsgHdrs, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager, AckPolicy, DeliverPolicy, JetStreamApiError, type JetStreamClient, type JetStreamManager, type Consumer, type ConsumerInfo, type ConsumerConfig, type JsMsg } from "@nats-io/jetstream";
import { chatStream, dmStream, chatSubject, chatHistDurable, spacePrefix, parseSubject, subjectMatches, patternCovers, assertValidChannel, assertValidOwnerToken, isConcreteChannel, isChannelFamily, historyReaderConsumer, HISTORY_READERS, calloutReaderId, parsePrincipalKey, unicastRecvFilter, unicastSubject, type ParsedSubject } from "./subjects.js";
import { isConsumerAlreadyExists, isConsumerNotFound, isStreamNotFound } from "./jetstream-missing.js";
import { effectiveReplay, effectiveReplayWindowMs, readChannelConfig, readChannelDefaults } from "./channels.js";
import { isPermissionDenied } from "./permission-denied.js";
import { hasStoredOrigin } from "./endpoint-provenance.js";
import { endpointChannelRoute, isRoutedPluginChannel, PLUGIN_CHANNEL_CATCHUP_AGE_MS, storedLongAgo } from "./endpoint-channel-route.js";
import type { CotalMessage, DmHistoryRead, HistoryMessage, Delivery, MessageMeta, PluginMentionPointer } from "./types.js";
import type { HistoryPage } from "./endpoint.js";
import { EarlierPostsUnreadError } from "./endpoint-options.js";
import { readStored } from "./pull-window.js";
import { readDeliveryWindow } from "./delivery-history.js";
import { readChannelPosts, type ChannelPostsOptions, type ChannelPostsPage } from "./channel-posts.js";

type ChatHistoryRead = { untilSeq?: number; limit?: number; visitPage?: (page: readonly JsMsg[]) => Promise<void>; active?: () => boolean };
type ReplayFilter = { channel: string; subject: string; frontier: number; since: number };
export type RuntimeReplay = { through: number; beganAt: number; seq: number; liveIds: Set<string> };

/** Current transport and shared lifecycle operations used by history reads. */
export interface EndpointHistoryDeps {
  notLiveMsg: () => string;
  requireLifecycleUid: (operation: string) => string;
  emit: (event: string, ...args: unknown[]) => boolean;
  emitReplayError: (error: Error) => void;
  decodeHistory: (message: { subject: string; headers?: MsgHdrs; json: <T>() => T }) => HistoryMessage | undefined;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  isUsableMessageId: (value: unknown) => value is string;
  isFromSubjectSender: (message: unknown, parsed: ParsedSubject) => boolean;
  authenticatedMessage: <M extends CotalMessage>(message: M, parsed: ParsedSubject) => CotalMessage & M;
  isPublishPermissionDenied: (error: unknown) => boolean;
}

/** A history reader's inactive threshold. It bounds only a reader whose delete never ran (its link
 *  dropped, or its process stopped), because every read deletes its readers when it ends. Five
 *  minutes is what the nats.js ordered consumers it replaces carried, and it keeps a reader alive
 *  across the gap between pulls on a slow link. */
const HISTORY_READER_INACTIVE_MS = 5 * 60_000;

/** One read's hold on a history-reader name (see {@link CotalEndpoint}'s `acquireHistoryReader`). */
type HistoryReader = {
  nc: NatsConnection;
  js: JetStreamClient;
  jsm: JetStreamManager;
  stream: string;
  pool: HistoryReaderSlots;
  slot: number;
  name: string;
  /** Keep the stream-wide CREATE subject when a plural batch is split into singletons. */
  usePluralFilter?: boolean;
  /** False once the hold is given back, so it is given back once. */
  held: boolean;
  /** True once a delete under the name failed, so the name may still hold this read's reader and is
   *  set aside rather than freed when the hold is given back. */
  left: boolean;
};

/** One stream's history-reader names under one reader id: the free slots, how many reads hold one,
 *  the reads waiting, and until when a read fails at once because the credential was refused a
 *  reader delete. A slot neither free nor held is set aside until a consumer under it would have
 *  expired. */
type HistoryReaderSlots = {
  readerId: string;
  free: number[];
  held: number;
  waiting: (() => void)[];
  refusedUntil: number;
};

/** How many channel filters one multi-filter consumer create may carry.
 *
 *  A create names every requested channel in one request, so the request grows with the channel
 *  count and the CLIENT's request timeout is what gives way, not the broker: the create is never
 *  refused, it just does not answer. Measured on an isolated broker, one message per channel,
 *  `limit=5`: 70 filters answer in 43ms, 1,000 in 246ms, 5,000 in 5,345ms, and 10,000 does not
 *  answer at all, failing `timeout` after 5,023ms. Note 5,000 SUCCEEDED while taking longer than
 *  10,000 took to fail, which is what says the ceiling is on the create request rather than on the
 *  read: past roughly 5s the create itself is what times out.
 *
 *  1,000 is chosen from that sweep rather than from the failure point: it is a fifth of the largest
 *  count that still answered, and it answers in a quarter second, so a batch stays far away from
 *  both the timeout and the response-deadline budget the dashboard has to share with its DM read.
 *  A filter set within this count takes one read if no filter exceeds the depth budget. */
export const MULTI_FILTER_BATCH = 1_000;

// On NATS 2.14.0 with 2,002 posts, all-channel reads took 2.5–2.7s at 128 whole-subject
// tokens, 4.7–5.0s at 256, and 13–15s at 512. Cap multi-filter pulls at the last measured
// depth below 4s, half the first measured depth over that budget.
const MULTI_FILTER_TOKEN_BUDGET = 128;

/** How many filter batches may be in flight at once. Bounded because the point of #1210 was to stop
 *  issuing one read per channel: a space large enough to need batches must not get the fan-out back
 *  under another name. */
export const MULTI_FILTER_READ_CONCURRENCY = 4;

/** What a history read failure NAMES when it could not finish. One filter subject is the useful
 *  thing to print; a set of sixty-nine of them is a wall of text in a message a human has to read,
 *  so a set says its size and the stream it was read from instead. */
function subjectLabel(subjects: string[]): string {
  return subjects.length === 1 ? subjects[0] : `${subjects.length} filtered subjects`;
}

/** The signal's exact abort reason, or the platform-standard AbortError when none was supplied. */
function abortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("This operation was aborted", "AbortError");
}

/** The connection's round trip to its server, measured with one ping and cut short by `signal`. */
async function roundTripMs(nc: NatsConnection, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted();
  const ping = nc.rtt();
  ping.catch(() => {}); // a ping that settles after the abort has nothing left to report to
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([ping, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The options of a `channelHistoryPage` read. */
export interface ChannelHistoryPageOptions {
  limit?: number;
  signal?: AbortSignal;
  /** Read only what this one principal published on the channel, as `channelHistory` reads it: the
   *  filter is its own subject, whose sender slots the broker's publish permissions police. */
  publisher?: { owner: string; actor: string };
}

/** Messages one `channelHistoryPage` pull keeps in flight. */
const CHAT_HIST_PULL = 32;
/** How long reading a whole channel may be expected to take before `channelHistoryPage` reads it
 *  from its tail instead. */
const CHAT_HIST_FULL_READ_MS = 1_000;
/** The shortest inactive threshold a `channelHistoryPage` consumer is created with. */
const CHAT_HIST_INACTIVE_MS = 250;
/** The longest inactive threshold a `channelHistoryPage` consumer is created with, which bounds how
 *  long one outlives its read. A link whose round trip passes 2.5 s cannot finish even a one-step read
 *  (ping, create, pull, ownership check) inside the ten-second budget, so no read needs more. */
const CHAT_HIST_INACTIVE_MAX_MS = 5_000;
/** What every step of one `channelHistoryPage` read shares. */
type ChatHistRead = { jsm: JetStreamManager; js: JetStreamClient; stream: string; name: string; subject: string; signal: AbortSignal; inactiveMs: number };
/** One `chathist_` consumer this read created, with what its create reported. */
type ChatHistStep = { consumer: Consumer; pending: number; rttMs: number; owns: (info: ConsumerInfo) => boolean };

/** Retained-history reads and private reader allocation for one endpoint. */
export class EndpointHistory {

  /** Serializes history reads ({@link collectHistory}): they share the fixed per-instance
   *  `chathist_<id>` consumer, so overlapping reads would delete/recreate it under one another. */
  private histLock: Promise<unknown> = Promise.resolve();

  /** Per stream, the history-reader names of this connection's current reader id and the reads
   *  waiting for one (see {@link acquireHistoryReader}). */
  private readonly historyReaderSlots = new Map<string, HistoryReaderSlots>();
  constructor(private readonly identity: Readonly<EndpointIdentity>, private readonly conn: ConnectionState, private readonly lifecycle: Readonly<LifecycleState>, private readonly deps: EndpointHistoryDeps, private readonly parts: Pick<EndpointParts, "consumers" | "controlPlane">) {}
  /** Fetch recent messages from a channel's JetStream backlog. `signal` cancels the active pull and
   *  reclaims its ephemeral consumer before the promise rejects. Returns `HistoryMessage[]`
   *  (#1413): every field present on a row was checked by the drain before the row was
   *  returned — a stored row missing `ts` / `space` / `parts` / `from.name` is dropped, never
   *  returned with that member silently `undefined`.
   *
   *  `publisher` reads only what that one principal published on the channel, by filtering on its
   *  own subject (`chat.<owner>.<actor>.<channel>`). The subject's sender slots are what the
   *  broker's publish permissions police, so on a mesh with permissions every row of such a read was
   *  published by that principal: the same guarantee a live subscription to that subject gives.
   *  Without it the read is the channel from any sender. */
  async channelHistory(
    channel: string,
    opts?: { limit?: number; signal?: AbortSignal; publisher?: { owner: string; actor: string } },
  ): Promise<HistoryMessage[]> {
    const route = endpointChannelRoute(this.identity.space, this.conn.pluginChannelsEnabled, channel);
    if (route.kind !== "chat") {
      const limit = opts?.limit ?? 100;
      if (Number.isSafeInteger(limit) && limit <= 0) return [];
      return (await this.channelHistoryPage(channel, { ...opts, limit })).items;
    }
    const from = opts?.publisher;
    // A publisher is one principal. A `*` in either slot would widen the read back to any sender
    // while the caller believes it narrowed it, so both slots are checked as concrete tokens.
    const subject = from === undefined
      ? chatSubject(this.identity.space, "*", "*", channel)
      : chatSubject(this.identity.space, assertValidOwnerToken(from.owner), assertValidOwnerToken(from.actor), channel);
    return (await this.streamHistory(
      chatStream(this.identity.space),
      [subject],
      opts?.limit ?? 100,
      undefined,
      opts?.signal,
    )).map((r) => r.msg);
  }

  /** Delivery-side retained window. Keep broker sequences so the caller can acknowledge its cursor. */
  async retainedChannelAfter(channel: string, after: number, limit: number): Promise<{
    entries: { sequence: number; message: HistoryMessage }[]; cursor: number; complete: boolean;
  }> {
    const subject = chatSubject(this.identity.space, "*", "*", channel);
    const stream = chatStream(this.identity.space);
    const nc = this.conn.nc;
    if (!nc) throw new Error(this.deps.notLiveMsg());
    const signal = AbortSignal.timeout(4_000);
    const jsm = this.conn.jsm ?? await jetstreamManager(nc);
    const reader = await this.acquireHistoryReader(nc, jsm, stream, signal);
    try {
      const frontier = await this.lastMatchingSeq(reader, [subject], signal);
      if (after >= frontier) return { entries: [], cursor: after, complete: true };
      const consumer = await this.openHistoryReader(reader, {
        filter_subjects: [subject], deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: after + 1,
      });
      try { return await readDeliveryWindow(consumer, subject, frontier, after, limit, signal, this.deps.decodeHistory); }
      finally { await this.closeHistoryReader(reader); }
    } finally { this.releaseHistoryReader(reader); }
  }

  /** Read one concrete channel using this lifecycle's single-filter CHAT grant (SPEC §8/§9).
   *  No observer authority, presence or delivery ACL mirror is required. Returns the newest page,
   *  oldest-first, including this caller's own sends. `complete` says no older valid row remains.
   *  Reads have a ten-second budget, shortened by `signal`. Concurrent connections sharing this
   *  lifecycle wait for native consumer inactivity cleanup; they never delete another reader. */
  async channelHistoryPage(
    channel: string,
    opts?: ChannelHistoryPageOptions,
  ): Promise<HistoryPage> {
    assertValidChannel(channel);
    if (!isConcreteChannel(channel)) throw new Error("channelHistoryPage requires one concrete channel");
    const limit = opts?.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("channelHistoryPage limit must be a positive safe integer");
    if (!this.conn.nc || !this.conn.js) throw new Error(this.deps.notLiveMsg());
    const jsm = this.conn.jsm ??= await jetstreamManager(this.conn.nc);
    const signal = AbortSignal.any([AbortSignal.timeout(10_000), ...(opts?.signal ? [opts.signal] : [])]);
    signal.throwIfAborted();
    const route = endpointChannelRoute(this.identity.space, this.conn.pluginChannelsEnabled, channel);
    const stream = route.stream;
    const name = chatHistDurable(this.identity.owner, this.identity.actor, this.deps.requireLifecycleUid("channelHistoryPage"));
    const from = opts?.publisher;
    // A `*` in either slot would widen the read back to any sender, so both are concrete tokens.
    const subject = from === undefined
      ? route.subject("*", "*")
      : route.subject(assertValidOwnerToken(from.owner), assertValidOwnerToken(from.actor));
    // The broker reaps a step's consumer once nothing has pulled from it for its inactive threshold
    // (plus 100 ms and a random part), and a create or an INFO does not count. A step's consumer has to
    // outlive the round trip between its create and its first pull, and between its last delivery and
    // its ownership check, so the threshold is twice the link's round trip, from 250 ms to 5 s.
    const inactiveMs = Math.min(CHAT_HIST_INACTIVE_MAX_MS,
      Math.max(CHAT_HIST_INACTIVE_MS, Math.ceil(2 * await roundTripMs(this.conn.nc, signal))));
    const reader: ChatHistRead = { jsm, js: this.conn.js, stream, name, subject, signal, inactiveMs };
    const first = await this.openChatHistStep(reader, { deliver_policy: DeliverPolicy.All });
    const total = first.pending;
    // Reading the whole channel costs about one round trip per pull, so it is kept while the round
    // trip the create just measured puts that under a second. A busier channel or a slower link is
    // read from its tail: its oldest and newest matching sequences bound it, and a window sized from
    // its density holds the page, widened while it holds less. Every step creates its consumer under
    // the same name, so each one waits for native inactivity to reap the one before it.
    if (total <= limit + 1 || Math.ceil(total / CHAT_HIST_PULL) * first.rttMs <= CHAT_HIST_FULL_READ_MS) {
      const out = await this.drainChatHistStep(reader, first, limit);
      return { items: out.slice(-limit), complete: out.length <= limit };
    }
    const floor = await this.firstChatHistSeq(reader, first);
    const last = await this.openChatHistStep(reader, { deliver_policy: DeliverPolicy.Last });
    const ceiling = last.pending > 0 ? await this.firstChatHistSeq(reader, last) : floor;
    let span = Math.ceil((ceiling - floor + 1) * Math.min(1, (2 * (limit + 1)) / total));
    for (;;) {
      const start = ceiling - span + 1;
      const window = await this.openChatHistStep(reader, start <= floor
        ? { deliver_policy: DeliverPolicy.All }
        : { deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: start });
      const out = await this.drainChatHistStep(reader, window, limit);
      if (out.length > limit || start <= floor) return { items: out.slice(-limit), complete: out.length <= limit };
      span *= 4;
    }
  }

  /** Create this lifecycle's `chathist_` consumer for one step of a {@link channelHistoryPage} read,
   *  with how long the successful create took. */
  private async openChatHistStep(r: ChatHistRead, policy: Partial<ConsumerConfig>): Promise<ChatHistStep> {
    const marker = randomUUID();
    let created: ConsumerInfo;
    let rttMs: number;
    for (;;) {
      r.signal.throwIfAborted();
      try {
        // The pinned client's add is CREATE-only. A unique description makes even an otherwise
        // identical occupied config conflict. Never bind/update it or pre-delete by shared name.
        const sent = performance.now();
        created = await r.jsm.consumers.add(r.stream, {
          name: r.name, description: marker, filter_subject: r.subject,
          ack_policy: AckPolicy.None, deliver_policy: DeliverPolicy.All, ...policy,
          mem_storage: true, inactive_threshold: nanos(r.inactiveMs),
        });
        rttMs = performance.now() - sent;
        break;
      } catch (e) {
        if (!(e instanceof JetStreamApiError) || e.code !== 10148) throw e; // consumer already exists
        await delay(50, undefined, { signal: r.signal });
      }
    }
    r.signal.throwIfAborted();
    const owns = (info: ConsumerInfo) => info.created === created.created &&
      info.config.description === marker && info.config.filter_subject === r.subject;
    if (!owns(created)) throw new Error("channelHistoryPage: consumer ownership was not established");
    // Bound from the create's own reply. A lookup would spend a round trip the broker does not count
    // as activity, before the first pull.
    return { consumer: r.js.consumers.getConsumerFromInfo(created), pending: created.num_pending, rttMs, owns };
  }

  /** Deliver every message one step's consumer holds, keep the newest `limit + 1` that decode, and
   *  confirm the consumer is still this read's own. */
  private async drainChatHistStep(r: ChatHistRead, step: ChatHistStep, limit: number): Promise<CotalMessage[]> {
    const { consumer, pending } = step;
    const signal = r.signal;
    const out: CotalMessage[] = [];
    let delivered = 0;
    if (pending > 0) {
      const iter = await consumer.consume({ max_messages: Math.min(pending, CHAT_HIST_PULL) });
      const stop = () => iter.stop(abortReason(signal));
      signal.addEventListener("abort", stop, { once: true });
      try {
        signal.throwIfAborted();
        for await (const m of iter) {
          signal.throwIfAborted();
          if (!subjectMatches(r.subject, m.subject))
            throw new Error("channelHistoryPage: consumer delivered another channel; ownership was lost");
          delivered++;
          const msg = this.deps.decodeHistory(m);
          if (msg) {
            out.push(msg);
            if (out.length > limit + 1) out.shift();
          }
          if (delivered >= pending) break;
        }
      } finally {
        signal.removeEventListener("abort", stop);
        iter.stop();
      }
      signal.throwIfAborted();
      if (delivered !== pending)
        throw new Error(`channelHistoryPage: read ${delivered} of ${pending} messages before the window was cut short`);
    }
    signal.throwIfAborted();
    // A legacy join/recall reader can delete/recreate this fixed name. A final ownership check
    // makes that interference loud. It is detection, not a fence against those legacy readers.
    if (!step.owns(await consumer.info())) throw new Error("channelHistoryPage: consumer ownership was lost");
    signal.throwIfAborted();
    // No DELETE, even after abort: a delayed owner could otherwise delete its successor between
    // INFO and DELETE. Native inactivity reaps this transient reader without that TOCTOU race.
    return out;
  }

  /** The stream sequence of the first message one step's consumer delivers, once the consumer is
   *  confirmed as this read's own. */
  private async firstChatHistSeq(r: ChatHistRead, step: ChatHistStep): Promise<number> {
    const iter = await step.consumer.fetch({ max_messages: 1, expires: 5_000 });
    const stop = () => iter.stop(abortReason(r.signal));
    r.signal.addEventListener("abort", stop, { once: true });
    let seq: number | undefined;
    try {
      r.signal.throwIfAborted();
      for await (const m of iter) {
        if (!subjectMatches(r.subject, m.subject))
          throw new Error("channelHistoryPage: consumer delivered another channel; ownership was lost");
        seq = m.seq;
        break;
      }
    } finally {
      r.signal.removeEventListener("abort", stop);
      iter.stop();
    }
    r.signal.throwIfAborted();
    if (seq === undefined) throw new Error("channelHistoryPage: the broker reported messages but delivered none; the read was cut short, not empty");
    if (!step.owns(await step.consumer.info())) throw new Error("channelHistoryPage: consumer ownership was lost");
    return seq;
  }

  /**
   * The newest `limit` chat messages across concrete channels or one channel family, oldest-first within the page,
   * each tagged with the channel the BROKER delivered it on.
   *
   * The CHAT stream interleaves every channel into one sequence space. Consumers take sets of
   * filter subjects for the requested channels. Batches are capped by filter count, and deep
   * filters are isolated in their own batches. The pages are merged by stream sequence to select
   * the newest `limit` messages overall.
   *
   * **The broker does the filtering, so the wire carries only what is asked for.** A channel left
   * out of `channels` costs nothing: its messages are never delivered, so a space whose volume is
   * dominated by channels the caller does not want stays cheap.
   *
   * **The channel comes from the SUBJECT, never from the payload.** A message claims a `channel`
   * field, and this method ignores it: the tag is derived from the subject the broker routed the
   * message on, the same derivation {@link listChannels} uses to name a channel in the first place.
   *
   * This reads the chat rail only. A plugin (`ext`) channel of a space that has switched on is refused,
   * because naming it here would read the chat stream, not the plugin stream.
   *
   * A single channel family such as `events.>` uses one broker filter without enumerating its
   * concrete channels. Otherwise every channel must be concrete: mixing a family with other
   * filters, or using other wildcard patterns, is refused rather than risking overlapping filters.
   *
   * **The broker enforces read authority.** A batch formed with multiple filters uses the bare
   * `$JS.API.CONSUMER.CREATE.<CHAT>` subject. Any pieces split from it keep that create form,
   * even if they contain one filter. A batch formed with just one filter, including a channel
   * family, uses the filter-bearing create subject. The broker checks the caller's grant for
   * the create subject. No additional authority is minted.
   */
  async multiChannelHistory(
    channels: readonly string[],
    opts?: { limit?: number; signal?: AbortSignal; batch?: number },
  ): Promise<{ channel: string; seq: number; msg: HistoryMessage }[]> {
    const subjects = [...new Set(channels.map((channel) => {
      if (!isConcreteChannel(channel) && !(channels.length === 1 && isChannelFamily(channel)))
        throw new Error(`multiChannelHistory: "${channel}" is a wildcard channel - name one channel family alone or concrete channels without wildcards`);
      // `chatSubject` builds the filter through `token()`, which REWRITES rather than refuses: it
      // maps a character a subject may not carry to `_`, trims each segment, and drops empty ones.
      // So "foo/bar" would filter on `foo_bar`, ".lead" on `lead`, and "team..b" on `team.b` - the
      // caller names one channel and the broker returns another, which is the exact promise this
      // method makes ("a channel left out of the list never crosses the link") inverted. This is the
      // same aliasing `assertValidChannel` was written for on the policy path; the read path needs
      // it too, and it fails loud rather than serving a channel nobody asked for.
      assertValidChannel(channel);
      if (isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel))
        throw new Error(`multiChannelHistory reads the chat rail only; "${channel}" is a plugin channel in this space, read it with channelHistory`);
      return chatSubject(this.identity.space, "*", "*", channel);
    }))];
    // No channels is not an empty stream, but it IS an empty answer, and asking the broker for a
    // consumer with no filter would read the WHOLE stream instead of none of it.
    if (subjects.length === 0) return [];
    const limit = opts?.limit ?? 100;
    // ONE CREATE CANNOT CARRY AN UNBOUNDED FILTER LIST. The create names every subject in one
    // request and the client's request timeout is what gives way, so past roughly 5,000 filters the
    // read does not answer at all and the route loses the whole chat source: measured on an
    // isolated broker, 10,000 channels failed `timeout` after 5,023ms while the fan-out this
    // replaced still returned 2,739 messages on the same corpus. The count limit lets small sets
    // of shallow filters share one read and splits larger sets across several reads.
    // `batch` is a knob rather than a constant so the batched path can be compared against the
    // single-create path on ONE corpus: forcing a small batch makes a space that would otherwise be
    // one read take many, which is the only way to assert the two select the same messages.
    const size = Math.max(1, Math.trunc(opts?.batch ?? MULTI_FILTER_BATCH));
    const batches: { subjects: string[]; usePluralFilter: boolean }[] = [];
    for (let i = 0; i < subjects.length; i += size) {
      const batch = subjects.slice(i, i + size);
      const usePluralFilter = batch.length > 1;
      const shallow: string[] = [];
      for (const subject of batch) {
        if (usePluralFilter && subject.split(".").length > MULTI_FILTER_TOKEN_BUDGET)
          batches.push({ subjects: [subject], usePluralFilter });
        else shallow.push(subject);
      }
      if (shallow.length) batches.push({ subjects: shallow, usePluralFilter });
    }
    const pages: { seq: number; subject: string; msg: HistoryMessage }[][] = new Array(batches.length);
    let next = 0;
    const readBatch = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= batches.length) return;
        pages[i] = await this.streamHistory(
          chatStream(this.identity.space), batches[i].subjects, limit, undefined, opts?.signal, batches[i].usePluralFilter,
        );
      }
    };
    // A BATCH THAT FAILS FAILS THE READ. Returning the batches that answered would be the newest
    // `limit` across SOME of the channels asked for while looking like the newest across all of
    // them, which is a wrong page presented as a right one. Throwing keeps the caller's existing
    // envelope: the dashboard marks `chat` missing and says the page is partial, which is what it
    // already did when this method was one read.
    await Promise.all(
      Array.from({ length: Math.min(MULTI_FILTER_READ_CONCURRENCY, batches.length) }, readBatch),
    );
    // MERGE ON ARRIVAL, NOT ON `ts`. Each batch returns the newest `limit` within its own subjects,
    // and the newest `limit` overall is a subset of their union, so re-selecting by stream sequence
    // reproduces exactly what one create over the whole list would have selected. Sorting by the
    // payload's `ts` here instead would change which messages the page holds, which is the
    // selection question this pull request already had to answer once.
    const rows = pages.flat().sort((a, b) => a.seq - b.seq).slice(-limit);
    return rows.map(({ seq, subject, msg }) => {
      const p = parseSubject(subject);
      // The filter set is built from chat subjects, so this cannot fire against a healthy broker.
      // It is here because the alternative to raising is tagging a message with a guess.
      if (p?.kind !== "chat")
        throw new Error(`multiChannelHistory: the broker delivered ${subject}, which is not a chat subject on this space`);
      return { channel: p.rest, seq, msg };
    });
  }

  /** Read a channel's recent history through the delivery daemon, using a provisioned ACL mirror.
   *  SPEC's ban on raw control-surface stream reads does not remove the single-channel CHAT grant.
   *  Human callers without an ACL mirror use {@link channelHistoryPage}; this method adds fresh
   *  mirror checks for provisioned readers. `items` is shape-identical to what {@link channelHistory}
   *  returns — the same `CotalMessage[]`, the same newest-N selection, the same oldest-first order
   *  within the page — so a caller migrates by reading `.items` and nothing else changes. The return
   *  is WRAPPED rather than bare precisely because of `complete`: a bare array cannot say whether
   *  older history remains behind it.
   *
   *  **Why this exists when `channelHistory` already works:** authorization. A consumer pins its
   *  authorization at CREATE time, so a caller whose read ACL is revoked mid-scroll keeps being served
   *  by the consumer it already holds. The mediator re-reads authorization on EVERY call (live
   *  registry row ∩ mint-time ceiling — SPEC §9.6), so a revocation stops the very next read and a
   *  registry-only widen cannot exceed the effective credential. That is the whole point of the verb;
   *  a mediator that cached the ACL would be a rename of the path it replaces.
   *
   *  **The caller never names itself.** The daemon takes the principal from the broker-authenticated
   *  request subject ({@link serveControl} fail-closes when the payload `from` disagrees), so there is
   *  no caller-supplied identity to forge.
   *
   *  A channel outside the caller's read ACL THROWS. It must never come back as an empty page: "you
   *  may not read this" and "there is nothing here" are different answers and only one is safe to
   *  render as an empty conversation.
   *
   *  Chat channels only — DM history is deliberately not served here (it is god-view-only today, a
   *  different authorization model, and one handler with two authz paths is the wrong shape on the
   *  surface where a mistake exposes messages). */
  async readHistory(channel: string, opts?: { limit?: number }): Promise<HistoryPage> {
    const reply = await this.parts.controlPlane.requestDelivery("readHistory", { channel, limit: opts?.limit });
    if (!reply.ok) throw new Error(reply.error ?? "readHistory failed");
    const data = reply.data as { items?: unknown; complete?: unknown } | undefined;
    // Validate rather than coerce. A malformed reply must not be massaged into a plausible page:
    // defaulting `complete` would invent the very signal a caller uses to decide whether it is
    // looking at the start of a conversation.
    if (!Array.isArray(data?.items) || typeof data?.complete !== "boolean")
      throw new Error("readHistory: the delivery daemon returned a malformed page (expected { items, complete })");
    return { items: data.items as CotalMessage[], complete: data.complete };
  }

  async readPluginMentionHistory(pointer: PluginMentionPointer): Promise<CotalMessage | undefined> {
    const reply = await this.parts.controlPlane.requestDelivery("readPluginMentionHistory", { ...pointer });
    if (!reply.ok) throw new Error(reply.error ?? "readPluginMentionHistory failed");
    const data = reply.data;
    if (!this.deps.isRecord(data) || !Object.hasOwn(data, "item")) throw new Error("invalid plugin mention history reply");
    if (data.item === null) return undefined;
    if (!this.deps.isRecord(data.item) || data.item.id !== pointer.message || data.item.channel !== pointer.channel ||
        data.item.space !== this.identity.space || !Array.isArray(data.item.parts)) throw new Error("invalid plugin mention history reply");
    return data.item as unknown as CotalMessage;
  }

  /** Daemon-only exact filtered read. Missing positions cannot slide forward to another post. */
  async exactPluginHistory(pointer: PluginMentionPointer): Promise<CotalMessage | undefined> {
    if (!this.conn.nc || !this.conn.jsm) throw new Error(this.deps.notLiveMsg());
    const route = endpointChannelRoute(this.identity.space, this.conn.pluginChannelsEnabled, pointer.channel);
    if (route.kind === "chat") throw new Error("plugin history requires isolated channel routing");
    const subject = route.subject("*", "*");
    const signal = AbortSignal.timeout(4000);
    const reader = await this.acquireHistoryReader(this.conn.nc, this.conn.jsm, route.stream, signal);
    try {
      const rows = await this.drainWindow(reader, [subject], pointer.seq, pointer.seq, 1, signal);
      const row = rows[0];
      return row?.seq === pointer.seq && subjectMatches(subject, row.subject) && row.msg.id === pointer.message &&
        row.msg.channel === pointer.channel && row.msg.space === this.identity.space ? row.msg : undefined;
    } finally {
      this.releaseHistoryReader(reader);
    }
  }

  /** Fetch recent DMs (any sender→any recipient) from the space's DM backlog. `signal` cancels the
   *  active pull. `throwOnDenied` distinguishes a broker permission refusal from an empty page. */
  async dmHistory(opts?: { limit?: number; signal?: AbortSignal; throwOnDenied?: boolean }): Promise<HistoryMessage[]> {
    try {
      // every inst.<recipOwner>.<recipActor>.<sndOwner>.<sndActor> DM — the whole DM subtree (god-view)
      return (await this.streamHistory(
        dmStream(this.identity.space),
        [`${spacePrefix(this.identity.space)}.inst.>`],
        opts?.limit ?? 100,
        undefined,
        opts?.signal,
      )).map((r) => r.msg);
    } catch (e) {
      if (!opts?.throwOnDenied && isPermissionDenied(e)) return [];
      throw e;
    }
  }

  /**
   * The `limit` MOST RECENT messages matching `subject`, oldest-first within the page.
   *
   * **This used to return the OLDEST N.** `js.consumers.get(stream, {...})` builds an ORDERED
   * consumer, which defaults to `DeliverPolicy.StartSequence` with `opt_start_seq: 1` — the very
   * beginning of the stream. Capping the fetch at `limit` therefore took the first N messages ever
   * sent, while this method is documented as "recent" and every caller (the dashboard feed, the
   * agent-facing history tools) presents the result as the latest. Confirmed live against a
   * 123-message channel: `limit=10` returned the ten oldest, not the ten newest.
   *
   * Fixing it by draining from the start and keeping the tail would be correct and ruinous: it
   * transfers the entire backlog to show one screen. Instead, find the newest matching sequence and
   * consume a WINDOW ending there, widening geometrically until the window holds `limit` matches.
   * A filtered subject's sequences are non-contiguous (other channels interleave in the same
   * stream), so the window cannot be computed arithmetically. A FAILED attempt holds fewer than a
   * page by definition, so wasted transfer stays page-sized and geometric growth keeps the number of
   * attempts logarithmic. A channel with fewer than `limit` matches used to keep widening until
   * sequence 1 and drain the stream's whole retained set (#840). The walk now stops at the
   * subject's FIRST matching sequence (the mirror of the last-matching ceiling), probed on the
   * same CREATE surface, and only after a short drain so a dense page never pays for the floor.
   *
   * `before` pages toward the past: pass the `seq` of the oldest message you already have.
   */
  async streamHistory(
    stream: string,
    subjects: string[],
    limit: number,
    before?: number,
    signal?: AbortSignal,
    usePluralFilter?: boolean,
  ): Promise<{ seq: number; subject: string; msg: HistoryMessage }[]> {
    if (!this.conn.nc) throw new Error(this.deps.notLiveMsg());
    signal?.throwIfAborted();
    // A LIMIT THAT IS NOT A FINITE NUMBER HAS NO ANSWER, AND THE SEARCH BELOW CANNOT REFUSE IT.
    // Every comparison against NaN is false, so `limit <= 0` does not fire for one, and neither of
    // the widening loop's exits can ever be true either: `page.length >= NaN` is false forever and
    // `start === 1` compares against a `start` that is itself NaN. The loop does not return
    // everything, it never returns. Measured through the dashboard on a real broker: no answer
    // after 30s, and the abandoned read still consuming half a core fifteen seconds after its
    // caller had gone, while the process kept serving every other route so nothing announced it.
    // `Infinity` reaches the other end of the same hole: it passes the guard, `start` collapses to
    // 1, and `slice(-Infinity)` is the subject's whole retained set.
    // A caller that computed a limit it cannot state is told so, rather than handed a process that
    // quietly spins. `0` and negatives keep their existing meaning, an empty page.
    // A COUNT OF MESSAGES IS A WHOLE NUMBER THIS SERVER CAN COUNT EXACTLY, and the check sits ABOVE
    // the zero check on purpose: `-Infinity <= 0` is true, so a guard placed below it would fold a
    // limit nobody can answer into a silent empty page. `NaN` never returns (both widening exits
    // compare against it and are false forever). `Infinity` and any magnitude past the safe range
    // collapse `start` to 1. A fraction is the quietest of the set: the page is taken with
    // `slice(-limit)` and slice truncates toward zero, so any limit in (0,1) becomes `slice(0)` and
    // hands back the ENTIRE retained history. Measured on 30 retained: 0.5 and 0.9 both returned all
    // 30, and 2.5 returned 2, a page nobody asked for.
    if (!Number.isSafeInteger(limit))
      throw new Error(`history limit must be a whole number of messages this server can count exactly, received ${limit}`);
    if (limit <= 0) return [];
    const nc = this.conn.nc;
    let reader: HistoryReader | undefined;
    try {
      reader = await this.acquireHistoryReader(nc, this.conn.jsm ?? (this.conn.jsm = await jetstreamManager(nc)), stream, signal);
      reader.usePluralFilter = usePluralFilter;
      // THE EXACT CEILING, on the already-granted surface. A one-shot consumer with
      // `DeliverPolicy.Last` plus this subject's filter reports the newest MATCHING sequence, and its
      // `num_pending` of zero means the channel is genuinely empty. Using the STREAM's last sequence
      // instead (which is all `STREAM.INFO` offers) was a loose upper bound, and on a quiet channel
      // in a busy stream the gap between the two is the whole problem: every window near the stream
      // head is empty, so the search widened over and over before finding anything.
      //
      // Deliberately NOT `getMessage({ last_by_subj })`, which would be the obvious way to ask: it
      // needs `$JS.API.STREAM.MSG.GET`, which read credentials do not hold. That grant hole already
      // shipped once from this function and turned every non-admin history read into an empty list.
      const ceiling = before !== undefined ? before - 1 : await this.lastMatchingSeq(reader, subjects, signal);
      if (ceiling < 1) return [];

      // Widen from the exact ceiling until a window holds a full page, or until the window IS the
      // whole subject. Draining each attempt is bounded, and that is the point: a window only fails
      // when it holds FEWER than `limit` matches, so every wasted drain moves less than one page.
      // Geometric growth keeps the number of attempts logarithmic, so total wasted transfer is a
      // small multiple of a page.
      //
      // THE FIRST WINDOW IS ONE PAGE WIDE, NOT FOUR. It used to open at `limit * 4` on the reasoning
      // that a filtered subject is sparse inside its stream and a wider first look would land the
      // page in one drain. That is true for one channel of a busy stream and false for a subject
      // that IS most of its stream, and the second case is the one a whole-backlog read takes: the
      // window succeeds on the first attempt and drains four pages to keep one, because
      // `drainWindow` delivers everything in the window and keeps the tail. Measured on `/api/dms`
      // at limit 500 against a 2500-message backlog: 1,995,854 to 1,995,859 bytes moved across
      // four runs to return a 346,001-byte page, and 8161ms to 8753ms on that link, so all four
      // missed the dashboard's 8000ms deadline with nothing else on the connection (Cotal #1210).
      // That cost does not keep growing with the backlog, and saying it did was wrong: the old first
      // span was `max(limit * 4, 64)`, so at limit 500 it is 2000 messages, and ANY backlog of 2000
      // or more drains the same 2000-message window. The point is that the window, not the backlog,
      // sets the cost, and four pages to return one is already past the deadline on this link for
      // every such deployment. One page wide makes the
      // SUCCESSFUL drain
      // obey the same bound the failed ones already promised: it moves at most one page. A sparse
      // subject pays one more widening step for that, which is four round trips against a transfer
      // several times the size of the answer.
      //
      // A SHORT PAGE is either "the channel is exhausted" or "the window is still above the
      // first match". Sequence 1 is the wrong floor for the first of those: three matches at
      // the high end of a busy stream are exhausted as soon as the window's lower edge passes
      // the subject's first matching sequence, and walking on to 1 re-reads everyone else's
      // retained set (#840). Probe that floor only after a short drain so a dense page (one
      // drain, full) never pays for it. The remaining unbounded-looking case is a subject
      // whose FIRST match really is near sequence 1; that span is the channel's own, not the
      // stream's.
      let span = Math.max(limit, 64);
      let floor = 1;
      let floorKnown = false;
      for (;;) {
        signal?.throwIfAborted();
        const start = Math.max(floor, ceiling - span + 1);
        const page = await this.drainWindow(reader, subjects, start, ceiling, limit, signal);
        if (page.length >= limit) return page.slice(-limit);
        if (!floorKnown) {
          floor = Math.max(1, await this.firstMatchingSeq(reader, subjects, signal));
          floorKnown = true;
        }
        if (start <= floor) return page.slice(-limit);
        span *= 4;
      }
    } catch (e) {
      // NARROW. This catch is how the MSG.GET grant bug shipped: it turned a Permissions Violation
      // into an empty history, so every non-admin read looked exactly like a quiet channel, and the
      // smokes stayed green because they run as admin against a local broker. Emitting on the error
      // event is not enough either — callers consume the RETURN VALUE, and the dashboard renders
      // empty regardless of what an operator log says.
      //
      // So only one thing may still produce an empty result here: the stream does not exist (a space
      // with no history yet). Anything else — a denial, a timeout, a 503, a protocol or
      // consumer-create failure — is raised, because "no history" and "I could not read the history"
      // are different answers and only one of them is safe to render as an empty conversation.
      const msg = String((e as { message?: unknown } | null)?.message ?? "");
      if (/stream not found/i.test(msg) || (e as { code?: number } | null)?.code === 404) return [];
      throw e;
    } finally {
      if (reader) this.releaseHistoryReader(reader);
    }
  }

  /** This connection's history-reader id, the key of its credential's reader deletes
   *  ({@link historyReaderConsumer}). A static credential's is its connId, the nkey it signs with.
   *  Under the auth callout the connId is the inbox nonce this client chose, so the callout keys the
   *  deletes on {@link calloutReaderId} instead: the server's id and the client id it assigned this
   *  connection, which the client reads from the server's INFO and does not choose. */
  historyReaderId(nc: NatsConnection): string {
    if (!this.identity.userMode) return this.identity.connId;
    const info = nc.info;
    if (!info) throw new Error("history: the server has not sent its INFO, so this connection has no history reader id yet");
    return calloutReaderId(info.server_id, info.client_id);
  }

  /** Take one of this connection's history-reader names on `stream` ({@link historyReaderConsumer})
   *  for one read. The read holds the name for its whole walk and creates and deletes a consumer
   *  under it at each step, so this connection keeps at most {@link HISTORY_READERS} reader consumers
   *  on a stream (#4123). A read past that many waits for a name, and `signal` ends the wait. A
   *  reconnect under the auth callout changes the reader id, and reads from then on take the new
   *  id's names. */
  async acquireHistoryReader(
    nc: NatsConnection,
    jsm: JetStreamManager,
    stream: string,
    signal?: AbortSignal,
  ): Promise<HistoryReader> {
    for (;;) {
      signal?.throwIfAborted();
      const readerId = this.historyReaderId(nc);
      let pool = this.historyReaderSlots.get(stream);
      if (pool?.readerId !== readerId) {
        pool = { readerId, free: Array.from({ length: HISTORY_READERS }, (_, i) => HISTORY_READERS - 1 - i), held: 0, waiting: [], refusedUntil: 0 };
        this.historyReaderSlots.set(stream, pool);
      }
      // A read here would leave one more reader it may not delete, so it fails before creating one.
      if (pool.refusedUntil > Date.now()) throw this.readerDeleteRefused(stream);
      const slot = pool.free.pop();
      if (slot !== undefined) {
        pool.held++;
        return { nc, js: jetstream(nc), jsm, stream, pool, slot, name: historyReaderConsumer(readerId, slot), held: true, left: false };
      }
      // No read here holds a name, so none will come back from one: every name is set aside (see
      // openHistoryReader and closeHistoryReader). Waiting would hang until those expire.
      if (pool.held === 0)
        throw new Error(`history: every history reader name this connection has on ${stream} is set aside, held by a consumer it did not create (another process using the same credential, or one that stopped mid-read) or by a reader it could not confirm deleted; they expire ${HISTORY_READER_INACTIVE_MS / 60_000} minutes after their last use`);
      const waitOn = pool;
      await new Promise<void>((resolve, reject) => {
        const wake = () => { signal?.removeEventListener("abort", stop); resolve(); };
        const stop = () => { waitOn.waiting.splice(waitOn.waiting.indexOf(wake), 1); reject(abortReason(signal)); };
        waitOn.waiting.push(wake);
        signal?.addEventListener("abort", stop, { once: true });
      });
    }
  }

  /** Give a read's history-reader name back and wake one read waiting for a name. A name whose
   *  delete failed is set aside instead. */
  releaseHistoryReader(reader: HistoryReader): void {
    if (!reader.held) return;
    reader.held = false;
    const pool = reader.pool;
    pool.held--;
    if (!reader.left) { pool.free.push(reader.slot); pool.waiting.shift()?.(); return; }
    this.setAsideHistoryReader(pool, reader.slot);
    // Every waiter checks again, so one that no running read can now serve fails instead of hanging.
    if (pool.held === 0) for (const wake of pool.waiting.splice(0)) wake();
  }

  /** Keep `slot` out of use until a consumer under it would have expired, then free it. */
  setAsideHistoryReader(pool: HistoryReaderSlots, slot: number): void {
    setTimeout(() => { pool.free.push(slot); pool.waiting.shift()?.(); }, HISTORY_READER_INACTIVE_MS).unref();
  }

  /** Create the reader consumer for one step of a read, under the read's name. It is a plain pull
   *  consumer: an nats.js ordered consumer renames itself on every rebuild, and the observer and admin
   *  credentials may delete only these exact names.
   *
   *  Every create carries a fresh description. NATS answers a create whose config equals the existing
   *  consumer's with that consumer, delivery state and all (measured on nats-server 2.15), and a read
   *  repeats the same config on the same name. Without the description a reader left under the name
   *  would come back as if new: a `DeliverPolicy.Last` reader that already delivered its message
   *  reports nothing pending, which reads as an empty channel. With it, a create on a name in use is
   *  refused, and a consumer that does not carry this step's description is never used.
   *
   *  A consumer already under the name is never deleted, whoever left it: another holder of this
   *  credential, a process that stopped mid-read, or this endpoint when a delete's answer was lost and
   *  the name was taken again since. The read moves to a free name, and the taken one stays out of use
   *  until such a consumer would have expired. */
  async openHistoryReader(reader: HistoryReader, config: Partial<ConsumerConfig>): Promise<Consumer> {
    // A scoped read uses the filter-bearing API subject. A split plural batch keeps its original
    // stream-wide CREATE grant, but NATS uses the single-filter pull path for a one-element list.
    if (config.filter_subjects?.length === 1 && !reader.usePluralFilter) {
      const { filter_subjects, ...rest } = config;
      config = { ...rest, filter_subject: filter_subjects[0] };
    }
    const pool = reader.pool;
    for (;;) {
      // A reconnect under the auth callout moved this connection to new reader names, and its
      // credential may no longer delete this one. Creating under it would leave the reader behind.
      if (this.historyReaderId(reader.nc) !== pool.readerId)
        throw new Error(`history: the connection was re-established during the read on ${reader.stream}, so its history reader names changed; the read is not served`);
      const description = `cotal history read ${randomUUID()}`;
      let info: ConsumerInfo | undefined;
      try {
        info = await reader.jsm.consumers.add(reader.stream, {
          ...config,
          name: reader.name,
          description,
          ack_policy: AckPolicy.None,
          max_deliver: 1,
          mem_storage: true,
          num_replicas: 1,
          inactive_threshold: nanos(HISTORY_READER_INACTIVE_MS),
        });
      } catch (e) {
        if (!isConsumerAlreadyExists(e)) throw e;
      }
      if (info?.config.description === description) return reader.js.consumers.getConsumerFromInfo(info);
      this.setAsideHistoryReader(pool, reader.slot);
      const next = pool.free.pop();
      if (next === undefined) {
        // The read ends holding no name. Every waiter checks again, so one that no running read can
        // now serve fails instead of hanging.
        reader.held = false;
        pool.held--;
        for (const wake of pool.waiting.splice(0)) wake();
        throw new Error(`history: reader ${reader.name} on ${reader.stream} is held by a consumer this read did not create, and no other reader name is free`);
      }
      reader.slot = next;
      reader.name = historyReaderConsumer(pool.readerId, next);
    }
  }

  /** Delete the read's reader consumer; already gone is the same outcome. A failed delete may still
   *  have run with its answer lost, and the name may be taken again before this endpoint could tell,
   *  so the name is set aside when the read gives it back rather than deleted again later. A refused
   *  delete means the credential was minted before the observer and admin profiles held their reader
   *  deletes. Each read would then leave a reader for the inactive threshold, which is how a polling
   *  dashboard filled the stream's consumer limit (#4123), so the read fails and says to remint
   *  rather than leak quietly, and reads on the stream fail at once until that reader expires. */
  async closeHistoryReader(reader: HistoryReader): Promise<void> {
    try { await reader.jsm.consumers.delete(reader.stream, reader.name); }
    catch (e) {
      if (isConsumerNotFound(e)) return;
      reader.left = true;
      // No `cause`: a permission-shaped cause would let streamHistory read this as the admin-only
      // DM denial and return an empty page.
      if (this.deps.isPublishPermissionDenied(e)) {
        if (this.historyReaderId(reader.nc) !== reader.pool.readerId)
          throw new Error(`history: the connection was re-established during the read on ${reader.stream}, so it may no longer delete its reader ${reader.name}, which expires on its own; the read is not served`);
        reader.pool.refusedUntil = Date.now() + HISTORY_READER_INACTIVE_MS;
        throw this.readerDeleteRefused(reader.stream);
      }
      throw e;
    }
  }

  readerDeleteRefused(stream: string): Error {
    return new Error(`history: this credential may not delete its own history readers on ${stream}; it predates the observer and admin reader-delete grant, so remint it`);
  }

  /** The newest stream sequence matching `subject`, or 0 when the subject has no messages.
   *
   *  One reader consumer at `DeliverPolicy.Last` with this subject's filter: its `num_pending`
   *  (available from the create, before anything is delivered) is 0 for an empty subject, and
   *  otherwise one message carries the sequence. Same CREATE/INFO/NEXT/DELETE surface `drainWindow`
   *  already uses, so no broker authority is added. */
  async lastMatchingSeq(
    reader: HistoryReader,
    subjects: string[],
    signal?: AbortSignal,
  ): Promise<number> {
    signal?.throwIfAborted();
    const consumer = await this.openHistoryReader(reader, {
      filter_subjects: subjects,
      deliver_policy: DeliverPolicy.Last,
    });
    try {
      // Bind-time zero is the ONLY thing that means "this subject has no messages".
      if ((await consumer.info(true)).num_pending === 0) return 0;
      signal?.throwIfAborted();
      const iter = await consumer.fetch({ max_messages: 1 });
      const stop = () => iter.stop(abortReason(signal));
      signal?.addEventListener("abort", stop, { once: true });
      try {
        signal?.throwIfAborted();
        for await (const m of iter) return m.seq;
      } finally {
        signal?.removeEventListener("abort", stop);
        iter.stop();
      }
      // Bind said a message was pending and none arrived. The pinned client's pull iterator ends
      // CLEANLY when the connection closes ("we don't propagate the error here"), so this is what a
      // dropped link looks like from here. Returning 0 would make the caller report an empty
      // channel, which is the same "could not read means no history" lie the narrowed catch above
      // exists to stop.
      throw new Error(`history: the broker reported messages on ${subjectLabel(subjects)} but delivered none - the read was cut short, not empty`);
    } finally {
      await this.closeHistoryReader(reader);
    }
  }

  /** The oldest stream sequence matching `subject`, or 0 when the subject has no messages.
   *  Mirror of {@link lastMatchingSeq}: same CREATE/INFO/NEXT/DELETE surface, `DeliverPolicy.All`
   *  instead of `Last`, first delivered seq instead of last. Read credentials already hold this. */
  async firstMatchingSeq(
    reader: HistoryReader,
    subjects: string[],
    signal?: AbortSignal,
  ): Promise<number> {
    signal?.throwIfAborted();
    const consumer = await this.openHistoryReader(reader, {
      filter_subjects: subjects,
      deliver_policy: DeliverPolicy.All,
    });
    try {
      if ((await consumer.info(true)).num_pending === 0) return 0;
      signal?.throwIfAborted();
      const iter = await consumer.fetch({ max_messages: 1 });
      const stop = () => iter.stop(abortReason(signal));
      signal?.addEventListener("abort", stop, { once: true });
      try {
        signal?.throwIfAborted();
        for await (const m of iter) return m.seq;
      } finally {
        signal?.removeEventListener("abort", stop);
        iter.stop();
      }
      throw new Error(`history: the broker reported messages on ${subjectLabel(subjects)} but delivered none - the read was cut short, not empty`);
    } finally {
      await this.closeHistoryReader(reader);
    }
  }

  /** Drain every message matching `subject` with sequence in `[start, ceiling]`, oldest-first.
   *  One reader consumer, one batched pull — `AckPolicy.None`, so no per-message ack
   *  round trip. Fetches exactly the pending count so it returns as soon as the window is
   *  delivered rather than blocking for the pull's full expiry. */
  async drainWindow(
    reader: HistoryReader,
    subjects: string[],
    start: number,
    ceiling: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ seq: number; subject: string; msg: HistoryMessage }[]> {
    signal?.throwIfAborted();
    const out: { seq: number; subject: string; msg: HistoryMessage }[] = [];
    const consumer = await this.openHistoryReader(reader, {
      filter_subjects: subjects,
      deliver_policy: DeliverPolicy.StartSequence,
      opt_start_seq: start,
    });
    try {
      // A freshly created consumer already carries its ConsumerInfo, so read the CACHED copy: the
      // explicit uncached `info()` this used to call was a round trip for data we already had.
      const pending = (await consumer.info(true)).num_pending;
      if (pending === 0) return out;
      signal?.throwIfAborted();
      // Keep only a small rolling buffer in flight. Stopping a client iterator cannot unsend bytes the
      // broker already committed to that pull request, so fetching the whole page let an aborted history
      // read keep filling a constrained shared connection and starve the next dashboard poll. `consume`
      // replenishes this bounded buffer as it is read, so large pages still complete without committing
      // all of their bytes to the connection up front.
      const iter = await consumer.consume({ max_messages: Math.min(pending, 32) });
      const stop = () => iter.stop(abortReason(signal));
      signal?.addEventListener("abort", stop, { once: true });
      // PROVE THE WINDOW COMPLETED. The pull iterator ends cleanly on a dropped connection, so a
      // close after three of ten deliveries would otherwise return a convincing three-message page.
      // The window is done when we have reached its upper bound or consumed everything bind said
      // was pending; anything else is a cut-short read and must say so.
      let delivered = 0;
      let complete = false;
      try {
        signal?.throwIfAborted();
        for await (const m of iter) {
          delivered++;
          // A plain consumer does not rebuild itself the way an ordered one did, so a gap in its
          // delivery sequence is a message this page would silently lack.
          if (m.info.deliverySequence !== delivered)
            throw new Error(`history: delivery ${m.info.deliverySequence} arrived where ${delivered} was due on ${subjectLabel(subjects)} - the window has a gap, so the page is not served`);
          if (m.seq >= ceiling) { // reached the page's upper bound
            if (m.seq === ceiling) {
              const msg = this.deps.decodeHistory(m);
              if (msg) out.push({ seq: m.seq, subject: m.subject, msg });
            }
            complete = true;
            break;
          }
          const msg = this.deps.decodeHistory(m);
          if (msg) {
            out.push({ seq: m.seq, subject: m.subject, msg });
            if (out.length > limit) out.shift();
          }
          if (delivered >= pending) { complete = true; break; }
        }
      } finally {
        signal?.removeEventListener("abort", stop);
        iter.stop();
      }
      if (!complete)
        throw new Error(`history: read ${delivered} of ${pending} messages on ${subjectLabel(subjects)} before the stream ended early - the window was cut short, not empty`);
      return out;
    } finally {
      // DELETE THE READER. Left alone it would stay for its inactive threshold, and the widening
      // search can run several steps per call while a polling dashboard repeats every call on each
      // poll. The observer and admin profiles used to hold no delete at all (#691), so a dashboard
      // polling every ten seconds filled the stream's consumer limit and every later read failed
      // (#4123). Each reader now goes when its step ends.
      await this.closeHistoryReader(reader);
    }
  }

  /**
   * Read retained chat history on ONE channel subject through a name-scoped, single-filter
   * EPHEMERAL pull consumer — the broker-contained replacement for the removed Direct Get. The
   * create rides `$JS.API.CONSUMER.CREATE.<CHAT>.<chathist_id>.<subject>`, whose trailing filter
   * token nats-server pins to the request body (JSConsumerCreateFilterSubjectMismatchErr, code
   * 10131) — so an agent can only ever replay a channel its `allowSubscribe` grants. Single filter
   * only (plural isn't ACL-constrainable); `AckPolicy.None` + `mem_storage` so it leaves no durable
   * state, and it is deleted right after. Returns raw messages in stream order from `start`,
   * or hands off each page without retaining it. Stops after `untilSeq` (inclusive) or `limit`.
   * The per-instance name means
   * calls must be serial — every reader here awaits to completion, so they are.
   */
  private collectHistory(
    subject: string,
    start: { seq: number } | { time: Date } | { last: true },
    opts: ChatHistoryRead = {},
    stream = chatStream(this.identity.space),
  ): Promise<JsMsg[]> {
    // Serialize on the per-instance lock: the fixed `chathist_<id>` name means two concurrent reads
    // (recall + join-backfill + drop-marker can race in-process) would delete/recreate the consumer
    // under each other and cross-feed results. The chain makes the "serial callers" assumption true.
    const run = this.histLock.then(() => this.collectHistoryInner(stream, subject, start, opts));
    this.histLock = run.catch(() => {}); // keep the chain alive on error
    return run;
  }

  private async collectHistoryInner(
    stream: string,
    subject: string,
    start: { seq: number } | { time: Date } | { last: true },
    opts: ChatHistoryRead = {},
  ): Promise<JsMsg[]> {
    const { nc, js, jsm } = this.conn;
    if (!nc || !jsm || !js) throw new Error(this.deps.notLiveMsg());
    const name = chatHistDurable(this.identity.owner, this.identity.actor, this.deps.requireLifecycleUid("chat history reads"));
    const out: JsMsg[] = [];
    let matched = 0;
    // Clear any consumer leaked by a crashed prior read before re-creating it with THIS read's
    // single filter (the read ACL is enforced at create — see the doc above).
    const remove = async () => {
      try { await jsm.consumers.delete(stream, name); }
      catch (error) { if (!isConsumerNotFound(error) && !isStreamNotFound(error)) throw error; }
    };
    const open = async (after?: number) => {
      await remove();
      await jsm.consumers.add(stream, {
        name,
        filter_subject: subject,
        ack_policy: AckPolicy.None,
        mem_storage: true,
        inactive_threshold: nanos(30_000),
        ...(after !== undefined || "seq" in start
          ? { deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: after !== undefined ? after + 1 : (start as { seq: number }).seq }
          : "time" in start
            ? { deliver_policy: DeliverPolicy.StartTime, opt_start_time: start.time.toISOString() }
            : { deliver_policy: DeliverPolicy.Last }),
      });
      return js.consumers.get(stream, name);
    };
    const active = () => {
      if (nc.isClosed() || this.conn.nc !== nc) throw new Error(this.deps.notLiveMsg());
      return opts.active?.() ?? true;
    };
    let page: JsMsg[] = opts.visitPage ? [] : out;
    const visit = async () => {
      if (!opts.visitPage || page.length === 0) return;
      const visited = page;
      page = [];
      await opts.visitPage(visited);
    };
    try {
      try {
        for await (const m of readStored(nc, open, active, visit)) {
          if (opts.untilSeq !== undefined && m.seq > opts.untilSeq) break;
          // Recheck the subject even when the broker's filter holds the same boundary.
          if (subjectMatches(subject, m.subject)) {
            page.push(m);
            if (opts.limit !== undefined && ++matched >= opts.limit) break;
          }
          // Nothing after this one belongs to the read, so another pull could only fail it.
          if (m.seq === opts.untilSeq) break;
        }
      } finally {
        await visit();
      }
    } finally {
      if (!nc.isClosed() && this.conn.nc === nc) await remove();
    }
    return out;
  }

  async channelFrontier(channel: string): Promise<number> {
    const route = endpointChannelRoute(this.identity.space, this.conn.pluginChannelsEnabled, channel);
    if (route.kind === "chat") return this.parts.consumers.chatFrontier();
    await this.parts.consumers.manager();
    const rows = await this.collectHistory(route.subject("*", "*"), { last: true }, { limit: 1 }, route.stream);
    return rows[0]?.seq ?? 0;
  }

  async pluginJoinFrontier(channel: string): Promise<number | undefined> {
    try { return await this.channelFrontier(channel); }
    catch (error) {
      if (isPermissionDenied(error) || isStreamNotFound(error)) throw error;
      this.deps.emit("warning", error);
      // Zero is a successful read of an empty channel, not a recovery position for a failed read.
      return undefined;
    }
  }

  /** Read plugin posts from their authoritative stream, without a stored-copy ACK. */
  async recoverPluginHistory(channel: string, after: number, through: number, stillJoined: () => boolean): Promise<boolean> {
    return after >= through || (await this.emitPluginHistory(channel, { seq: after + 1 }, through, stillJoined, false)) !== undefined;
  }

  private async emitPluginHistory(channel: string, start: { seq: number } | { time: Date }, through: number,
    stillJoined: () => boolean, initialReplay: boolean): Promise<number | undefined> {
    const route = endpointChannelRoute(this.identity.space, this.conn.pluginChannelsEnabled, channel);
    if (route.kind === "chat" || through < 1) return 0;
    const subject = route.subject("*", "*");
    const receipts = this.parts.consumers.pluginReceiptSnapshot(channel);
    let rows: JsMsg[];
    try { rows = await this.collectHistory(subject, start, { untilSeq: through }, route.stream); }
    catch (error) {
      if (isPermissionDenied(error) || isStreamNotFound(error)) throw error;
      this.deps.emit("warning", error);
      return undefined;
    }
    const delivery: Delivery = { ack: () => {}, nak: () => {}, durable: false };
    let emitted = 0;
    for (const row of rows) {
      if (!stillJoined()) break;
      const msg = this.deps.decodeHistory(row);
      if (!msg || msg.from.id === this.identity.card.id) continue;
      if (receipts.has(JSON.stringify([row.subject, msg.id])) ||
          !this.parts.consumers.recordPluginReceipt(channel, row.subject, msg.id)) continue;
      this.deps.emit("message", msg, delivery, {
        historical: initialReplay || Date.now() - msg.ts > PLUGIN_CHANNEL_CATCHUP_AGE_MS, kind: "channel",
        ...(initialReplay ? { backlog: true } : storedLongAgo(row)),
      } satisfies MessageMeta);
      if (++emitted % 128 === 0) await delay(0);
    }
    return emitted;
  }

  /** Replay the union of the group's policy windows through its broadest broker-authorized filter.
   *  A preservation floor replaces the time windows. The live tail owns posts beyond the join frontier. */
  private async backfillChannel(
    group: ReplayFilter[], previous: ReplayFilter[], floorSeq?: number,
    runtime?: { checkpoint: RuntimeReplay; active: () => boolean },
  ): Promise<number> {
    const filter = group[0]!;
    const { subject } = filter;
    const covered = group.slice(1);
    const upToSeq = group.reduce((max, entry) => Math.max(max, entry.frontier), 0);
    const since = group.reduce((min, entry) => Math.min(min, entry.since), filter.since);
    const resumeSeq = runtime?.checkpoint.seq || floorSeq;
    if (resumeSeq !== undefined && resumeSeq >= upToSeq) return 0;
    const start =
      resumeSeq !== undefined ? { seq: resumeSeq + 1 } : since === 0 ? { seq: 1 } : { time: new Date(since) };
    const joined = (entry: ReplayFilter) => runtime ? runtime.active() : this.identity.channels.includes(entry.channel);
    const active = () => !this.lifecycle.stopped && group.some(joined);
    const noop: Delivery = { ack: () => {}, nak: () => {}, durable: false };
    const nc = this.conn.nc;
    let n = 0;
    let examined = 0;
    const visitPage = async (page: readonly JsMsg[]) => {
      for (const sm of page) {
        if (!active()) break;
        examined = sm.seq;
        if (runtime) runtime.checkpoint.seq = sm.seq;
        const inWindow = (entry: ReplayFilter) => sm.seq <= entry.frontier &&
          (entry.since === 0 || sm.time.getTime() >= entry.since);
        if (!(joined(filter) && inWindow(filter)) && !covered.some(entry =>
          joined(entry) && inWindow(entry) && subjectMatches(entry.subject, sm.subject))) continue;
        // Incomparable patterns can overlap without either authorizing the union as a broker filter.
        if (previous.some(entry => joined(entry) && inWindow(entry) && subjectMatches(entry.subject, sm.subject))) continue;
        if (this.emitReplay(sm, noop, runtime?.checkpoint.liveIds)) n++;
      }
      // Yield even when all the frames on this page were skipped.
      await yieldToLoop();
    };
    try {
      await this.collectHistory(subject, start, { untilSeq: upToSeq, active, visitPage });
    } catch (error) {
      if (!active()) return n;
      // An interrupted boot must retry, but an ordinary read failure does not prevent binding.
      const binds = !runtime && !isPermissionDenied(error) && this.conn.nc === nc && !nc?.isClosed();
      const unread = binds ? group.filter((entry) => joined(entry) && examined < entry.frontier).map((entry) => entry.channel) : [];
      this.deps.emitReplayError(unread.length ? new EarlierPostsUnreadError(unread, error) : error as Error);
      if (isPermissionDenied(error)) throw error;
      if (binds) {
        for (const entry of group) entry.frontier = Math.min(entry.frontier, examined);
        return n;
      }
      throw new Error(`channel history replay did not complete. Delivered ${n} messages before the read ended.`, { cause: error });
    }
    return n;
  }

  /** Resume from the original replay window and checkpoint through this attempt's frontier. */
  async backfillRuntimeJoin(channel: string, checkpoint: RuntimeReplay, active: () => boolean): Promise<number> {
    const policy = await this.joinPolicyFresh(channel);
    if (!policy.replay || !active()) return 0;
    const since = policy.windowMs === undefined ? 0 : Math.max(0, checkpoint.beganAt - policy.windowMs);
    const filter = { channel, subject: chatSubject(this.identity.space, "*", "*", channel), frontier: checkpoint.through, since };
    return this.backfillChannel([filter], [], undefined, { checkpoint, active });
  }

  private emitReplay(sm: JsMsg, noop: Delivery, liveIds?: Set<string>): boolean {
    if (hasStoredOrigin(sm.headers)) return false;
    let msg: CotalMessage;
    try {
      msg = sm.json<CotalMessage>();
    } catch {
      return false; // skip undecodable
    }
    // Same authenticity guard as the tail; skip our own echoes in history.
    if (!this.deps.isRecord(msg) || !this.deps.isUsableMessageId(msg.id)) return false;
    const parsed = parseSubject(sm.subject);
    if (!parsed || !this.deps.isFromSubjectSender(msg, parsed) || msg.from.id === this.identity.card.id) return false;
    if (liveIds?.delete(msg.id)) return false;
    this.deps.emit("message", this.deps.authenticatedMessage(msg, parsed), noop, { historical: true, backlog: true, kind: "channel" } satisfies MessageMeta);
    return true;
  }

  /**
   * Replay-gated pull of a channel's retained ambient from `sinceSeq` (exclusive) forward — the
   * focus-recall read behind `cotal_inbox`. Returns the messages (NOT emitted — this is a pull,
   * not a push into context) plus `dropped: true` when the window may not be complete: the stream's
   * limits may have removed posts after the watermark ({@link chatMayHaveLost}: a sender at the
   * per-sender limit, or the stream's oldest post already past the watermark), or replay is off
   * for the channel below. Either way the caller must say so rather than silently reporting an
   * empty, complete window. `seqs[i]` is the chat
   * stream sequence of `messages[i]`, the one identity two identical messages do not share.
   * `unanswered` is true when no history read answered (replay is off, or the read failed), so
   * `messages` says nothing about what the channel retains.
   *
   * Honors the **same** per-channel replay gate as join-backfill ({@link joinPolicyFresh}): a
   * `replay=off` channel returns no messages, so `focus` can't become a history bypass for a
   * channel that denies replay to everyone else (the read ACL bounds *which* channels recall can
   * touch; this app gate bounds *whether* a permitted channel replays). Ingest still ack-drops
   * focus-mode ambient/mentions on this channel on the promise that they stay recallable (#977) —
   * the gate means that promise cannot be kept, so it reports `dropped: true` rather than pretend
   * the window was empty and complete.
   */
  async recallChannel(
    channel: string,
    sinceSeq: number,
  ): Promise<{ messages: CotalMessage[]; seqs: number[]; dropped: boolean; unanswered: boolean }> {
    if (!this.conn.jsm) throw new Error(this.deps.notLiveMsg());
    if (!isConcreteChannel(channel)) return { messages: [], seqs: [], dropped: false, unanswered: true };
    const policy = await this.joinPolicyFresh(channel);
    if (!policy.replay) return { messages: [], seqs: [], dropped: true, unanswered: true };
    const route = endpointChannelRoute(this.identity.space, this.conn.pluginChannelsEnabled, channel);
    const subject = route.subject("*", "*");
    let raw: JsMsg[];
    try {
      raw = await this.collectHistory(subject, { seq: sinceSeq + 1 }, {}, route.stream);
    } catch (e) {
      this.deps.emitReplayError(e as Error);
      if (isPermissionDenied(e)) throw e;
      return { messages: [], seqs: [], dropped: true, unanswered: true };
    }
    const collected: CotalMessage[] = [];
    const seqs: number[] = [];
    for (const sm of raw) {
      if (hasStoredOrigin(sm.headers)) continue;
      let msg: CotalMessage;
      try {
        msg = sm.json<CotalMessage>();
      } catch {
        continue; // skip undecodable
      }
      // Same authenticity guard as the tail/backfill; skip our own echoes.
      if (!this.deps.isRecord(msg) || !this.deps.isUsableMessageId(msg.id)) continue; // malformed envelope (SPEC sec 5) — recall skips
      const parsed = parseSubject(sm.subject);
      if (!parsed || !this.deps.isFromSubjectSender(msg, parsed) || msg.from.id === this.identity.card.id) continue;
      collected.push(this.deps.authenticatedMessage(msg, parsed));
      seqs.push(sm.seq);
    }
    let dropped: boolean;
    try {
      // Plugin credentials cannot read stream-wide retention metadata. A gap before the first
      // retained post may reflect eviction, so report it as possibly incomplete.
      //
      // EVERY FETCHED ROW IS CHECKED AT ITS OWN POSITION, returned or not. The test this replaced
      // read only the returned positions, `seqs`. A discarded row below a returned one, or a window
      // of discarded rows only, then read as possible loss with nothing lost. A hole above the last
      // returned row, below a discarded one, went unreported when the returned rows below it ran
      // from `sinceSeq + 1`; otherwise that test reported it. Counting every fetched row reads
      // a contiguous window holding discarded rows as intact (G1 to G3 in
      // `packages/core/smoke/plugin-channel-recall.smoke.ts`) and reports that hole (G5 there).
      //
      // AN EARLIER TEST, OLDER THAN THE `seqs` ONE, read `raw[0]` alone. A discarded message at
      // `sinceSeq + 1` satisfied it on behalf of everything above, and a peer's message evicted
      // there went unreported: a silent loss below a fetched row, which this read must never have.
      // Reproduced in the same suite (section B), where the reader's own post takes `sinceSeq + 1`
      // and an evicted peer post above it returned `dropped: false`.
      //
      // THE WHOLE WINDOW IS TESTED, NOT ITS HEAD. A head-only test reports a gap before the first
      // returned message and says nothing about a gap between the second and the third, so the same
      // eviction was reported or hidden depending on where it fell. Measured: with the watermark at
      // 1 and this channel's own message at 3 evicted, the read returned `seqs [2,4,5]` and
      // `dropped: false`, every control green. The window is intact only when the fetched rows run
      // from `sinceSeq + 1` with nothing missing: `raw[i]` at `sinceSeq + 1 + i`, across all pages.
      //
      // This reports a gap it cannot attribute. A plugin channel shares one stream with every other
      // plugin channel in its space, so a position missing from this window may be another
      // channel's message rather than a loss of this one. Over-reporting was already this read's
      // behaviour at the head and it is the safe direction; the unsafe one is answering `false`
      // over a gap between fetched positions, which is what this replaces. Attribution needs the
      // daemon-side interval walk.
      //
      // A discarded row counts at its broker position only. It proves that position is occupied,
      // never who wrote it, and gives no message and no entry in `seqs`. So `seqs` can be empty
      // with `dropped` false when the fetched rows run from `sinceSeq + 1` without a hole; rows
      // that start higher report possible loss. An empty `raw` keeps its old meaning: nothing
      // retained above the watermark, nothing claimed about it beyond today's answer.
      //
      // ON A PLUGIN CHANNEL `false` MEANS NO GAP WAS OBSERVED THROUGH THE LAST FETCHED POSITION.
      // There is no assurance beyond it: a removed post with nothing retained above it has no
      // witness.
      dropped = route.kind === "chat"
        ? await this.chatMayHaveLost(subject, sinceSeq)
        : raw.some((sm, i) => !Number.isSafeInteger(sm.seq) || sm.seq !== sinceSeq + 1 + i);
    } catch (e) {
      // Completeness could not be read, so the read is reported as unanswered: nothing settles on it.
      this.deps.emitReplayError(e as Error);
      if (isPermissionDenied(e)) throw e;
      return { messages: [], seqs: [], dropped: true, unanswered: true };
    }
    return { messages: collected, seqs, dropped, unanswered: false };
  }

  /** One page of an ordinary channel's retained posts, for an agent that asks. See {@link readChannelPosts}.
   *  Its broker reads take turns with the other reads of this reader's name ({@link collectHistory}). */
  async channelPosts(channel: string, options: ChannelPostsOptions): Promise<ChannelPostsPage> {
    assertValidChannel(channel);
    if (!isConcreteChannel(channel) || isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel))
      throw new Error(`#${channel} is not one ordinary channel, so its posts cannot be read a page at a time`);
    const subject = chatSubject(this.identity.space, "*", "*", channel);
    return readChannelPosts({
      policy: () => this.joinPolicyFresh(channel),
      held: async () => {
        if (!this.conn.jsm) throw new Error(this.deps.notLiveMsg());
        const { state } = await this.conn.jsm.streams.info(chatStream(this.identity.space), { subjects_filter: subject });
        return { first: state.first_seq, last: state.last_seq, count: Object.values(state.subjects ?? {}).reduce((sum, n) => sum + n, 0) };
      },
      read: (seq, untilSeq, visitPage, active) => this.collectHistory(subject, { seq }, { untilSeq, visitPage, active }),
      decode: this.deps.decodeHistory,
    }, options);
  }

  async dmHistoryOf(principals: readonly string[], opts?: { limit?: number; signal?: AbortSignal }): Promise<DmHistoryRead> {
    const keys = [...new Set(principals)].map((p) => {
      const key = parsePrincipalKey(p);
      if (!key) throw new Error(`dmHistoryOf: "${p}" is not a principal <owner>.<actor>`);
      return key;
    });
    if (!keys.length) return { state: "read", items: [] };
    const limit = opts?.limit ?? 100;
    const read = (subjects: string[]) => this.streamHistory(dmStream(this.identity.space), subjects, limit, undefined, opts?.signal);
    let rows: { seq: number; msg: HistoryMessage }[];
    try {
      // A consumer refuses overlapping filters, and a DM between two of these principals matches a
      // recipient filter and a sender filter, so each direction is its own read.
      rows = (await Promise.all([
        read(keys.map((k) => unicastRecvFilter(this.identity.space, k.owner, k.actor))),
        read(keys.map((k) => unicastSubject(this.identity.space, "*", "*", k.owner, k.actor))),
      ])).flat();
    } catch (e) {
      if (isPermissionDenied(e)) return { state: "denied", reason: (e as Error).message };
      throw e;
    }
    const bySeq = new Map(rows.map((r) => [r.seq, r.msg]));
    return { state: "read", items: [...bySeq].sort(([a], [b]) => a - b).slice(-limit).map(([, msg]) => msg) };
  }

  /** Phase 2 of a join — backfill each armed channel's history up to its frontier (replay-gated),
   *  AFTER the filter flip. `floorSeq`, when set, is this incarnation's last-consumed CHAT stream
   *  sequence before a preservation cut (SPEC-external, manager-recorded) — it bounds the read from
   *  below so a resumed seat does not re-read messages it already consumed. Only the boot-channel
   *  call site (`start()`) passes it; `joinChannel`'s mid-session call never does (a channel joined
   *  after the cut was never read by this incarnation, so its replay window is the join contract).
   *  Returns the total backfilled. */
  async backfillArmed(frontiers: Map<string, number>, floorSeq?: number): Promise<number> {
    const filters: ReplayFilter[] = [];
    const now = Date.now();
    let total = 0;
    for (const [channel, frontier] of frontiers) {
      if (isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel)) {
        total += await this.backfillPluginJoin(channel, frontier, this.parts.consumers.pluginReplayFence(channel));
        continue;
      }
      const policy = await this.joinPolicyFresh(channel);
      if (!policy.replay || !this.identity.channels.includes(channel)) continue;
      const since = floorSeq === undefined && policy.windowMs !== undefined ? Math.max(0, now - policy.windowMs) : 0;
      filters.push({ channel, subject: chatSubject(this.identity.space, "*", "*", channel), frontier, since });
    }
    const covers = (a: ReplayFilter, b: ReplayFilter) => patternCovers(a.channel, b.channel);
    const outer = filters.filter(b => !filters.some(a => a !== b && covers(a, b)));
    const previous: ReplayFilter[] = [];
    for (const filter of outer) {
      const group = [filter, ...filters.filter(b => b !== filter && outer.find(a => covers(a, b)) === filter)];
      total += await this.backfillChannel(group, previous, floorSeq);
      previous.push(...group);
    }
    return total;
  }

  /** Finish initial replay for a plugin subscription with a confirmed frontier (including a retry). */
  async backfillPluginJoin(channel: string, frontier: number, stillJoined: () => boolean): Promise<number> {
    const policy = await this.joinPolicyFresh(channel);
    if (!stillJoined()) return 0;
    const since = policy.windowMs === undefined ? 0 : Date.now() - policy.windowMs;
    const replayed = policy.replay
      ? await this.emitPluginHistory(channel, since > 0 ? { time: new Date(since) } : { seq: 1 }, frontier, stillJoined, true)
      : 0;
    if (replayed !== undefined && stillJoined()) this.parts.consumers.rememberPluginHistory(channel, frontier);
    return replayed ?? 0;
  }

  /** Replay policy + backfill window read straight from the registry bucket (vs the watch cache)
   *  — the authoritative read for a join decision (a join is infrequent, and at startup the async
   *  cache may not have caught up). Falls to the built-in default only with no registry open. */
  private async joinPolicyFresh(channel: string): Promise<{ replay: boolean; windowMs?: number }> {
    if (!this.conn.channelKv) return { replay: effectiveReplay(undefined, undefined) };
    // A wildcard subscription (`review.>`) has no single registry entry — and `>`/`*` are illegal
    // KV keys, so a per-channel get would throw. Read only the space defaults for it; concrete
    // channels still get their per-channel override.
    const [cfg, defaults] = await Promise.all([
      isConcreteChannel(channel) && !isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel)
        ? readChannelConfig(this.conn.channelKv, channel) : Promise.resolve(undefined),
      readChannelDefaults(this.conn.channelKv),
    ]);
    return { replay: effectiveReplay(cfg, defaults), windowMs: effectiveReplayWindowMs(cfg, defaults) };
  }

  /** Detect possible retention loss by the stream frontier or a sender at its retention cap.
   *  A removed sequence does not identify its subject, so neither condition proves channel loss. */
  private async chatMayHaveLost(subject: string, sinceSeq: number): Promise<boolean> {
    if (!this.conn.jsm) throw new Error(this.deps.notLiveMsg());
    const info = await this.conn.jsm.streams.info(chatStream(this.identity.space), { subjects_filter: subject });
    if (info.state.first_seq > sinceSeq + 1) return true;
    const cap = info.config.max_msgs_per_subject;
    let maxPerSubject = 0;
    for (const count of Object.values(info.state.subjects ?? {})) maxPerSubject = Math.max(maxPerSubject, count);
    if (cap < 1 || maxPerSubject < cap) return false; // no sender at the cap ⇒ none evicted
    const oldest = (await this.collectHistory(subject, { seq: 1 }, { limit: 1 }))[0]?.seq;
    return oldest !== undefined && oldest > sinceSeq + 1;
  }
}
