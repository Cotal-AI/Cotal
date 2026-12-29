/** The issuing host's own read of a channel for a hosted run (SPEC 14.8). Each read is one login that lives a minute
 *  and one consumer with one filter. */
import { randomBytes } from "node:crypto";
import { jetstream, jetstreamManager, type Consumer, type ConsumerInfo, type JetStreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  EpEnvelopeError, dialerFor, drainAndClose, hasStoredOrigin, mintCreds, newIdentity, runChannelReaderConfig, standaloneConnectOpts,
  type ChannelRoute, type RemoteRunReadMessage, type SpaceAuth,
} from "@cotal-ai/core";

/** The most payload one answer holds. Its first message is whole in any case. */
const ANSWER_BYTES = 1024 * 1024;

/** How long the host looks for a sender whose messages the history limit may have removed. */
const LOOK_MS = 5_000;

export interface ChannelPlace { after?: number; waitMs: number; limit: number }
export interface ChannelPage { messages: RemoteRunReadMessage[]; after: number; gap?: true }
export type ReadRunChannel = (route: Pick<ChannelRoute, "stream" | "subject">, place: ChannelPlace) => Promise<ChannelPage>;

/** A stream's oldest and last sequence, how many messages of one subject it keeps, and how many it holds of each
 *  subject that `subject` covers. */
export type ReadStreamState = (stream: string, subject?: string) => Promise<{ first: number; last: number; keeps: number; held: Record<string, number> }>;

export function streamStateReader(jsm: JetStreamManager): ReadStreamState {
  return async (stream, subject) => {
    const { config, state } = await jsm.streams.info(stream, subject === undefined ? undefined : { subjects_filter: subject });
    return { first: state.first_seq, last: state.last_seq, keeps: config.max_msgs_per_subject, held: state.subjects ?? {} };
  };
}

export function runChannelReader(deps: {
  server: string;
  space: string;
  issuerAuth: () => SpaceAuth;
  readStream: ReadStreamState;
  onConnection?: (nc: NatsConnection, name: string) => void;
}): ReadRunChannel {
  return async ({ stream, subject }, { after, ...hold }) => {
    const { last } = await deps.readStream(stream);
    // Without a place to read behind, the answer is that place, and nothing is read.
    if (after === undefined) return { messages: [], after: last };
    // A place this stream has not reached yet comes from another one, and this one's messages were never read.
    if (after > last) return { messages: [], after: last, gap: true };
    const pin = { stream, subject, consumer: `wfr_${randomBytes(16).toString("hex")}` };
    const creds = await mintCreds(deps.issuerAuth(), newIdentity(), "run-channel-reader", { runChannelReader: pin, expiresInSeconds: 60 });
    const nc = await dialerFor(deps.server)({ servers: deps.server, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    deps.onConnection?.(nc, `cotal:run-channel-reader:${deps.space}`);
    try {
      const jsm = await jetstreamManager(nc, { checkAPI: false });
      /** Opens the one consumer behind the place, for one sender or for all, and removes it after `use`. */
      const behind = async <T>(filter: string, use: (opened: ConsumerInfo) => Promise<T>): Promise<T> => {
        const opened = await jsm.consumers.add(stream, runChannelReaderConfig({ ...pin, subject: filter }, after));
        try { return await use(opened); }
        finally { await left(jsm, stream, pin.consumer); }
      };
      const { looked, pending, ...answer } = await behind(subject, async ({ num_pending }) =>
        readPage(await jetstream(nc).consumers.get(stream, pin.consumer), hold, { after, last, pending: num_pending }));
      // A page that moved on by just the messages it looked at passed nothing.
      return { ...answer, ...(answer.after - after > looked && await removed() ? { gap: true } : {}) };

      /** Whether the stream may have removed a message of the channel that the page passed. Read after its last message. */
      async function removed(): Promise<boolean> {
        const { first, keeps, held } = await deps.readStream(stream, looked > 0 ? subject : undefined);
        if (first > after! + 1) return true;
        // The limit's count removes a sender's message only while that many newer ones of the same sender are held.
        if (looked === 0 || keeps < 1 || looked + pending < keeps) return false;
        const until = performance.now() + LOOK_MS;
        for (const [sender, count] of Object.entries(held)) {
          if (count < keeps) continue;
          // The count holds for all the channel's history. What lies behind the place, the consumer tells.
          if (performance.now() > until || await behind(sender, async ({ num_pending }) => num_pending >= keeps)) return true;
        }
        return false;
      }
    } finally { await drainAndClose(nc); }
  };
}

/** The messages behind `after`, as soon as there is one. `last` was the stream's end before the consumer was opened, and
 *  `pending` is what that one found. */
async function readPage(consumer: Consumer, { waitMs, limit }: Omit<ChannelPlace, "after">, from: { after: number; last: number; pending: number }) {
  const messages: RemoteRunReadMessage[] = [];
  // Where nothing was behind the place, the next read need not begin there again.
  let after = from.pending === 0 ? from.last : from.after;
  let bytes = 0, looked = 0, pending = from.pending;
  if (waitMs > 0 || pending > 0) {
    // The client makes no pull shorter than a second, so a shorter hold ends it itself.
    const hold = waitMs || 1_000;
    const batch = await consumer.fetch({ max_messages: limit, expires: Math.max(hold, 1_000) });
    const quiet = setTimeout(() => batch.stop(), hold);
    try {
      for await (const message of batch) {
        clearTimeout(quiet);
        // One that does not fit comes again with the next read.
        if (messages.length > 0 && bytes + message.data.length > ANSWER_BYTES) break;
        after = message.seq;
        pending = message.info.pending;
        bytes += message.data.length;
        looked++;
        if (!hasStoredOrigin(message.headers))
          messages.push({ sequence: message.seq, subject: message.subject, data: Buffer.from(message.data).toString("base64") });
        if (pending === 0) break;
      }
    } finally {
      clearTimeout(quiet);
      batch.stop();
    }
  }
  return { messages, after, looked, pending };
}

async function left(jsm: JetStreamManager, stream: string, consumer: string): Promise<void> {
  try { await jsm.consumers.delete(stream, consumer); }
  catch { /* a minute without use removes it */ }
}

/** The most reads the host holds open at once for one run and for one owner. */
const OPEN = { run: 64, owner: 256 };

export type BoundRead = <T>(owner: string, runId: string, read: () => Promise<T>) => Promise<T>;

/** Holds each run and each owner to its own number of open reads, so one owner's waits do not stop another's. */
export function boundReads(limits: { run: number; owner: number } = OPEN): BoundRead {
  const open = new Map<string, number>();
  const count = (key: string, by: 1 | -1): void => {
    const next = (open.get(key) ?? 0) + by;
    if (next === 0) open.delete(key);
    else open.set(key, next);
  };
  return async (owner, runId, read) => {
    const run = `${owner}\n${runId}`;
    const full = (open.get(run) ?? 0) >= limits.run ? `run ${runId}` : (open.get(owner) ?? 0) >= limits.owner ? "this owner's runs" : undefined;
    if (full !== undefined)
      throw new EpEnvelopeError("resource-exhausted", `${full} cannot read another channel now: as many reads are open as this space allows at once`, undefined, "not-executed");
    count(run, 1);
    count(owner, 1);
    try { return await read(); }
    finally { count(run, -1); count(owner, -1); }
  };
}
