/**
 * A {@link DurableSource} over an OpenCode 2.x session, read through `GET /api/session/:id/message`,
 * the server's supported message list. The shapes below were measured against OpenCode 2.2.5; the
 * redacted captures are `smoke/fixtures/opencode2-sessions.json`.
 *
 * **What 2.x writes, and why it decides the record and the settle rule.** Each model step is one
 * `assistant` message whose `content` holds its elements in the order they started: `text` and
 * `reasoning` carry no id and no end mark of their own, and a `tool` carries its call id and a state
 * that moves from `streaming` to `running` to `completed` or `error`. Streamed deltas never reach
 * the list: a text element holds `""` until it ends and then its whole text. The message gets
 * `time.streamed` once the step's output has ended and `time.completed` once its tools have too.
 * Each turn closes with an `idle` message carrying the turn's `outcome`, so the end of a turn and how
 * it ended are records in order. A prompt sent while a turn runs waits in the session inbox and
 * enters the list only when it is delivered at a step boundary.
 *
 * So a record is one element, keyed by its message id and its position, and the cursor is that pair
 * compared as an order. Message ids sort by creation (measured on every captured session). Each
 * assistant header is read before its elements so streamed deltas have a stable anchor. A step with
 * no output still holds the read after that header, like any unsettled element. A tool is two
 * records at its position: its call, settled once its input is final (`running`), and then its
 * result, so a call shows while it runs, as OpenCode's own ACP agent shows it. The call's cursor is
 * the position with `:call` after it.
 */
import type { OrderedSource, SourceRead } from "@cotal-ai/connector-core";

/** The fields of a 2.x message this source and its mapper read. */
export interface OpenCode2Message {
  id: string;
  /** `assistant`, `user`, `idle`, `synthetic`, `system`, `skill`, `shell`, `compaction`, or a
   *  `*-switched` setting change. */
  type: string;
  time: { created: number; streamed?: number; completed?: number };
  /** What a user message says. */
  text?: string;
  /** An assistant message's elements, in the order they started. */
  content?: OpenCode2Element[];
  /** How the turn an `idle` message closes ended. */
  outcome?: "succeeded" | "failed" | "interrupted";
  error?: { type?: string; message?: string };
}

export type OpenCode2Element =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string; time?: { created: number; completed?: number } }
  | {
      type: "tool";
      id: string;
      name: string;
      state: {
        status: "streaming" | "running" | "completed" | "error";
        input?: unknown;
        content?: Array<{ type: string; text?: string }>;
        error?: { type?: string; message?: string };
      };
      time: { created: number; ran?: number; completed?: number };
    };

/** One page of the message list, newest first, with the keyset cursor of the page after it. */
export interface OpenCode2MessagePage {
  data: OpenCode2Message[];
  cursor: { next?: string | null };
}

/** Fetches the newest page, or the page after the one whose `cursor.next` is passed. Injected so the
 *  source can be read without a server. */
type FetchMessagePage = (next: string | undefined) => Promise<OpenCode2MessagePage>;

/** One element of an assistant message at its position, or a message with no element at `-1`. */
export interface OpenCode2Record {
  message: OpenCode2Message;
  index: number;
  element?: OpenCode2Element;
  /** The record of a tool's call, which comes before the tool's own record, its result. */
  call?: true;
}

/** The id a fork gives a copy of the source's n-th message: OpenCode's own 26-character id of the fork, then
 *  `_` and n. The copies of one fork share the prefix, and n counts them in the order they were written. */
const COPY_ID = /^(msg_[0-9a-f]{12}[0-9A-Za-z]{14})_([1-9]\d{0,8})$/;

/** Orders two message ids as strings, except among the ids that start with one fork's copy prefix and `_`.
 *  Those come as one run of the string order, and inside it the ids that are not copies (`<prefix>_1a`) come
 *  first, as strings, and the copies after them, by n, because `_10` sorts before `_2` as a string. Putting a
 *  run of the string order in a new order of its own leaves every other pair as it was, so this is one order
 *  and not a mix of two that can disagree about three ids. */
