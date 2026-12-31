import { EpEnvelopeError, LIVE_CHANNEL_WAIT_MS, liveChannelName, requireLiveChannelRight, resolveLiveRightsRequest,
  type CotalEndpoint, type EpServeContext, type LiveChannelAdmission, type LiveFollowPage, type LiveFollowPosition,
  type LiveFollowReply, type LiveRightsTarget, type SecretStore } from "@cotal-ai/core";
import { LiveFollowMemberships } from "./live-follow-memberships.js";
import type { ServeScope } from "./endpoint-bind.js";

const SPACE_WAITS = 256, OWNER_WAITS = 64, SCAN_SLOTS = 4, BATCH = 100, SLICE = 32;
type Delivery = Pick<CotalEndpoint, "chatFrontier" | "retainedChannelAfter" | "maxPayload">;
type Wait = { owner: string; generation: number; channels: Set<string>; deadline: number; interrupted: Promise<void>;
  stop(outcome: "replaced" | "retry"): void; outcome?: "replaced" | "retry"; wake?: () => void };
type Membership = NonNullable<Awaited<ReturnType<LiveFollowMemberships["read"]>>>;
type Candidate = LiveFollowPage & { retainFrom?: number };
const unavailable = () => new EpEnvelopeError("unavailable", "channel delivery cannot verify this follow now", undefined, "not-executed");
const lifecycleKey = (target: LiveRightsTarget) => `${target.owner}.${target.actor}.${target.lifecycleUid}`;

export class LiveFollow {
  readonly memberships: LiveFollowMemberships;
  private readonly waits = new Map<string, Wait>();
  private readonly byChannel = new Map<string, Set<Wait>>();
  private readonly frontiers = new Map<string, number>();
  private retiredThrough = 0;
  private retryEpoch = 0;
  private readonly turn = new Map<string, number>();
  private readonly scanQueue = new Map<string, Set<() => void>>();
  private scanning = 0;

  constructor(private readonly delivery: Delivery, private readonly admission: LiveChannelAdmission, store: SecretStore) {
    this.memberships = new LiveFollowMemberships(store, admission.space);
  }

  wake(channel: string, sequence: number): void {
    const readers = this.byChannel.get(channel);
    if (!readers) return;
    this.frontiers.set(channel, Math.max(this.frontiers.get(channel) ?? 0, sequence));
    for (const wait of readers) wait.wake?.();
  }

  stop(generation: number): void {
    this.retiredThrough = Math.max(this.retiredThrough, generation);
    for (const wait of this.waits.values()) if (wait.generation === generation) wait.stop("retry");
  }

  retryWaiting(): void {
    this.retryEpoch++;
    for (const [key, wait] of this.waits) {
      wait.stop("retry");
      this.free(key, wait);
    }
  }

  private async target(ctx: EpServeContext): Promise<LiveRightsTarget> {
    const target = await resolveLiveRightsRequest(this.admission, this.admission.authority, ctx);
    if (await this.admission.authority.channelProfile(target) !== "mediated") throw unavailable();
    return target;
  }

  private reserve(target: LiveRightsTarget, generation: number, channels: Set<string>, deadline: number): Wait {
    const now = performance.now();
    if (now >= deadline) throw unavailable();
    for (const [key, wait] of this.waits) if (now >= wait.deadline) this.free(key, wait);
    const key = lifecycleKey(target);
    const previous = this.waits.get(key);
    if (previous) { previous.stop("replaced"); this.free(key, previous); }
    else if (this.waits.size >= SPACE_WAITS || [...this.waits.values()].filter(wait => wait.owner === target.owner).length >= OWNER_WAITS)
      throw new EpEnvelopeError("resource-exhausted", "the space's waiting read limit was reached", undefined, "not-executed");
    let interrupt!: () => void;
    const interrupted = new Promise<void>(resolve => { interrupt = resolve; });
    const wait: Wait = { owner: target.owner, generation, channels, deadline, interrupted,
      stop: outcome => { wait.outcome = outcome; interrupt(); } };
    if (!this.turn.has(key)) {
      if (this.turn.size >= SPACE_WAITS * 2) this.turn.delete(this.turn.keys().next().value!);
      this.turn.set(key, 0);
    }
    this.waits.set(key, wait);
    for (const channel of channels) {
      let readers = this.byChannel.get(channel);
      if (!readers) this.byChannel.set(channel, readers = new Set());
      readers.add(wait);
    }
    return wait;
  }

