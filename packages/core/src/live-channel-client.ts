import { EP_ERROR_CODES, EpEnvelopeError } from "./endpoint-error.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isPlane3DeliveryFrame } from "./endpoint-delivery-frame.js";
import { LIVE_CHANNEL_ENDPOINT, LIVE_CHANNEL_FOLLOW, LIVE_CHANNEL_FOLLOW_CONTRACTS, LIVE_CHANNEL_LIST_CONTRACTS, LIVE_CHANNEL_WAIT_MS,
  LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS,
  type LiveChannelJoin, type LiveChannelPage, type LiveFollowPage, type LiveFollowReply } from "./live-channel-contract.js";
import { DescribeNoResponders } from "./endpoint-caller.js";
import { LIVE_RIGHTS_ASK_COMMAND, LIVE_RIGHTS_ASK_MINT_ENABLED, MAX_LIVE_RIGHTS_WAIT_MS, type LiveRightsAskStatus, type LiveRightsWireAsk, type LiveRightsWireQuery, type LiveRightsWireView } from "./live-rights-wire.js";
import type { CotalEndpoint } from "./endpoint.js";
import type { HistoryPage } from "./endpoint-options.js";
import type { ChannelPostsOptions, ChannelPostsPage } from "./channel-posts.js";
import { assertPartsSerializable, type MulticastOptions } from "./endpoint-messaging.js";
import { isConcreteChannel } from "./subjects.js";
import type { CotalMessage, Delivery, MessageMeta } from "./types.js";

type Endpoint = Pick<CotalEndpoint, "invokeService">;

const FOLLOW_RETRY_MS = 400, MAX_FOLLOW_RETRY_MS = 2_000;
const FOLLOW_EARLY_MS = LIVE_CHANNEL_WAIT_MS - 3_000;

function followRetryDelay(previous: number): number {
  return Math.min(previous * 2 || FOLLOW_RETRY_MS, MAX_FOLLOW_RETRY_MS);
}

async function call<T>(endpoint: Endpoint, command: string, args: Record<string, unknown>, signal?: AbortSignal, deadlineMs?: number): Promise<T> {
  const { reply } = await endpoint.invokeService(LIVE_CHANNEL_ENDPOINT, command, args, {
    signal, deadlineMs, ...(command === LIVE_CHANNEL_FOLLOW ? { repairPermission: false } : {}),
  });
  if (!reply.ok) {
    const error = reply.error;
    if (!error) throw new EpEnvelopeError("unavailable", "channel delivery did not return a decision");
    const code = EP_ERROR_CODES.find(known => known === error.code) ?? "unavailable";
    throw new EpEnvelopeError(code, error.message, error.details, error.outcome);
  }
  return reply.data as T;
}

export async function readOwnLiveRights(endpoint: Endpoint & Pick<CotalEndpoint, "describeService">,
  options: LiveRightsWireQuery & { signal?: AbortSignal } = {},
): Promise<LiveRightsWireView | "unavailable" | undefined> {
  const { signal, afterRevision, waitMs } = options;
  const args = { rights: { ...(afterRevision !== undefined && { afterRevision }), ...(waitMs !== undefined && { waitMs }) } };
  try {
    const surface = await endpoint.describeService(LIVE_CHANNEL_ENDPOINT, { signal, reportNoResponders: true });
    const list = surface.commands.get("list");
    if (list?.contract.input.closureDigest !== LIVE_CHANNEL_LIST_CONTRACTS.list?.input.closureDigest) return undefined;
  } catch (error) {
    if (error instanceof DescribeNoResponders) return undefined;
    throw error;
  }
  const data = await call<{ rights?: LiveRightsWireView | "unavailable" }>(endpoint, "list", args, signal, MAX_LIVE_RIGHTS_WAIT_MS + 5_000);
  return data?.rights;
}

export function askLiveRight(endpoint: Endpoint, input: LiveRightsWireAsk, signal?: AbortSignal): Promise<LiveRightsAskStatus> {
  return call(endpoint, LIVE_RIGHTS_ASK_COMMAND, { rights: input.rights, reason: input.reason }, signal);
}

export async function canAskLiveRight(endpoint: Pick<CotalEndpoint, "describeService" | "mediatedChannels">): Promise<boolean> {
  if (!LIVE_RIGHTS_ASK_MINT_ENABLED || !endpoint.mediatedChannels) return false;
  try { return (await endpoint.describeService(LIVE_CHANNEL_ENDPOINT)).commands.has(LIVE_RIGHTS_ASK_COMMAND); }
  catch { return false; }
}

