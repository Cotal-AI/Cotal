/**
 * OpenCode 2.x context compaction, journaled so it reaches the event plane in its place among the
 * turn's records. The session's event stream reports `session.compaction.started`, `.ended` and
 * `.failed`; each is written to the delta journal as a record of the connector's own, anchored at the
 * compaction's message in the session list, and the mapper publishes it only inside a run that is
 * already open.
 *
 * **How an end is tied to its start.** `.ended` names no start, and `.failed` names one only for a
 * manual compaction. OpenCode ties them itself: its projector settles the session's one running
 * `compaction` message, which keeps the id the start gave it (`inputID`, else the event's id with `msg_`
 * for `evt_`). So the attempt is that message's id, an end takes the attempt its start opened, and a
 * seat that restarted in between reads the newest `compaction` message of the session's list. No clock
 * decides which end belongs to which start.
 *
 * **Which attempts are open is the mapper's to say** (`CompactionAttempts` in connector-core). This
 * follower journals what OpenCode reports and keeps only what attribution needs: the starts OpenCode has
 * not settled yet, because a terminal that names no input settles the newest of them. The mapper ends
 * every attempt still open as `skipped` when it closes a run, and the holder asks it for the same when a
 * turn OpenCode interrupts closes the run out of band. A write the journal refused is recorded in
 * {@link OpenCode2Compaction.lost}, and the mapper then leaves that attempt unended instead of claiming
 * the conversation is unchanged.
 *
 * `session.compaction.delta` carries the summary and is never read.
 */
import { compactionRecordOf, type CompactionRecord, type CompactionValue, type DurableSource } from "@cotal-ai/connector-core";
import type { OpenCodeApi } from "./opencode2-http.js";

const PHASES: Record<string, CompactionValue["phase"]> = {
  "session.compaction.started": "started",
  "session.compaction.ended": "completed",
  "session.compaction.failed": "failed",
};

/** The fields of a 2.x event this reads. */
interface CompactionEvent {
  id?: string;
  type: string;
  created?: number;
  durable?: { aggregateID: string; seq: number };
  data?: { sessionID?: unknown; inputID?: unknown; reason?: unknown; [other: string]: unknown };
}

/** The message id OpenCode's projector gives a compaction its event opens or settles. */
const messageIdOf = (inputID: unknown, eventId: string | undefined): string | undefined => {
  const id = typeof inputID === "string" ? inputID : eventId?.replace(/^evt_/, "msg_");
  return id !== undefined && /^[A-Za-z0-9._-]{1,128}$/.test(id) ? id : undefined;
};

/** The id of the newest `compaction` message in the session's durable list, which is where OpenCode
 *  keeps the attempt a terminal event settles. */
export async function newestCompaction(api: OpenCodeApi, session: string | undefined): Promise<string | undefined> {
  if (session === undefined) return undefined;
  const page = await api<{ data?: Array<{ id?: unknown; type?: unknown }> }>(
    `/api/session/${encodeURIComponent(session)}/message?limit=200&order=desc`, undefined, 30_000,
  );
  const found = page.data?.find((m) => m.type === "compaction");
  return typeof found?.id === "string" ? messageIdOf(found.id, undefined) : undefined;
}

export interface CompactionSeat {
  /** The seat's session, or undefined before the plane is bound to it. */
  session(): string | undefined;
  /** When the journal opened. An event created before it is a replay of an earlier seat's, and is not journaled. */
  since(): number;
  /** Journal `record` at `anchor`. False when the journal is not open. */
  write(record: CompactionRecord & { gen: number }, anchor: string): boolean;
  /** The id of the newest `compaction` message in the session's durable list. */
  newest(): Promise<string | undefined>;
  warn(line: string): void;
}

/** What the journal line of a compaction edge holds: the record, and how many runs the holder had closed out
 *  of band when it was written. A record read after a later run was closed belongs to a run that is gone. */
type StampedRecord = CompactionRecord & { gen: number };

/** The records of a journal line that were written in or after the run the mapper has now, given the number of
 *  runs the holder has closed out of band that it knows of. A record that predates the latest such close was
 *  held back by the session list and would otherwise be published in a later run. */