function compareIds(a: string, b: string): number {
  const x = COPY_ID.exec(a);
  const y = COPY_ID.exec(b);
  if (x && y && x[1] === y[1]) return Number(x[2]) - Number(y[2]);
  if (x && b.startsWith(`${x[1]}_`)) return 1;
  if (y && a.startsWith(`${y[1]}_`)) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The message OpenCode's fork hook writes into a fork under the id `msg_fork_notice_<fork session id>`. Its id
 *  sorts above every id written after it, so it can be no position. No other message is skipped. */
const FORK_NOTICE_PREFIX = "msg_fork_notice_";

/** The log line for a read position on a fork's notice. It says what is true of that position, so that it is not
 *  taken for a revert. */
export const stuckPositionLine = (cursor: string): string =>
  `AG-UI: the resume cursor is on the notice OpenCode wrote when this session was forked, not on a removed message, so nothing after it is read: ${cursor}`;
const isForkNotice = (m: OpenCode2Message): boolean => m.type === "synthetic" && m.id.startsWith(FORK_NOTICE_PREFIX);

/** A position before this assistant step's parts but after the prompt that started its run. */
export const stepAnchor2 = (messageId: string): string => `${messageId}:-2`;

interface Position {
  messageId: string;
  index: number;
  call: boolean;
}

function cursorOf(record: OpenCode2Record): string {
  return `${record.message.id}:${record.index}${record.call ? ":call" : ""}`;
}

function parseCursor(cursor: string): Position {
  const i = cursor.indexOf(":");
  const m = /^(-2|-1|0|[1-9]\d*)(:call)?$/.exec(cursor.slice(i + 1));
  if (i <= 0 || !m || (m[2] !== undefined && m[1]!.startsWith("-"))) {
    throw new Error(`OpenCode2SessionSource: malformed cursor ${JSON.stringify(cursor)} (want <messageId>:<index>, or <messageId>:<index>:call)`);
  }
  return { messageId: cursor.slice(0, i), index: Number(m[1]), call: m[2] !== undefined };
}

/** Negative when `x` is before `y`, zero at the same position, positive after. A tool's call comes
 *  before its result. */
function comparePositions(x: Position, y: Position): number {
  if (x.messageId !== y.messageId) return compareIds(x.messageId, y.messageId);
  return x.index - y.index || Number(!x.call) - Number(!y.call);
}

/** Negative when position `a` is before `b`, zero at the same position, positive after. The empty
 *  cursor is before every record. */
export function compareCursors2(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "") return -1;
  if (b === "") return 1;
  return comparePositions(parseCursor(a), parseCursor(b));
}

function isAfter(record: OpenCode2Record, at: Position): boolean {
  return comparePositions({ messageId: record.message.id, index: record.index, call: record.call === true }, at) > 0;
}

/**
 * Whether emitting from this record now cannot be contradicted later. A record of a turn that has
 * ended is settled whatever its own marks say, because nothing more is written for it.
 */
function isSettled(record: OpenCode2Record, turnEnded: boolean): boolean {
  const { message, element } = record;
  if (message.type !== "assistant") return true; // written whole
  if (record.index === -2) return true; // the step exists, even if its output does not yet
  if (message.time.completed !== undefined || turnEnded) return true;
  if (element === undefined) return false; // a step that has not written anything yet
  // A tool's call is final once its input is, and its result once the tool has run.
  if (element.type === "tool") return record.call ? element.state.status !== "streaming" : element.state.status === "completed" || element.state.status === "error";
  return message.time.streamed !== undefined;
}

/** The records of `messages` in session order, each with whether a later `idle` has ended its turn. A fork's
 *  notice maps to nothing and is not a position: it has a fixed id that sorts above every id written after it,
 *  which would leave every later record behind the cursor. */
function orderedRecords(list: OpenCode2Message[]): Array<{ record: OpenCode2Record; turnEnded: boolean }> {
  const messages = list.filter((m) => !isForkNotice(m)).sort((a, b) => compareIds(a.id, b.id));
  const lastIdle = messages.findLast((m) => m.type === "idle")?.id;
  const ordered: Array<{ record: OpenCode2Record; turnEnded: boolean }> = [];
  for (const message of messages) {
    const turnEnded = lastIdle !== undefined && compareIds(message.id, lastIdle) < 0;
    const content = message.type === "assistant" ? (message.content ?? []) : [];
    if (message.type === "assistant") ordered.push({ record: { message, index: -2 }, turnEnded });
    if (content.length === 0) ordered.push({ record: { message, index: -1 }, turnEnded });
    content.forEach((element, index) => {
      if (element.type === "tool") ordered.push({ record: { message, index, element, call: true }, turnEnded });
      ordered.push({ record: { message, index, element }, turnEnded });
    });
  }
  return ordered;
}

/** The position of the last record of `messages` a read would hand over now: the end of their settled run from
 *  the front, as {@link OpenCode2SessionSource.read} stops at the first record that is not settled, except that it
 *  stops before a tool's call whose result is not settled yet. A position between the two would leave the result
 *  to be read with no call before it. Undefined when the first record is not settled or there is none. */