/** Ask the posting route for an exact channel decision without publishing a message. */
export async function checkLiveChannelPost(endpoint: Endpoint, channel: string, signal?: AbortSignal): Promise<boolean> {
  const reply = await call<{ decision?: "allowed" }>(endpoint, "post", { channel, check: true }, signal);
  return reply?.decision === "allowed";
}

export function joinLiveChannel(endpoint: Endpoint, channel: string, signal?: AbortSignal): Promise<LiveChannelJoin> {
  return call(endpoint, "join", { channel }, signal);
}

export function leaveLiveChannel(endpoint: Endpoint, channel: string, generation: string, signal?: AbortSignal): Promise<void> {
  return call(endpoint, "leave", { channel, generation }, signal);
}

export async function readLiveChannelPage(endpoint: Endpoint, channel: string, options: { after?: number; generation?: string; limit?: number; signal?: AbortSignal } = {}): Promise<{
  entries: { sequence: number; message: CotalMessage }[]; cursor: number; complete: boolean;
}> {
  const { after, generation, limit, signal } = options;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    throw new EpEnvelopeError("bad-request", "channel history limit must be a positive whole number", undefined, "not-executed");
  const page = await call<LiveChannelPage>(endpoint, "list", { channel, ...(after !== undefined && { after, generation }), ...(limit !== undefined && { limit: Math.min(limit, 100) }) }, signal);
  const entries = page.entries.map(entry => {
    const message: unknown = JSON.parse(entry.message);
    const frame = { version: 1, channel, msg: message };
    if (!isPlane3DeliveryFrame(frame)) throw new EpEnvelopeError("unavailable", "channel delivery returned a malformed message");
    return { sequence: entry.sequence, message: frame.msg };
  });
  return { entries, cursor: page.cursor, complete: page.complete };
}

export async function readLiveChannelHistory(endpoint: Endpoint, channel: string, limit?: number, signal?: AbortSignal): Promise<HistoryPage> {
  const { entries, complete } = await readLiveChannelPage(endpoint, channel, { limit, signal });
  return { items: entries.map(entry => entry.message), complete };
}

/** The newest posts of a channel, in a space whose channels are read through its delivery service. That
 *  service gives no positions to page back from, so an earlier page is refused. */
export async function readLiveChannelPosts(endpoint: Endpoint, channel: string, { limit, before, signal }: ChannelPostsOptions): Promise<ChannelPostsPage> {
  if (before !== undefined)
    throw new EpEnvelopeError("unimplemented", "this space gives only the newest posts of a channel", undefined, "not-executed");
  const { entries, complete } = await readLiveChannelPage(endpoint, channel, { limit, signal });
  return { posts: entries.map(({ sequence, message }) => ({ seq: sequence, at: message.ts, msg: message })), older: !complete, replay: true };
}

interface Subscription extends LiveChannelJoin {
  scope: AbortController;
  warnedUnavailable?: true;
  pollRejoinDelay?: number;
  reading?: Promise<void>;
  readFinished?: () => void;
}

/** Advance only after the inbox accepts the message. A hard crash before the server sees the
 * acknowledgment can replay the same message ID, as on a native connection. */
export class LiveChannelReader {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly joining = new Map<string, Promise<void>>();
  private readonly lifetime = new AbortController();
  private waiting?: AbortController;
  private following = false;
  private readonly warnedOversize = new Map<string, number>();
  private readerChanged?: () => void;
  private legacyPolling = false;

