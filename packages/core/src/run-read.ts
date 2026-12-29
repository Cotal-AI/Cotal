/** Channel reads of a hosted run on a user-auth mesh (SPEC 14.8): the closed request to the issuing host, which reads
 *  the channel itself, and the rows of the login it reads with. */
import { AckPolicy, DeliverPolicy, type ConsumerConfig } from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";
import { EpEnvelopeError, type EpErrorCode } from "./endpoint-error.js";
import type { RemoteRunAdmissionRequest } from "./remote-manager-authority.js";
import { assertInboxConnId } from "./subjects.js";

/** The longest the host holds one read open for a message, and the most messages one answer holds. */
export const RUN_READ_WAIT_MS = 10_000;
export const RUN_READ_LIMIT = 16;

/** One read of a channel for an admitted run. The host takes the run's starter from the admission it reads itself. */
export interface RemoteRunReadRequest extends Omit<RemoteRunAdmissionRequest, "kind" | "run"> {
  kind: "manager-run-read";
  read: {
    runId: string;
    channel: string;
    /** The stream sequence to read behind, any earlier one. Absent, the answer holds no messages, only the place behind
     *  the stream's last one. A place in the channel, never a right to it. */
    after?: number;
    /** How long the host holds the read open while there is no message. */
    waitMs?: number;
    limit?: number;
  };
}

/** One message as the broker stored it. */
export interface RemoteRunReadMessage {
  sequence: number;
  subject: string;
  /** The payload in base64. */
  data: string;
}

export interface RemoteRunReadResult {
  v: 1;
  kind: "manager-run-read";
  requestId: string;
  runId: string;
  channel: string;
  authorized: boolean;
  /** Present, like `after`, when `authorized` is true. */
  messages?: RemoteRunReadMessage[];
  /** The stream sequence behind which the next read goes on. */
  after?: number;
  /** Present when the host cannot rule out that messages of the channel behind the request's `after` were removed
   *  before this answer. */
  gap?: true;
}

/** The one detail of a refusal for a run this manager does not host: an unknown run, one admitted on another
 *  instance and one of another owner are answered alike. */
export const RUN_NOT_HOSTED_DETAIL_KIND = "ai.cotal.run.not-hosted";

/** The host refused the read itself, so the step fails. Any other failure of the request is no answer. */
export class RunReadRefused extends EpEnvelopeError {
  constructor(code: EpErrorCode, message: string) {
    super(code, message, undefined, "not-executed");
    this.name = "RunReadRefused";
  }
}

/** How long the consumer of a read stays when the host stopped before it could delete it. */
const LEFT_MS = 60_000;

/** The consumer of one read: pulled, and never acknowledged, because the request names the place. */
export function runChannelReaderConfig({ consumer, subject }: RunChannelReaderPin, after: number | undefined): Partial<ConsumerConfig> {
  return {
    durable_name: consumer,
    filter_subject: subject,
    ack_policy: AckPolicy.None,
    ...(after === undefined ? { deliver_policy: DeliverPolicy.New } : { deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: after + 1 }),
    inactive_threshold: nanos(LEFT_MS),
    mem_storage: true,
  };
}

/** What one login reads: one consumer on the chat stream, with at most the channel's live read subject. */
export interface RunChannelReaderPin { stream: string; consumer: string; subject: string }

/** The rows of a `run-channel-reader`: the create row carries the channel's filter, so it reads no other channel. */
export function runChannelReaderPermissions(connId: string, { stream, consumer, subject }: RunChannelReaderPin): Record<string, unknown> {
  if (!/^CHAT_[A-Za-z0-9_-]+$/.test(stream)) throw new Error(`a run's channel reader reads the chat stream, not "${stream}"`);
  if (!/^wfr_[0-9a-f]{32}$/.test(consumer)) throw new Error(`"${consumer}" does not name a run's channel reader`);
  // One channel for every sender. A `*` past the two sender tokens, or a `>`, would read others beside it.
  if (!/^cotal\.[A-Za-z0-9_-]+\.chat\.\*\.\*(\.[^.*>\s]+)+$/.test(subject)) throw new Error(`"${subject}" is not the live read subject of one channel`);
  const at = `${stream}.${consumer}`;
  return {
    pub: { allow: [`$JS.API.CONSUMER.CREATE.${at}.${subject}`, `$JS.API.CONSUMER.INFO.${at}`, `$JS.API.CONSUMER.MSG.NEXT.${at}`, `$JS.API.CONSUMER.DELETE.${at}`] },
    sub: { allow: [`_INBOX_${assertInboxConnId(connId)}.>`] },
  };
}