export function settledPosition(messages: OpenCode2Message[]): string | undefined {
  const ordered = orderedRecords(messages);
  let last: string | undefined;
  for (const [i, { record, turnEnded }] of ordered.entries()) {
    if (!isSettled(record, turnEnded)) break;
    const result = record.call ? ordered[i + 1] : undefined;
    if (record.call && (result === undefined || !isSettled(result.record, result.turnEnded))) break;
    last = cursorOf(record);
  }
  return last;
}

interface OpenCode2SessionSourceOptions {
  page: FetchMessagePage;
  /** Called once per cursor whose record is no longer in the session, which is what a revert does.
   *  The read stays correct without it, because the cursor is compared as an order. */
  onVanished?: (cursor: string) => void;
  /** Called once per cursor that names a fork's notice (`msg_fork_notice_<id>:-1`, the form the cursor of a message
   *  with no content takes): the position of a seat that saved it before the notice was skipped. No read moves on
   *  from it, and it is not a revert. The id is the one OpenCode's fork hook writes, so it is told by the id and
   *  the form of the cursor, not by finding the message, which a read stops short of. */
  onStuck?: (cursor: string) => void;
}

export class OpenCode2SessionSource implements OrderedSource<OpenCode2Record> {
  readonly kind = "opencode2-session";
  private readonly page: FetchMessagePage;
  private readonly onVanished?: (cursor: string) => void;
  private readonly onStuck?: (cursor: string) => void;
  private reportedVanished?: string;

  constructor(opts: OpenCode2SessionSourceOptions) {
    this.page = opts.page;
    this.onVanished = opts.onVanished;
    this.onStuck = opts.onStuck;
  }

  /** Every message at or after `from`, or the whole session when `from` is absent. Pages run newest
   *  first, so the read stops at the first page that reaches back to `from`. */
  private async messages(from: string | undefined): Promise<OpenCode2Message[]> {
    const out: OpenCode2Message[] = [];
    let next: string | undefined;
    for (;;) {
      const page = await this.page(next);
      out.push(...page.data);
      const oldest = page.data.findLast((m) => !isForkNotice(m));
      if (page.data.length === 0 || !page.cursor.next || (from !== undefined && oldest !== undefined && compareIds(oldest.id, from) <= 0)) return out;
      next = page.cursor.next;
    }
  }

  private async ordered(from: string | undefined): Promise<Array<{ record: OpenCode2Record; turnEnded: boolean }>> {
    return orderedRecords(await this.messages(from));
  }

  compare(a: string, b: string): number {
    return compareCursors2(a, b);
  }

  /** The last element of the newest message, as the first entry of the newest page names it. A fork's notice is
   *  that entry in a fork that has written nothing since, so the end is the first entry that is not one, on a
   *  later page if the first holds nothing else. */
  async end(): Promise<string> {
    for (let next: string | undefined; ; ) {
      const page = await this.page(next);
      const newest = page.data.find((m) => !isForkNotice(m));
      if (newest !== undefined) {
        const count = newest.type === "assistant" ? (newest.content?.length ?? 0) : 0;
        return `${newest.id}:${count - 1}`;
      }
      if (page.data.length === 0 || !page.cursor.next) return "";
      next = page.cursor.next;
    }
  }

  async read(cursor: string | undefined): Promise<SourceRead<OpenCode2Record>> {
    // A fresh adopt must not rebroadcast the session's history, so it returns the end and nothing else.
    if (cursor === undefined) return { records: [], cursor: await this.end() };
    const at = cursor === "" ? undefined : parseCursor(cursor);
    const ordered = await this.ordered(at?.messageId);
    if (at !== undefined && this.reportedVanished !== cursor && !ordered.some(({ record }) => cursorOf(record) === cursor)) {
      this.reportedVanished = cursor;
      if (at.messageId.startsWith(FORK_NOTICE_PREFIX) && at.index === -1 && !at.call) this.onStuck?.(cursor);
      else this.onVanished?.(cursor);
    }
    // The settled run from the front, stopping at the first record that is not: emitting around one
    // would publish out of order, and advancing past it would drop it for good.
    const records: SourceRead<OpenCode2Record>["records"] = [];
    for (const { record, turnEnded } of ordered) {
      if (at !== undefined && !isAfter(record, at)) continue;
      if (!isSettled(record, turnEnded)) break;
      records.push({ value: record, cursor: cursorOf(record) });
    }
    return { records, cursor: records.at(-1)?.cursor ?? cursor };
  }
}
