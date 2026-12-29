import type { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { assertAdmittedSubscribe, chatStream, chatSubject, hasStoredOrigin, isConsumerNotFound, subjectMatches, throughOutages, waitConsumerConfig, waitConsumerName, type RunAdmissionView } from "@cotal-ai/core";
import { RunScopeAuthority, RunScopeDenied, WaitReceipts, type WaitReceipt } from "./run-scope-authority.js";
import { Cancelled } from "@cotal-ai/lang";

export interface RunWaitMessage {
  readonly sequence: number;
  /** The subject the broker delivered the message on. Its sender tokens are the publishing
   *  principal, which the matcher compares with the payload's `from.id`. */
  readonly subject: string;
  readonly data: Uint8Array;
  readonly receipt: WaitReceipt;
}

/** Only these operations cross from a driver into the trusted wait host. Broker objects,
 *  consumer names and ACK subjects remain inside the closure. */
export interface RunWaitHost {
  open(requestId: string, channel: string): Promise<void>;
  fetch(requestId: string): Promise<readonly RunWaitMessage[]>;
  /** The stream sequence behind which a later attempt at the step goes on, for the step to record. The program has
   *  looked at everything up to it. `undefined` where the wait's own consumer keeps its place, and until the place is
   *  known. */
  place(requestId: string): number | undefined;
  /** Whether the channel is known to have been quiet for the whole of an idle window that has ended now. Silence
   *  proves nothing while nobody could read the channel. */
  quiet(requestId: string, windowMs: number): boolean;
  /** The clock time of the last read that got an answer, where the wait has no consumer of its own. */
  readAt(requestId: string): number | undefined;
  ack(requestId: string, receipt: WaitReceipt): Promise<void>;
  close(requestId: string): Promise<void>;
  /** The recorded match, or `undefined` while it cannot be read. The caller asks again. */
  messageAt(requestId: string, sequence: number): Promise<Uint8Array | undefined>;
}

export function createRunWaitHost(
  broker: { nc: NatsConnection; js: JetStreamClient; jsm: JetStreamManager; space: string },
  authority: RunScopeAuthority,
  admission: () => Promise<RunAdmissionView>,
  cancellationObserved?: () => string | undefined,
): RunWaitHost {
  const stream = chatStream(broker.space);
  const receipts = new WaitReceipts();
  // SPEC 14.8: the admitted READ ceiling is checked on every path that hands channel bytes to the
  // run: the fresh open, each fetch before it polls and again before it returns what the poll
  // brought (so a revocation lands within one poll and the consumer is closed by the wait's own
  // ending), and the recovered re-read of a matched message before and after the message is read.
  // The admission is re-read leader-served each time; a failed read refuses and returns no bytes.
  const admitted = async (channel: string): Promise<void> => {
    const view = await admission();
    const reason = cancellationObserved?.();
    if (view.revoked !== undefined && reason !== undefined)
      throw new Cancelled(reason);
    assertAdmittedSubscribe(view, channel);
  };
  return Object.freeze({
    async open(requestId: string, channel: string): Promise<void> {
      const entry = await authority.wait(requestId, "open");
      if (entry.external?.waitChannel !== channel)
        throw new RunScopeDenied(entry.run, channel, "open unrecorded wait channel");
      await admitted(channel);
      await broker.jsm.consumers.add(stream, waitConsumerConfig(broker.space, requestId, channel));
    },
    async fetch(requestId: string): Promise<readonly RunWaitMessage[]> {
      const entry = await authority.wait(requestId, "fetch");
      const channel = entry.external?.waitChannel;
      if (typeof channel !== "string") throw new RunScopeDenied(entry.run, requestId, "fetch unrecorded wait channel");
      await admitted(channel);
      const consumer = await broker.js.consumers.get(stream, waitConsumerName(requestId));
      const info = await consumer.info();
      const expected = chatSubject(broker.space, "*", "*", channel);
      if (info.config.filter_subject !== expected || (info.config.filter_subjects?.length ?? 0) !== 0)
        throw new RunScopeDenied(entry.run, requestId, "fetch changed wait filter");
      const messages: RunWaitMessage[] = [];
      let pulled = false;
      await throughOutages(broker.nc, async () => {
        // One pull for each look of the wait, which checks its cancel and its deadline before the next one. What a
        // pull brought before its broker went away is not delivered again soon, so it is handed on.
        if (pulled) return;
        pulled = true;
        const batch = await consumer.fetch({ max_messages: 16, expires: 2_000 });
        try {
          for await (const message of batch) {
            if (!subjectMatches(expected, message.subject))
              throw new RunScopeDenied(entry.run, message.subject, "receive outside wait channel");
            if (hasStoredOrigin(message.headers)) { message.ack(); continue; }
            messages.push(Object.freeze({
              sequence: message.seq,
              subject: message.subject,
              data: message.data.slice(),
              receipt: receipts.issue(requestId, () => message.ack()),
            }));
          }
        } finally {
          batch.stop();
        }
      });
      // The read before the fetch does not order a marker written during the broker's long poll,
      // so the admission is read again before any bytes the poll returned reach the run.
      if (messages.length > 0) await admitted(channel);
      return messages;
    },
    place: () => undefined,
    quiet: () => true,
    readAt: () => undefined,
    async ack(requestId: string, receipt: WaitReceipt): Promise<void> {
      await authority.wait(requestId, "ack");
      await receipts.ack(requestId, receipt);
    },
    async close(requestId: string): Promise<void> {
      await authority.wait(requestId, "close");
      try {
        await broker.jsm.consumers.delete(stream, waitConsumerName(requestId));
      } catch (error) {
        if (!isConsumerNotFound(error)) throw error;
      }
      receipts.close(requestId);
    },
    async messageAt(requestId: string, sequence: number): Promise<Uint8Array> {
      const entry = await authority.matchedMessage(requestId, sequence);
      const channel = entry.external?.waitChannel;
      if (typeof channel !== "string") throw new RunScopeDenied(entry.run, requestId, "read unrecorded wait channel");
      await admitted(channel);
      const message = await broker.jsm.streams.getMessage(stream, { seq: sequence });
      if (message === null || message === undefined)
        throw new Error(`wait ${requestId}'s recorded message ${sequence} no longer exists`);
      if (!subjectMatches(chatSubject(broker.space, "*", "*", channel), message.subject))
        throw new RunScopeDenied(entry.run, requestId, "read outside wait channel");
      if (hasStoredOrigin(message.header))
        throw new Error("the recorded wait message carries stored-message headers. Start a new run and have the sender post a fresh message.");
      await admitted(channel);
      return message.data.slice();
    },
  });
}
