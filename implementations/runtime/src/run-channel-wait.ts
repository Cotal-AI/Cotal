/** A hosted run's channel waits on a user-auth mesh (SPEC 14.8). The issuing host reads the channel and hands out what
 *  the run's starter may read now. No connection of the run or of its Manager takes part. */
import { assertDelegatedSubscribe, EpEnvelopeError, RUN_READ_WAIT_MS, RunReadRefused, type RunAdmissionView, type RunChannelRead, type RunChannelReads } from "@cotal-ai/core";
import { Cancelled, type JournalEntry } from "@cotal-ai/lang";
import { delay } from "./delay.js";
import { RunScopeDenied, WaitReceipts, type RunScopeAuthority } from "./run-scope-authority.js";
import type { RunWaitHost } from "./run-wait-host.js";

/** How long one look at a wait goes on without an answer, so the wait still notices its cancel and its deadline. */
const LOOK_MS = 2_000;
/** After a read without an answer the next one waits, longer each time. */
const AGAIN_MS = 2_000;
const AGAIN_MAX_MS = 30_000;
/** The step records a later place after this time and after this many messages. A later attempt then finds the channel's
 *  history still there, and has little to look at twice. */
const RECORD_MS = 3_600_000;
const RECORD_MESSAGES = 500;

type Answer = Awaited<ReturnType<RunChannelReads["read"]>>;

interface Message { readonly sequence: number; readonly subject: string; readonly data: Uint8Array }

/** One wait's reads and its place in the channel. */
class ChannelWait {
  /** The sequence for the step to record, and the one behind which the wait goes on. Unset until the first answer. */
  place: number | undefined;
  private after: number | undefined;
  /** When the step recorded a place, and how many messages arrived since. An attempt that found one records its own
   *  as soon as it has moved on. */
  private recordedAt = Number.NEGATIVE_INFINITY;
  private arrived = 0;
  /** One read is under way at a time. A look that ends before its answer leaves it to the next look. */
  private underway: { readonly began: number; readonly at: number; readonly answer: Promise<Answer | RunReadRefused | undefined> } | undefined;
  private againAt = 0;
  private pause = AGAIN_MS;
  /** The clock time of the last read that got an answer. */
  readAt: number | undefined;
  /** When this attempt got the wait's place, if it did not find one recorded. */
  private placedAt = Number.NEGATIVE_INFINITY;
  /** When the idle window ended, and when the last read began that brought nothing. */
  private windowEnded: number | undefined;
  private quietAt = Number.NEGATIVE_INFINITY;

  constructor(readonly channel: string, private readonly reads: RunChannelReads, place: number | undefined) {
    this.place = place;
    this.after = place;
  }

  /** What there is behind the wait's place, or `undefined` when this look brought no answer. */
  async next(): Promise<Message[] | undefined> {
    // Only a read made since the window ended says whether the channel is still quiet.
    if (this.underway !== undefined && this.underway.began < (this.windowEnded ?? 0)) this.underway = undefined;
    const place = this.after;
    // The caller has looked at every message up to here.
    if (place !== this.place && (this.arrived >= RECORD_MESSAGES || performance.now() - this.recordedAt >= RECORD_MS)) this.record(place);
    const answer = await this.look(place === undefined ? {} : { after: place, waitMs: this.windowEnded === undefined ? RUN_READ_WAIT_MS : 0 });
    if (answer === undefined) return undefined;
    this.after = answer.after;
    if (place === undefined) {
      // The first answer holds only the place. The step records it before the next read begins.
      this.record(answer.after);
      this.placedAt = performance.now();
      return [];
    }
    if (answer.gap) throw new RunReadRefused("failed-precondition", "messages on it may have been removed from the space's history before the run read them (SPEC 14.8)");
    // Each read names the place of the last answer. A message that comes a second time all the same is dropped.
    const messages = answer.messages.filter(({ sequence }) => sequence > place);
    this.arrived += messages.length;
    if (messages.length === 0) this.quietAt = answer.began;
    else this.windowEnded = undefined;
    return messages;
  }

  private record(place: number | undefined): void {
    this.place = place;
    this.recordedAt = performance.now();
    this.arrived = 0;
  }

  /** Whether a read made after the idle window ended brought nothing. The window begins with the wait's place at the
   *  earliest: nobody has seen what was posted before. */
  quiet(windowMs: number): boolean {
    if (performance.now() - this.placedAt < windowMs) return false;
    this.windowEnded ??= performance.now();
    return this.quietAt >= this.windowEnded;
  }