  private free(key: string, wait: Wait): void {
    if (this.waits.get(key) !== wait) return;
    this.waits.delete(key);
    for (const channel of wait.channels) {
      const readers = this.byChannel.get(channel);
      readers?.delete(wait);
      if (readers?.size === 0) { this.byChannel.delete(channel); this.frontiers.delete(channel); }
    }
  }

  async read(ctx: EpServeContext, scope: ServeScope): Promise<LiveFollowReply> {
    if (!ctx.request.replyExpected || !ctx.prepareReply || !ctx.replyFits) throw unavailable();
    const { memberships } = ctx.request.args as { memberships: LiveFollowPosition[] };
    const channels = new Set(memberships.map(position => liveChannelName(position.channel)));
    if (channels.size !== memberships.length) throw new EpEnvelopeError("bad-request", "name each followed channel once", undefined, "not-executed");
    // A confirmation can arrive during target resolution, before this follow has a wait.
    const epoch = this.retryEpoch;
    const target = await within(this.target(ctx), (ctx.receivedAtMonotonicMs ?? performance.now()) + 2_000);
    if (epoch !== this.retryEpoch || scope.generation <= this.retiredThrough) return { pages: [], retry: true };
    const requestedEnd = (ctx.receivedAtMonotonicMs ?? performance.now()) + Math.min(ctx.request.deadlineMs ?? 30_000, LIVE_CHANNEL_WAIT_MS);
    const wait = this.reserve(target, scope.generation, channels, requestedEnd), key = lifecycleKey(target);
    try {
      const pages = await this.collect(ctx, target, memberships, wait);
      ctx.prepareReply(async () => {
        try {
          if (wait.outcome) return { data: this.interrupted(wait), release: () => {} };
          if (performance.now() >= wait.deadline) throw unavailable();
          const current = await within(this.target(ctx), wait.deadline, wait);
          if (wait.outcome) return { data: this.interrupted(wait), release: () => {} };
          if (lifecycleKey(current) !== key) throw unavailable();
          const ready = await within(this.verifyRelease(current, pages, memberships, () => {
            if (wait.outcome || performance.now() >= wait.deadline) throw unavailable();
            scope.fence.check(scope.generation, "issuing the follow cursor");
          }), wait.deadline, wait);
          return { data: wait.outcome ? this.interrupted(wait) : { pages: ready },
            release: () => {
              if (wait.outcome) throw unavailable();
              if (performance.now() >= wait.deadline) throw unavailable();
              scope.fence.check(scope.generation, "the channel follow reply");
            } };
        } catch (error) {
          if (!wait.outcome) throw error;
          return { data: this.interrupted(wait), release: () => {} };
        } finally { this.free(key, wait); }
      });
      return { pages };
    } catch (error) { this.free(key, wait); throw error; }
  }

  private interrupted(wait: Wait): LiveFollowReply {
    return wait.outcome === "retry" ? { pages: [], retry: true } : { pages: [] };
  }

