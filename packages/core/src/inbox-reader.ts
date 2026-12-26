import { errors, type NatsConnection } from "@nats-io/transport-node";
import { JetStreamError, type Consumer, type ConsumerMessages, type JsMsg } from "@nats-io/jetstream";
import { isConsumerNotFound, isStreamNotFound } from "./jetstream-missing.js";
import { pullWindow } from "./pull-window.js";

/** What an endpoint keeps of a reader it has to stop: the client's own readers and {@link InboxReader}. */
export interface StoppableReader { stop(): void; close(): Promise<unknown> }

/** What the reader says about its consumer: the broker deleted it, does not have it, or has it. */
export type ReaderReport = "deleted" | "missing" | "found";

/** How long one pull waits for messages, and the longest wait before a failed one is tried again. */
const PULL_MS = 30_000;

/** The broker's word that the consumer, or its stream, is not there. The client also throws it from a pull. */
const isMissing = (error: unknown): boolean => isConsumerNotFound(error) || isStreamNotFound(error);

/** A refusal that the same pull would get again: a bad request, or a consumer that does not allow it. Missed
 *  heartbeats, a broker without a leader, too many waiting pulls and a missing consumer can pass. */
const isFinal = (error: unknown): boolean => {
  if (isMissing(error)) return false;
  return !(error instanceof JetStreamError) || (error as { code?: number }).code === 400
    || /^(exceeded maxrequest|consumer is push based)/i.test(error.message);
};

/** On a closed connection the broker gives the message out again after its acknowledgement wait. */
const giveBack = (m: JsMsg): void => { try { m.nak(); } catch { /* the connection is closed */ } };

/** Reads a stored inbox and stays on it, one pull bounded by bytes after the other. The client's own
 *  consume follows a consumer by message count, whatever the messages weigh. By bytes it asks each time for
 *  what was just used, so its budget ends up in many small pulls. A large message fits none of them, and the client then waits
 *  30 seconds or more before it asks again.
 *
 *  Each pull is read to its own end. Other readers follow on this consumer, so a pull left open would take
 *  a message that nobody reads, and it would only come again after the acknowledgement wait.
 *
 *  It asks for nothing until it is read, and it is read once. After a failed pull it asks the broker for the
 *  consumer, and pulls again only once the broker has answered that it is there. A pull the broker refuses for
 *  good twice, under the same byte limit, ends the read with that error. `report` must not throw. */
export class InboxReader implements StoppableReader, AsyncIterable<JsMsg> {
  private stopped = false;
  private read: AsyncGenerator<JsMsg, void, void> | undefined;
  private current: ConsumerMessages | undefined;
  private wake!: () => void;
  private readonly stopping = new Promise<void>((resolve) => { this.wake = resolve; });
  /** Settles when the read asks for nothing more: it has ended, or it has handed out a message. */
  private idle: Promise<void> = Promise.resolve();
  private rest: () => void = () => {};
  /** The broker refused a pull for good, and the consumer's byte limit is still the one that pull kept to. */
  private refused = false;
  /** The consumer's byte limit when the last pull began. The client can read a newer one while the pull is open. */
  private asked: number | undefined;

  constructor(
    private readonly nc: NatsConnection, private readonly consumer: Consumer, private readonly report: (report: ReaderReport) => void = () => {},
  ) {
    if (this.over) throw new errors.ClosedConnectionError();
    void nc.closed().then(this.wake);
  }

  [Symbol.asyncIterator](): AsyncGenerator<JsMsg, void, void> {
    if (this.read) throw new Error("this inbox is already being read");
    return this.read = this.messages();
  }

  private get over(): boolean {
    return this.stopped || this.nc.isClosed() || this.nc.isDraining();
  }

  private busy(): void {
    this.idle = new Promise((resolve) => { this.rest = resolve; });
  }

  private async *messages(): AsyncGenerator<JsMsg, void, void> {
    let failures = 0;
    this.busy();
    try {
      while (!this.over) {
        this.asked = (await this.consumer.info(true)).config.max_bytes;
        try {
          for await (const m of pullWindow(this.nc, this.consumer, Infinity, PULL_MS, (iter) => this.opened(iter))) {
            failures = 0;
            this.refused = false;
            // It came before the pull was stopped, so the broker gives it to the next reader.
            if (this.over) { giveBack(m); continue; }
            this.rest();
            yield m;
            this.busy();
          }
          failures = 0;
          this.refused = false;
        } catch (error) {
          if (this.over) return;
          // The first refusal can come from a limit that was changed meanwhile: the question below reads it again.
          if (isFinal(error) && this.refused) throw error;
          this.refused ||= isFinal(error);
          // The first failure is tried again at once, the next ones after 1, 2, 4 seconds and so on. The report of
          // a second absence is a warning, so that question waits longer.
          for (let answer: ReaderReport | undefined; answer !== "found" && !this.over;) {
            if (answer === "missing") await this.pause(PULL_MS);
            else if (failures > 0) await this.pause(500 * 2 ** failures);
            failures++;
            answer = await this.ask();
          }
        }
      }
    } finally {
      this.rest();
    }
  }

  /** The broker's own word whether the consumer is there, or nothing where it gave none. */
  private async ask(): Promise<ReaderReport | undefined> {
    if (this.over) return undefined;
    const answer = await Promise.race([
      this.stopping.then(() => undefined),
      this.consumer.info().then(({ config }) => {
        if (config.max_bytes !== this.asked) this.refused = false;
        return "found" as const;
      }, (error: unknown) => isMissing(error) ? "missing" as const : undefined),
    ]);
    if (this.over || !answer) return undefined;
    this.report(answer);
    return answer;
  }

  private async pause(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.stopping, new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.min(ms, PULL_MS)); })]);
    clearTimeout(timer);
  }

  private opened(iter: ConsumerMessages): boolean {
    if (this.over) return false;
    this.current = iter;
    void (async () => {
      for await (const { type } of iter.status()) if (type === "consumer_deleted" && !this.over) this.report("deleted");
    })();
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.wake();
    this.current?.stop();
  }

  /** Stops reading and resolves when nothing is asked or reported any more. While a message is with the caller
   *  that is at once: the messages behind it are given back when the caller asks for the next one. */
  async close(): Promise<void> {
    this.stop();
    await this.idle;
  }
}