  constructor(private readonly endpoint: Endpoint & Pick<CotalEndpoint, "describeService">, private readonly ownerId: string,
    private readonly deliver: (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => void,
    private readonly warn: (error: unknown) => void) {}

  channels(): string[] { return [...this.subscriptions.keys()]; }

  skipOversized(channel: string, sequence: number): void {
    const sub = this.subscriptions.get(channel);
    if (!sub || this.warnedOversize.get(channel) !== sequence || sequence <= sub.cursor)
      throw new EpEnvelopeError("failed-precondition", "no such oversized message is waiting on this channel", undefined, "not-executed");
    sub.cursor = sequence;
    this.warnedOversize.delete(channel);
    this.changed();
  }

  async post(text: string, options?: MulticastOptions): Promise<{ msg: CotalMessage; seq: number; duplicate: boolean }> {
    const channel = options?.channel ?? this.channels()[0];
    if (!channel || !isConcreteChannel(channel)) throw new EpEnvelopeError("bad-request", "name a concrete channel or join one first", undefined, "not-executed");
    const id = randomUUID();
    const parts = options?.parts ?? [{ kind: "text" as const, text }];
    assertPartsSerializable(parts);
    const content = JSON.stringify({ parts, mentions: options?.mentions,
      replyTo: options?.replyTo, contextId: options?.contextId });
    const reply = await call<{ sequence: number; duplicate: boolean; message: string }>(this.endpoint, "post", { channel, id, content }, this.lifetime.signal);
    const frame = { version: 1, channel, msg: JSON.parse(reply.message) as unknown };
    if (!isPlane3DeliveryFrame(frame) || frame.msg.from.id !== this.ownerId || frame.msg.id !== id)
      throw new EpEnvelopeError("unavailable", "channel delivery returned no matching post receipt");
    return { msg: frame.msg, seq: reply.sequence, duplicate: reply.duplicate };
  }

  async join(channel: string): Promise<{ joined: boolean; backfilled: number; durable: boolean }> {
    if (this.subscriptions.has(channel)) return { joined: false, backfilled: 0, durable: true };
    let active = this.joining.get(channel);
    if (active) { await active; return { joined: false, backfilled: 0, durable: true }; }
    active = this.startChannel(channel);
    this.joining.set(channel, active);
    try { await active; return { joined: true, backfilled: 0, durable: true }; }
    finally { this.joining.delete(channel); }
  }

  private async startChannel(channel: string): Promise<void> {
    const membership = await joinLiveChannel(this.endpoint, channel, this.lifetime.signal);
    this.lifetime.signal.throwIfAborted();
    const sub = { ...membership, scope: new AbortController() };
    this.subscriptions.set(channel, sub);
    this.changed();
  }

  async leave(channel: string): Promise<{ left: boolean }> {
    await this.joining.get(channel);
    const sub = this.subscriptions.get(channel);
    if (!sub) return { left: false };
    await leaveLiveChannel(this.endpoint, channel, sub.generation, this.lifetime.signal);
    sub.scope.abort();
    this.subscriptions.delete(channel);
    this.warnedOversize.delete(channel);
    this.changed();
    return { left: true };
  }

  stop(): void {
    this.lifetime.abort();
    this.waiting?.abort();
    for (const sub of this.subscriptions.values()) sub.scope.abort();
    this.subscriptions.clear();
    this.warnedOversize.clear();
  }

  private changed(): void {
    this.waiting?.abort();
    if (this.following || this.subscriptions.size === 0 || this.lifetime.signal.aborted) return;
    this.following = true;
    void this.follow().catch(error => { if (!this.lifetime.signal.aborted) this.warn(error); }).finally(() => {
      this.following = false;
      this.changed();
    });
  }

  private async follow(): Promise<void> {
    let supported: boolean | undefined;
    let replacedDelay = 0, rejoinDelay = 0;
    while (!this.lifetime.signal.aborted && this.subscriptions.size) {
      const wait = this.waiting = new AbortController();
      const signal = wait.signal;
      const joined = new Map([...this.subscriptions].filter(([, sub]) => !sub.reading));
      const omitted = [...this.subscriptions.values()].filter(sub => sub.reading);
      try {
        if (supported === undefined) {
          const service = await this.endpoint.describeService(LIVE_CHANNEL_ENDPOINT, { signal, refresh: true });
          const contract = service.commands.get(LIVE_CHANNEL_FOLLOW)?.contract;
          const expected = LIVE_CHANNEL_FOLLOW_CONTRACTS[LIVE_CHANNEL_FOLLOW]!;
          if (contract && (contract.input.closureDigest !== expected.input.closureDigest || contract.output.closureDigest !== expected.output.closureDigest))
            throw new EpEnvelopeError("unavailable", "Delivery advertised an unexpected follow contract");
          supported = contract !== undefined;
        }
        if (supported) {
          this.legacyPolling = false;
          if (this.subscriptions.size > LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS) {
            this.pollChannels(joined, false);
            await this.pause(signal);
            continue;
          }
          const memberships = [...joined].filter(([channel]) => !this.warnedOversize.has(channel))
            .map(([channel, { cursor, generation }]) => ({ channel, cursor, generation }));
          if (!memberships.length) { await this.waitForReader(signal); continue; }
          const request = new AbortController();
          const refresh = () => request.abort();
          if (omitted.some(sub => !sub.reading)) continue;
          for (const sub of omitted) sub.readFinished = refresh;
          const followSignal = AbortSignal.any([signal, request.signal]);
          const started = performance.now();
          const reply = await call<LiveFollowReply>(this.endpoint, LIVE_CHANNEL_FOLLOW, { memberships }, followSignal, 30_000)
            .catch(error => {
              if (followSignal.aborted || error instanceof EpEnvelopeError && error.code === "failed-precondition") return undefined;
              throw error;
            }).finally(() => {
              for (const sub of omitted) if (sub.readFinished === refresh) delete sub.readFinished;
            });
          if (followSignal.aborted) continue;
          if (!reply) {
            await this.pauseBeforeRejoin(rejoinDelay, signal);
            rejoinDelay = followRetryDelay(rejoinDelay);
            if (!signal.aborted) this.rejoin(joined);
            continue;
          }
          if (reply.retry) { supported = undefined; await this.pause(); continue; }
          if (!reply.pages.length && performance.now() - started < FOLLOW_EARLY_MS) {
            replacedDelay = followRetryDelay(replacedDelay);
            // Stagger readers of the same lifecycle so their next waits do not replace each other in lockstep.
            await this.pause(signal, replacedDelay + Math.random() * replacedDelay / 2);
            continue;
          }
          const contentionDelay = replacedDelay;
          replacedDelay = 0;
          if (!reply.pages.length || reply.pages.some(page => page.state !== "unavailable")) rejoinDelay = 0;
          const pageReads: Promise<void>[] = [];
          for (const page of reply.pages) {
            const sub = joined.get(page.channel);
            if (!sub) continue;
            const read = this.readChannel(sub, () => this.followPage(page, sub, sub.scope.signal));
            if (read) pageReads.push(read);
          }
          const readingWindow = new AbortController();
          try { await Promise.race([Promise.all(pageReads), this.pause(AbortSignal.any([signal, readingWindow.signal]))]); }
          finally { readingWindow.abort(); }
          // Give a displaced reader time to read the same page before acknowledging its cursor.
          if (contentionDelay && reply.pages.some(page => page.entries.length)) await this.pause(signal, contentionDelay * 1.5);
          else if (reply.pages.some(page => page.state === "unavailable")) await this.pause(signal);
        } else {
          this.legacyPolling = true;
          this.pollChannels(joined, true);
          await this.waitForReader(signal);
        }
      } catch (error) {
        if (signal.aborted) continue;
        if (error instanceof EpEnvelopeError && error.code === "resource-exhausted") {
          await this.pause(signal);
          if (signal.aborted) continue;
          this.pollChannels(joined, false);
        } else {
          this.legacyPolling = false;
          supported = undefined;
          this.warn(error);
        }
        if (!signal.aborted) await this.pause();
      } finally { if (this.waiting === wait) this.waiting = undefined; }
    }
  }

  private readChannel(sub: Subscription, read: () => Promise<void>): Promise<void> | undefined {
    if (sub.reading || sub.scope.signal.aborted) return;
    const reading = read().catch(error => { if (!sub.scope.signal.aborted) this.warn(error); }).finally(() => {
      delete sub.reading;
      sub.readFinished?.();
      this.readerChanged?.();
    });
    sub.reading = reading;
    return reading;
  }

  private pollChannels(joined: Map<string, Subscription>, repeat: boolean): void {
    for (const [channel, sub] of joined) {
      this.readChannel(sub, async () => {
        const signal = sub.scope.signal;
        do {
          await this.poll(channel, sub, signal);
          if (!repeat || !this.legacyPolling || signal.aborted) return;
          await this.pause(signal);
        } while (this.legacyPolling && !signal.aborted);
      });
    }
  }

  private async waitForReader(signal: AbortSignal): Promise<void> {
    let wake!: () => void;
    const changed = new Promise<void>(resolve => { wake = resolve; });
    this.readerChanged = wake;
    const timer = setTimeout(wake, FOLLOW_RETRY_MS);
    signal.addEventListener("abort", wake, { once: true });
    try { if (!signal.aborted) await changed; }
    finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      delete this.readerChanged;
    }
  }