  private async collect(ctx: EpServeContext, target: LiveRightsTarget, positions: LiveFollowPosition[], wait: Wait): Promise<LiveFollowPage[]> {
    const end = wait.deadline - 2_000 - Math.random() * 500;
    const key = lifecycleKey(target), offset = (this.turn.get(key) ?? 0) % positions.length;
    this.turn.set(key, offset + 1);
    const ordered = [...positions.slice(offset), ...positions.slice(0, offset)];
    let changed: Set<string> | undefined;
    for (;;) {
      let resolve!: () => void;
      const wake = new Promise<void>(done => { resolve = done; });
      wait.wake = resolve;
      if (wait.outcome) return [];
      const scan = changed ? ordered.filter(position => changed!.has(position.channel)) : ordered;
      const before = new Map(ordered.map(({ channel }) => [channel, this.frontiers.get(channel)]));
      const notified = changed !== undefined;
      const page = await this.scheduleScan(wait, () => this.scan(ctx, target, scan, wait, notified))
        .catch(error => { if (wait.outcome) return []; throw error; });
      if (page.length || wait.outcome || performance.now() >= end) return page;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([wake, wait.interrupted, new Promise<void>(done => { timer = setTimeout(done, Math.max(0, end - performance.now())); })]); }
      finally { clearTimeout(timer); wait.wake = undefined; }
      changed = new Set(ordered.filter(({ channel }) => before.get(channel) !== this.frontiers.get(channel)).map(({ channel }) => channel));
      if (changed.size === 0) changed = undefined;
    }
  }

  private async scheduleScan<T>(wait: Wait, work: () => Promise<T>): Promise<T> {
    let start!: () => void;
    const result = new Promise<T>((resolve, reject) => {
      start = () => {
        if (wait.outcome || performance.now() >= wait.deadline) { reject(unavailable()); return; }
        this.scanning++;
        void work().then(resolve, reject).finally(() => {
          this.scanning--;
          this.drainScans();
        });
      };
    });
    const pending = this.scanQueue.get(wait.owner) ?? new Set<() => void>();
    pending.add(start);
    this.scanQueue.set(wait.owner, pending);
    this.drainScans();
    try { return await within(result, wait.deadline, wait); }
    finally {
      pending.delete(start);
      if (!pending.size && this.scanQueue.get(wait.owner) === pending) this.scanQueue.delete(wait.owner);
    }
  }

  private drainScans(): void {
    while (this.scanning < SCAN_SLOTS) {
      const next = this.scanQueue.entries().next().value;
      if (!next) return;
      const [owner, pending] = next;
      const start = pending.values().next().value!;
      pending.delete(start);
      this.scanQueue.delete(owner);
      // Owners take turns; requests from the same owner keep their arrival order.
      if (pending.size) this.scanQueue.set(owner, pending);
      start();
    }
  }

  private async scan(ctx: EpServeContext, target: LiveRightsTarget, positions: LiveFollowPosition[], wait: Wait, notified: boolean): Promise<LiveFollowPage[]> {
    const pages: LiveFollowPage[] = [];
    let left = BATCH;
    for (let offset = 0; offset < positions.length && left > 0 && !wait.outcome && performance.now() < wait.deadline; offset += 2) {
      const candidates = await Promise.allSettled(positions.slice(offset, offset + 2).map(async position => {
        const row = await this.memberships.read(lifecycleKey(target), position.channel);
        if (wait.outcome || performance.now() >= wait.deadline) return undefined;
        return this.channel(target, position, row, SLICE, notified, wait);
      }));
      if (wait.outcome || performance.now() >= wait.deadline) throw unavailable();
      const available = candidates.map(candidate => {
        if (candidate.status === "rejected") throw candidate.reason;
        return candidate.value;
      });
      for (const candidate of available) {
        if (left === 0) break;
        if (!candidate) continue;
        const page = fitPage(ctx, candidate, pages, left, this.delivery.maxPayload);
        if (!page) continue;
        pages.push(page);
        left -= page.entries.length;
      }
    }
    return pages;
  }

  private async channel(target: LiveRightsTarget, position: LiveFollowPosition, row: Membership | undefined,
    limit: number, notified: boolean, wait: Wait): Promise<Candidate | undefined> {
    const { channel } = position, key = lifecycleKey(target);
    const page: LiveFollowPage = { ...position, state: "ready", entries: [] };
    let right;
    try { right = await requireLiveChannelRight(this.admission.authority, target, "read", channel); }
    catch (error) {
      if (wait.outcome || performance.now() >= wait.deadline) return undefined;
      if (error instanceof EpEnvelopeError && error.code === "permission-denied") {
        if (row) await this.memberships.leave(key, channel, row.generation);
        return { ...page, state: "ended" };
      }
      return { ...page, state: "unavailable" };
    }
    if (wait.outcome || performance.now() >= wait.deadline) return undefined;
    if (!row || !this.memberships.sameRight(row, right)) {
      const frontier = await this.delivery.chatFrontier();
      if (wait.outcome || performance.now() >= wait.deadline) return undefined;
      const reset = await this.memberships.join(key, channel, frontier, right);
      return { ...page, ...reset, state: "reset" };
    }
    this.memberships.verify(row, position);
    const known = this.frontiers.get(channel);
    if (notified && known !== undefined && known <= position.cursor) return undefined;
    const data = await this.delivery.retainedChannelAfter(channel, position.cursor, limit).catch(() => undefined);
    if (data === undefined) return { ...page, state: "unavailable" };
    if (!data.entries.length && data.cursor === position.cursor) return undefined;
    return { ...page, retainFrom: position.cursor, cursor: data.cursor,
      entries: data.entries.map(entry => ({ sequence: entry.sequence, message: JSON.stringify(entry.message) })) };
  }

  private async verifyRelease(target: LiveRightsTarget, pages: LiveFollowPage[], positions: LiveFollowPosition[],
    stillCurrent: () => void): Promise<LiveFollowPage[]> {
    const key = lifecycleKey(target);
    return Promise.all(pages.map(async page => {
      if (page.state !== "ready" && page.state !== "reset") return page;
      const position = positions.find(item => item.channel === page.channel)!;
      let access;
      try { access = await requireLiveChannelRight(this.admission.authority, target, "read", page.channel); }
      catch (error) {
        const ended = error instanceof EpEnvelopeError && error.code === "permission-denied";
        if (ended) { stillCurrent(); await this.memberships.leave(key, page.channel, page.generation); }
        return { ...position, state: ended ? "ended" : "unavailable", entries: [] };
      }
      const row = await this.memberships.read(key, page.channel);
      if (!row || row.generation !== page.generation || !this.memberships.sameRight(row, access)) {
        return { ...position, state: "ended", entries: [] };
      }
      if (page.state === "ready") await this.memberships.issue(key, position,
        [...page.entries.map(entry => entry.sequence), ...(page.oversized === undefined ? [] : [page.oversized]), page.cursor], stillCurrent);
      try {
        const finalRight = await requireLiveChannelRight(this.admission.authority, target, "read", page.channel);
        if (!this.memberships.sameRight(row, finalRight)) return { ...position, state: "ended", entries: [] };
      } catch (error) {
        const ended = error instanceof EpEnvelopeError && error.code === "permission-denied";
        if (ended) { stillCurrent(); await this.memberships.leave(key, page.channel, page.generation); }
        return { ...position, state: ended ? "ended" : "unavailable", entries: [] };
      }
      return page;
    }));
  }
}