  async look(read: Omit<RunChannelRead, "channel">): Promise<{ began: number; messages: Message[]; after: number; gap: boolean } | undefined> {
    const left = this.againAt - performance.now();
    if (this.underway === undefined && left > 0) {
      await delay(Math.min(left, LOOK_MS));
      if (left > LOOK_MS) return undefined;
    }
    this.underway ??= {
      began: performance.now(),
      at: Date.now(),
      answer: this.reads.read({ channel: this.channel, ...read }).catch((error: unknown) => error instanceof RunReadRefused ? error : undefined),
    };
    const { began, at, answer } = this.underway;
    const got = await Promise.race([answer, delay(LOOK_MS).then(() => "later" as const)]);
    if (got === "later") return undefined;
    this.underway = undefined;
    if (got === undefined) {
      this.againAt = performance.now() + this.pause;
      this.pause = Math.min(this.pause * 2, AGAIN_MAX_MS);
      return undefined;
    }
    this.pause = AGAIN_MS;
    this.readAt = at;
    if (got instanceof RunReadRefused) throw got;
    if (!got.authorized || got.messages === undefined || got.after === undefined)
      throw new RunReadRefused("permission-denied", "the run's starter may not read it now (SPEC 14.8)");
    return { began, after: got.after, gap: got.gap === true, messages: got.messages.map(({ data, ...at }) => ({ ...at, data: new Uint8Array(Buffer.from(data, "base64")) })) };
  }
}

export function createRunChannelWaitHost(
  reads: RunChannelReads,
  authority: RunScopeAuthority,
  admission: () => Promise<RunAdmissionView>,
  cancellationObserved?: () => string | undefined,
): RunWaitHost {
  const receipts = new WaitReceipts();
  const waits = new Map<string, ChannelWait>();

  // The admission is read again on every path that hands channel bytes to the run, as on a static mesh. Its
  // `delegation` is the ceiling here, and the issuing host answers for what the starter may read now.
  const admitted = async (channel: string): Promise<void> => {
    const view = await admission();
    const reason = cancellationObserved?.();
    if (view.revoked !== undefined && reason !== undefined) throw new Cancelled(reason);
    assertDelegatedSubscribe(view, channel);
  };
  /** The wait of `entry`, which goes on behind the place the step has recorded. */
  const waitOf = (entry: JournalEntry, requestId: string): ChannelWait => {
    const external: Readonly<Record<string, unknown>> = entry.external ?? {};
    const { waitChannel: channel, waitAfter: place } = external;
    if (typeof channel !== "string") throw new RunScopeDenied(entry.run, requestId, "read unrecorded wait channel");
    const wait = waits.get(requestId) ?? new ChannelWait(channel, reads, typeof place === "number" ? place : undefined);
    waits.set(requestId, wait);
    return wait;
  };
  const guarded = async <T>(entry: JournalEntry, { channel }: ChannelWait, look: () => Promise<T>): Promise<T> => {
    await admitted(channel);
    try {
      const answer = await look();
      // The admission may have changed while the host held the read open.
      await admitted(channel);
      return answer;
    } catch (error) {
      if (!(error instanceof RunReadRefused)) throw error;
      // A run that was cancelled or revoked meanwhile says so instead.
      await admitted(channel);
      throw new EpEnvelopeError(error.code, `run ${entry.run} cannot read channel "${channel}": ${error.message}`, undefined, "not-executed");
    }
  };

  return Object.freeze<RunWaitHost>({
    async open(requestId, channel) {
      const entry = await authority.wait(requestId, "open");
      const wait = waitOf(entry, requestId);
      if (wait.channel !== channel) throw new RunScopeDenied(entry.run, channel, "open unrecorded wait channel");
      await admitted(channel);
      if (wait.place === undefined && !reads.listed())
        throw new EpEnvelopeError("unimplemented", `run ${entry.run} cannot wait on channel "${channel}": the sign-in service of this space does not read channels for workflow runs yet`, undefined, "not-executed");
    },
    async fetch(requestId) {
      const entry = await authority.wait(requestId, "fetch");
      const wait = waitOf(entry, requestId);
      const messages = await guarded(entry, wait, () => wait.next()) ?? [];
      // Nothing is acknowledged: the next read names its place itself.
      return messages.map((message) => Object.freeze({ ...message, receipt: receipts.issue(requestId, () => undefined) }));
    },
    place: (requestId) => waits.get(requestId)?.place,
    quiet: (requestId, windowMs) => waits.get(requestId)?.quiet(windowMs) ?? false,
    readAt: (requestId) => waits.get(requestId)?.readAt,
    ack: (requestId, receipt) => receipts.ack(requestId, receipt),
    async close(requestId) {
      await authority.wait(requestId, "close");
      waits.delete(requestId);
      receipts.close(requestId);
    },
    async messageAt(requestId, sequence) {
      const entry = await authority.matchedMessage(requestId, sequence);
      const wait = waitOf(entry, requestId);
      const found = await guarded(entry, wait, () => wait.look({ after: sequence - 1, limit: 1 }));
      if (found === undefined) return undefined;
      waits.delete(requestId);
      const [message] = found.messages;
      if (message?.sequence !== sequence) throw new Error(`wait ${requestId}'s recorded message ${sequence} no longer exists`);
      return message.data;
    },
  });
}
