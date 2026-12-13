/**
 * The repair of a 2.x seat whose saved read position is a fork's notice.
 *
 * A forked seat's log can hold its position on the notice OpenCode writes into a fork
 * (`msg_fork_notice_<fork id>:-1`). The source does not hand the notice over as a record, and its id
 * sorts above every id written after it, so that position matches no record and nothing after it is
 * read: the seat publishes nothing more. Its run, opened by the first turn written after the notice,
 * stays open, and so do the streamed messages of that turn.
 *
 * At the emitter's start, after recovery, the first read from such a position returns one `idle`
 * record carrying how the first turn after that notice ended, as the session recorded it: the first
 * `idle` after the notice and before the next turn's prompt, with its error and time, or `interrupted`
 * when there is none. The mapper closes the open streams and the run from it, as it closes any turn.
 * The record's position is the last record a read would hand over now, so an element still in flight
 * is read once it settles. One newest-first read of the list, back to that notice, gives both.
 *
 * Turns written between that first turn and the repair stay unpublished: nothing is replayed. A log
 * with no bracket state cannot say what is open, so it is not repaired. A stream the delta journal
 * never recorded is not ended here, so the close is refused and the plane starts again; the repair is
 * tried at most {@link REPAIR_ATTEMPTS} times a process, and after that the position stays as it was.
 */
import type { DeltaMergedSource, DurableSource, Merged, SourceRead } from "@cotal-ai/connector-core";
import { settledPosition, type OpenCode2Message, type OpenCode2MessagePage, type OpenCode2Record } from "./agui-source2.js";

const NOTICE = /^(msg_fork_notice_[^:]+):-1$/;

/** How many emitter starts in one process may try the repair. */
export const REPAIR_ATTEMPTS = 3;

/** What the log says is open at this start. */
interface OpenAtStart {
  /** False for a first-format log, which records nothing of what is open. */
  known: boolean;
  /** Whether a run is open. */
  run: boolean;
}

/** The messages written after the notice `noticeId`, oldest first, read newest first until the notice;
 *  undefined when no page holds it. */
async function afterNotice(page: (next: string | undefined) => Promise<OpenCode2MessagePage>, noticeId: string): Promise<OpenCode2Message[] | undefined> {
  const newer: OpenCode2Message[] = [];
  for (let next: string | undefined; ; ) {
    const p = await page(next);
    const at = p.data.findIndex((m) => m.id === noticeId);
    if (at >= 0) return [...newer, ...p.data.slice(0, at)].reverse();
    newer.push(...p.data);
    if (p.data.length === 0 || !p.cursor.next || p.cursor.next === next) return undefined;
    next = p.cursor.next;
  }
}

/** How the first turn in `written` ended: its `idle` before the next turn's prompt, if it has one. A prompt
 *  after any of the first turn's records, its own prompt or its steps, starts the next turn. */
function firstTurnEnd(written: OpenCode2Message[]): OpenCode2Message | undefined {
  let begun = false;
  for (const m of written) {
    if (m.type === "idle") return m;
    if (m.type === "user" && begun) return undefined;
    if (m.type === "user" || m.type === "assistant") begun = true;
  }
  return undefined;
}

/** The source the emitter reads, repairing a position on a fork's notice at its first read. */
export class ForkNoticeRepair implements DurableSource<Merged<OpenCode2Record>> {
  readonly kind: string;
  private first = true;
  /** The repair's position, until a read from it shows the emitter accepted the repair's frame. */
  private unconfirmed?: { cursor: string; outcome: string };

  constructor(
    /** The source the emitter would read otherwise. */
    private readonly inner: DurableSource<Merged<OpenCode2Record>>,
    /** The merged source under it, which splits a position into its session and journal halves. */
    private readonly merged: DeltaMergedSource<OpenCode2Record>,
    private readonly page: (next: string | undefined) => Promise<OpenCode2MessagePage>,
    private readonly open: OpenAtStart,
    /** The attempts left in this process, shared by every start's repair. */
    private readonly attempts: { left: number },
    private readonly log: (line: string) => void,
  ) {
    this.kind = inner.kind;
  }

  async read(cursor: string | undefined): Promise<SourceRead<Merged<OpenCode2Record>>> {
    if (this.unconfirmed !== undefined && cursor === this.unconfirmed.cursor) {
      this.log(`AG-UI: the resume cursor was on a fork's notice; the turn left open is closed as ${this.unconfirmed.outcome} and reading continues from the session's end`);
      this.unconfirmed = undefined;
    }
    const first = this.first;
    this.first = false;
    const notice = first && cursor !== undefined ? NOTICE.exec(this.merged.harnessOf(cursor))?.[1] : undefined;
    if (notice === undefined || this.attempts.left <= 0) return this.inner.read(cursor);
    if (!this.open.known) {
      this.log("AG-UI: the resume cursor is on a fork's notice, and this log does not record what is open, so it is not repaired");
      return this.inner.read(cursor);
    }
    const written = await afterNotice(this.page, notice);
    const position = written === undefined ? undefined : settledPosition(written);
    if (written === undefined || position === undefined) return this.inner.read(cursor);
    this.attempts.left -= 1;
    const end = firstTurnEnd(written);
    const outcome = end?.outcome === "succeeded" || end?.outcome === "failed" ? end.outcome : "interrupted";
    // The mapper reads an idle's type, time, outcome and error.
    const idle: OpenCode2Message = {
      id: "msg_fork_notice_repair", type: "idle", time: { created: end?.time.created ?? Date.now() }, outcome, ...(end?.error ? { error: end.error } : {}),
    };
    const at = this.merged.start(position);
    if (this.open.run) this.unconfirmed = { cursor: at, outcome };
    return { records: [{ value: { harness: { message: idle, index: -1 } }, cursor: at }], cursor: at };
  }

  end(): Promise<string> {
    return this.inner.end();
  }
}