export function recordsOfThisRun(records: readonly unknown[], closes: number): unknown[] {
  return records.filter((r) => {
    const gen = (r as { gen?: unknown } | null)?.gen;
    return typeof gen !== "number" || gen >= closes;
  });
}

export class OpenCode2Compaction {
  /** How many runs the holder has closed out of band, which the next record is stamped with. */
  private closes = 0;
  /** Starts OpenCode has not settled, oldest first: a terminal that names no input settles the newest. */
  private readonly running: string[] = [];
  private readonly lostEnds = new Set<string>();
  private mark: { aggregateID: string; seq: number } | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly seat: CompactionSeat) {}

  /** Follow one event of the session's event stream. */
  event(ev: CompactionEvent): void {
    const session = this.seat.session();
    if (session === undefined || ev.data?.sessionID !== session) return;
    const phase = PHASES[ev.type];
    if (phase === undefined || (ev.created ?? 0) < this.seat.since()) return;
    const at = ev.durable;
    if (typeof at?.aggregateID !== "string" || !Number.isFinite(at.seq)) return;
    if (this.mark?.aggregateID === at.aggregateID && at.seq <= this.mark.seq) return;
    this.mark = at;
    this.run(() => this.journal(phase, ev));
  }

  /** Resolves once every edge queued so far is journaled, so a run that closes next finds it. */
  settle(): Promise<void> {
    return this.queue;
  }

  private run(step: () => Promise<void>): void {
    this.queue = this.queue.then(step).catch((e: Error) => this.seat.warn(`compaction not published: ${e.message}`));
  }

  private async journal(phase: CompactionValue["phase"], ev: CompactionEvent): Promise<void> {
    const d = ev.data ?? {};
    const attemptId = phase === "started" ? messageIdOf(d.inputID, ev.id) : await this.ended(d.inputID, ev.id);
    if (attemptId === undefined) throw new Error(`${ev.type} names no message id`);
    if (phase === "started") this.running.push(attemptId);
    else this.running.splice(0, this.running.length, ...this.running.filter((id) => id !== attemptId));
    const record: StampedRecord = { type: "compaction", attemptId, phase, ...reasonOf(d.reason), at: ev.created ?? Date.now(), gen: this.closes };
    if (compactionRecordOf(record) === undefined) throw new Error(`${ev.type} is not a compaction record`);
    // Before the compaction's own record for a start, after it for an end.
    const written = this.seat.write(record, `${attemptId}:${phase === "started" ? -2 : -1}`);
    if (!written && phase !== "started") this.lostEnds.add(attemptId);
    if (!written) throw new Error("the event journal did not take the record");
  }

  /** The holder closed a run out of band: records written before this are not for any run after it. */
  runClosed(): void {
    this.closes += 1;
  }

  /** How many runs the holder has closed out of band. The mapper reads it, so a rebuilt mapper agrees with it. */
  get closed(): number {
    return this.closes;
  }

  /** Whether the journal refused the end of this attempt, so how it ended is not known. */
  lost(attemptId: string): boolean {
    return this.lostEnds.has(attemptId);
  }

  private async ended(inputID: unknown, eventId: string | undefined): Promise<string | undefined> {
    if (typeof inputID === "string") return messageIdOf(inputID, undefined);
    return this.running.at(-1) ?? (await this.seat.newest()) ?? messageIdOf(undefined, eventId);
  }
}

const reasonOf = (reason: unknown): { reason?: "auto" | "manual" } => (reason === "auto" || reason === "manual" ? { reason } : {});

/**
 * `source`, read only after the compaction events already handed to the follower are journaled. The
 * plugin flushes ahead of handing each event to the follower, and the follower journals asynchronously
 * (an end that names no input is attributed through an HTTP read), so a pump that reads the session
 * list meanwhile can map an `idle` first, end the open attempt as `skipped` and drop the real end that
 * is journaled next. Waiting here holds every read, whatever closed the turn.
 */
export function afterCompaction<T>(source: DurableSource<T>, settle: () => Promise<void>): DurableSource<T> {
  return {
    kind: source.kind,
    read: async (cursor) => {
      await settle();
      return source.read(cursor);
    },
    end: () => source.end(),
  };
}