  private async pause(signal = this.lifetime.signal, ms = FOLLOW_RETRY_MS): Promise<void> {
    try { await delay(ms, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }

  private async pauseBeforeRejoin(previous: number, signal: AbortSignal): Promise<void> {
    if (previous === 0) this.warn(new Error("channel following required rejoining; intervening messages may have been missed"));
    else await this.pause(signal, previous);
  }

  private rejoin(joined: Map<string, Subscription>): void {
    for (const [channel, sub] of joined) {
      this.readChannel(sub, () => this.rejoinChannel(channel, sub, sub.scope.signal));
    }
  }

  private async rejoinChannel(channel: string, sub: Subscription, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.subscriptions.get(channel) !== sub) return;
    try {
      const membership = await joinLiveChannel(this.endpoint, channel, signal);
      if (signal.aborted || this.subscriptions.get(channel) !== sub) return;
      if (sub.generation !== membership.generation || sub.cursor !== membership.cursor) this.warnedOversize.delete(channel);
      sub.generation = membership.generation;
      sub.cursor = membership.cursor;
    } catch (error) {
      if (!signal.aborted && error instanceof EpEnvelopeError && error.code === "permission-denied") this.dropSubscription(channel, sub);
      // A temporary refusal keeps the subscription; its next failed follow is paced before rejoining again.
    }
  }

  private dropSubscription(channel: string, sub: Subscription): void {
    if (this.subscriptions.get(channel) !== sub) return;
    sub.scope.abort();
    this.subscriptions.delete(channel);
    this.warnedOversize.delete(channel);
  }

  private async followPage(page: LiveFollowPage, sub: Subscription | undefined, signal: AbortSignal): Promise<void> {
    if (!sub || this.subscriptions.get(page.channel) !== sub || signal.aborted) return;
    if (page.state === "reset") {
      delete sub.warnedUnavailable;
      sub.generation = page.generation;
      sub.cursor = page.cursor;
      this.warnedOversize.delete(page.channel);
      this.warn(new Error(`channel ${page.channel} resumed at a fresh frontier; intervening messages may have been missed`));
      return;
    }
    if (page.generation !== sub.generation) return;
    if (page.state === "unavailable") {
      if (!sub.warnedUnavailable) {
        sub.warnedUnavailable = true;
        this.warn(new EpEnvelopeError("unavailable", `channel ${page.channel} can't be read right now; still trying`));
      }
      return;
    }
    delete sub.warnedUnavailable;
    delete sub.pollRejoinDelay;
    if (page.state === "ended") { sub.scope.abort(); this.subscriptions.delete(page.channel); this.warnedOversize.delete(page.channel); return; }
    if (page.oversized !== undefined) {
      if (this.warnedOversize.get(page.channel) !== page.oversized) {
        this.warnedOversize.set(page.channel, page.oversized);
        this.warn(new EpEnvelopeError("resource-exhausted", `channel ${page.channel} message ${page.oversized} exceeds the reply budget`));
      }
      return;
    }
    for (const entry of page.entries) {
      if (signal.aborted || this.subscriptions.get(page.channel) !== sub) return;
      if (entry.sequence <= sub.cursor) continue;
      const frame = { version: 1, channel: page.channel, msg: JSON.parse(entry.message) as unknown };
      if (!isPlane3DeliveryFrame(frame)) throw new EpEnvelopeError("unavailable", "channel delivery returned a malformed message");
      if (frame.msg.from.id !== this.ownerId && !await this.surfaced(frame.msg, sub.scope.signal)) return;
      sub.cursor = entry.sequence;
    }
    sub.cursor = Math.max(sub.cursor, page.cursor);
  }

  private async poll(channel: string, sub: Subscription, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.subscriptions.get(channel) !== sub) return;
    try {
      const page = await readLiveChannelPage(this.endpoint, channel, { after: sub.cursor, generation: sub.generation, limit: 1, signal });
      if (signal.aborted || this.subscriptions.get(channel) !== sub) return;
      delete sub.warnedUnavailable;
      delete sub.pollRejoinDelay;
      for (const { sequence, message } of page.entries) {
        if (signal.aborted || this.subscriptions.get(channel) !== sub) return;
        if (sequence <= sub.cursor) continue;
        if (message.from.id !== this.ownerId && !await this.surfaced(message, sub.scope.signal)) break;
        sub.cursor = sequence;
      }
      if (!signal.aborted && (page.entries.length === 0 || sub.cursor === page.entries.at(-1)?.sequence)) sub.cursor = page.cursor;
    } catch (error) {
      if (signal.aborted || this.subscriptions.get(channel) !== sub) return;
      if (error instanceof EpEnvelopeError && error.code === "permission-denied") {
        this.dropSubscription(channel, sub);
        return;
      }
      if (error instanceof EpEnvelopeError && error.code === "failed-precondition") {
        const previous = sub.pollRejoinDelay ?? 0;
        await this.pauseBeforeRejoin(previous, signal);
        sub.pollRejoinDelay = followRetryDelay(previous);
        await this.rejoinChannel(channel, sub, signal);
        return;
      }
      this.warn(error);
    }
  }

  private surfaced(message: CotalMessage, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { resolve(false); return; }
      const finish = (accepted: boolean) => { signal.removeEventListener("abort", cancel); resolve(accepted); };
      const cancel = () => finish(false);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        this.deliver(message, { durable: true, ack: () => finish(true), nak: () => finish(false) }, { historical: false, kind: "channel" });
      } catch (error) {
        signal.removeEventListener("abort", cancel);
        reject(error);
      }
    });
  }
}