function fitPage(ctx: EpServeContext, candidate: Candidate, previous: LiveFollowPage[], left: number,
  ceiling: number): LiveFollowPage | undefined {
  const { retainFrom, ...page } = candidate;
  const fits = (value: LiveFollowPage, other: LiveFollowPage[] = previous) => ctx.replyFits?.({ pages: [...other, value] }, ceiling);
  if (!page.entries.length) return fits(page) ? page : undefined;
  for (let count = Math.min(page.entries.length, left); count > 0; count--) {
    const entries = page.entries.slice(0, count);
    const output = { ...page, entries, cursor: count === page.entries.length ? page.cursor : entries.at(-1)!.sequence };
    if (fits(output)) return output;
  }
  const first = page.entries[0]!;
  if (fits({ ...page, entries: [first], cursor: first.sequence }, [])) return undefined;
  const overflow = { ...page, entries: [], cursor: retainFrom!, oversized: first.sequence };
  return fits(overflow) ? overflow : undefined;
}

async function within<T>(work: Promise<T>, deadline: number, wait?: Wait): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, ...(wait ? [wait.interrupted.then(() => { throw unavailable(); })] : []), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(unavailable()), Math.max(0, deadline - performance.now()));
    })]);
  } finally { clearTimeout(timer); }
}
