/**
 * Claude's streamed reply text on the event plane. The command mod relays the lines Claude Code
 * shows while a reply streams (its `MessageDisplay` event), and the seat journals them in the
 * thread's delta journal.
 *
 * **The tie is order.** A flush names its prompt (`prompt_id`) and a display id of its own, and the
 * transcript records neither the display id nor the turn id. The prompt id is on the prompt's user
 * entry as `promptId`. So the mod numbers each prompt's main-thread messages in the order they
 * stream, and the mapper numbers that prompt's saved text blocks the same way. A saved text that
 * does not begin with what streamed under its number is the mismatch case of {@link StreamedParts}:
 * the streamed part ends, and the saved text is published as a message of its own.
 */
import { createReadStream, existsSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import {
  DeltaJournal, JsonlFileSource, StreamedParts, textMessageContent, textMessageEnd, textMessageStart,
  type AguiEvent, type CompactionAttempts, type CompactionRecord, type CotalMeta, type DurableSource, type Merged, type OrderedSource, type SourceRead,
} from "@cotal-ai/connector-core";
import type { ClaudeEntry } from "./agui-map.js";
import type { ModCompaction, ModDelta } from "./command-frames.js";

/** The journal key of the `n`-th main-thread text message, from 1, of the prompt `promptId`. The
 *  prefix keeps it apart from the `<uuid>#<i>` id a message mapped without streaming gets. */
export function claudeStreamKey(promptId: string, n: number): string {
  return `stream:${promptId}:${n}`;
}

/** Numbers each prompt's saved text blocks as the mod numbers its streamed messages. */
export class ClaudeStreamOrder {
  constructor(
    private prompt: string | undefined = undefined,
    private n = 0,
  ) {}

  copy(): ClaudeStreamOrder {
    return new ClaudeStreamOrder(this.prompt, this.n);
  }

  /** A main-thread user entry names the prompt its turn belongs to; a tool result names it again. */
  observe(entry: ClaudeEntry): void {
    if (entry.type !== "user" || entry.isSidechain || typeof entry.promptId !== "string" || entry.promptId === this.prompt) return;
    this.prompt = entry.promptId;
    this.n = 0;
  }

  /** The key of a saved text block, or undefined for one that never streamed: a subagent's, an
   *  empty one, or one before any prompt this order saw. */
  next(entry: ClaudeEntry, text: string): string | undefined {
    if (entry.isSidechain || text === "" || this.prompt === undefined) return undefined;
    return claudeStreamKey(this.prompt, ++this.n);
  }
}

/** Rebuild stream numbering at the WAL's transcript cursor. Keep a checkpoint separate from the
 *  live mapper, which can number records the WAL has not committed if a pump fails. */
export class ClaudeStreamPrimer {
  private readonly file: JsonlFileSource<ClaudeEntry>;
  private checkpoint?: { cursor: string; order: ClaudeStreamOrder };

  constructor(private readonly path: string) {
    this.file = new JsonlFileSource(path);
  }

  async at(cursor: string | undefined): Promise<ClaudeStreamOrder> {
    if (cursor === undefined) return new ClaudeStreamOrder();
    const end = JsonlFileSource.offsetOf(cursor);
    if (end === 0) return new ClaudeStreamOrder();
    const previous = this.checkpoint;
    const start = previous === undefined ? 0 : JsonlFileSource.offsetOf(previous.cursor);
    // Reuse only a checkpoint on the same, still-valid prefix as the requested position.
    const reuse = previous !== undefined && start <= end &&
      this.file.holdsSync(previous.cursor) && (previous.cursor === cursor || this.file.holdsSync(cursor));
    const order = reuse ? previous.order.copy() : new ClaudeStreamOrder();
    const from = reuse ? start : 0;
    if (from < end) {
      const lines = createInterface({ input: createReadStream(this.path, { start: from, end: end - 1 }), crlfDelay: Infinity });
      for await (const line of lines) {
        let entry: ClaudeEntry;
        try {
          entry = JSON.parse(line) as ClaudeEntry;
        } catch {
          continue;
        }
        order.observe(entry);
        const content = entry.type === "assistant" ? entry.message?.content : undefined;
        if (Array.isArray(content)) for (const b of content) if (b.type === "text" && typeof b.text === "string") order.next(entry, b.text);
      }
    }
    if (from === end || this.file.holdsSync(cursor)) this.checkpoint = { cursor, order: order.copy() };
    return order;
  }
}

/** The transcript source in the order a delta journal is anchored to: its cursors compared by
 *  offset, and the anchor its end read in one synchronous step. */
export class OrderedTranscript implements OrderedSource<ClaudeEntry> {
  readonly kind: string;
  private readonly file: JsonlFileSource<ClaudeEntry>;

  constructor(
    private readonly inner: DurableSource<ClaudeEntry>,
    readonly path: string,
  ) {
    this.kind = inner.kind;
    this.file = new JsonlFileSource(path);
  }

  read(cursor: string | undefined): Promise<SourceRead<ClaudeEntry>> {
    return this.inner.read(cursor);
  }

  end(): Promise<string> {
    return this.inner.end();
  }

  compare(a: string, b: string): number {
    return this.file.compare(a, b);
  }

  anchor(): string {
    return this.file.endSync();
  }
}

/** What the mapper keeps for streaming: the numbering and the parts open on the wire. */
export interface ClaudeStreamState {
  order: ClaudeStreamOrder;
  parts: StreamedParts;
}

/** A journal line under the open run: the parts it streams, and the end of the parts it abandons.
 *  With no run open, a line maps to nothing and opens no part. */
export function mapStreamLine(
  s: ClaudeStreamState, open: string | null, line: Exclude<Merged<ClaudeEntry>, { harness: unknown }>, attempts: CompactionAttempts,
): { runId: string; events: AguiEvent[] } | null {
  if (open === null) return null;
  const events = [
    ...line.deltas.flatMap((d) => s.parts.delta(d, line.timestamp)), ...s.parts.end(line.ends ?? [], line.timestamp),
    ...attempts.markers(line.records ?? []),
  ];
  return events.length === 0 ? null : { runId: open, events };
}

/** A saved assistant text block: the close of what streamed under its number, then the block as a
 *  message of its own when nothing streamed or the saved text does not continue what did. */
export function savedText(
  s: ClaudeStreamState | undefined, entry: ClaudeEntry, messageId: string, text: string, ts: number, meta: { cotal?: CotalMeta },
): AguiEvent[] {
  const key = s?.order.next(entry, text);
  const closed = key === undefined ? { events: [], mapAsNew: true } : s!.parts.saved(key, text, ts);
  if (!closed.mapAsNew) return closed.events;
  return [
    ...closed.events,
    textMessageStart({ messageId, timestamp: ts, role: "assistant", ...meta }),
    textMessageContent({ messageId, delta: text, timestamp: ts }),
    textMessageEnd({ messageId, timestamp: ts }),
  ];
}

/** A saved text block Claude Code shows nothing for: none of it publishes, and what streamed under its
 *  number ends there. */
export function hiddenText(s: ClaudeStreamState | undefined, entry: ClaudeEntry, text: string, ts: number): AguiEvent[] {
  const key = s?.order.next(entry, text);
  return key === undefined ? [] : s!.parts.end([key], ts);
}

/** The delta journal of the transcript the plane adopted. The text the mod relays goes in, and a
 *  turn's end abandons the streams no saved entry closed. The compaction edges the mod relays go in
 *  too; the mapper owns which attempts are open, and this keeps only the ends it could not write. */
export class StreamJournal {
  private current?: { transcript: OrderedTranscript; journal: DeltaJournal; journalPath: string; keys: Set<string> };
  private closed = false;
  private readonly opening = new Map<string, Promise<{ transcript: OrderedTranscript; journalPath: string }>>();
  private readonly lostEnds = new Set<string>();
  /** Attempts the mod started whose end the journal has not seen. */
  private readonly heard = new Set<string>();

  constructor(private readonly opts: {
    /** The thread's journal path, in its WAL directory. */
    path: (threadId: string) => Promise<string>;
    /** A line was written for the transcript at `path`. */
    wake: (path: string) => void;
  }) {}

  /** Open the journal of the transcript at `path`, once, before anything positions on it, so every
   *  read and every terminal's position is a merged cursor. A call that arrives while the open of
   *  the same path is still running joins it, so the path, and the lock it takes, is asked for once. */
  open(path: string): Promise<{ transcript: OrderedTranscript; journalPath: string }> {
    if (this.current?.transcript.path === path) return Promise.resolve(this.current);
    const running = this.opening.get(path);
    if (running) return running;
    const attempt: Promise<{ transcript: OrderedTranscript; journalPath: string }> = this.openOnce(path).finally(() => {
      if (this.opening.get(path) === attempt) this.opening.delete(path);
    });
    this.opening.set(path, attempt);
    return attempt;
  }

  private async openOnce(path: string): Promise<{ transcript: OrderedTranscript; journalPath: string }> {
    if (this.current?.transcript.path === path) return this.current;
    const journalPath = await this.opts.path(basename(path, ".jsonl"));
    if (this.current?.transcript.path === path) return this.current;
    this.current?.journal.close();
    const transcript = new OrderedTranscript(new JsonlFileSource(path), path);
    const journal = DeltaJournal.open({
      path: journalPath,
      anchor: () => transcript.anchor(),
      onWrite: () => this.opts.wake(path),
      onError: (error) => warn(`streamed reply text could not be journaled; the saved text carries it: ${error.message}`),
    });
    this.current = { transcript, journal, journalPath, keys: new Set() };
    return this.current;
  }

  /** Journal reply text the mod relayed. Dropped before the transcript exists or was adopted. */
  deltas(list: readonly ModDelta[]): void {
    const c = this.current;
    if (!c || this.closed || !existsSync(c.transcript.path)) return;
    // A helper can finish after the same reader has switched conversations.
    const session = basename(c.transcript.path, ".jsonl");
    for (const d of list) {
      if (d.session !== session || d.transcript !== c.transcript.path) continue;
      c.keys.add(d.key);
      c.journal.append({ key: d.key, kind: "text", text: d.text });
    }
  }

  /** Journal one edge of a compaction the mod relayed, at the transcript's end now. An end the journal
   *  refuses is remembered, so the mapper does not end that attempt as `skipped`. */
  compaction(edge: ModCompaction): void {
    const c = this.current;
    if (!c || this.closed || !existsSync(c.transcript.path)) return;
    const record: CompactionRecord = { type: "compaction", ...edge, at: Date.now() };
    let written = false;
    try {
      written = c.journal.record(record);
    } catch (e) {
      warn(`a compaction edge could not be journaled: ${(e as Error).message}`);
    }
    if (written && edge.phase === "started") this.heard.add(edge.attemptId);
    if (edge.phase !== "started") this.heard.delete(edge.attemptId);
    if (!written && edge.phase !== "started") this.lostEnds.add(edge.attemptId);
  }

  /** The mod's reader was replaced or went away, or the mod said it could not deliver an edge: every attempt
   *  still open lost its feed, so no end is made up for it. An end the app reports for it later is still
   *  published as reported. Said once for each. */
  feedLost(): void {
    for (const attemptId of this.heard) {
      if (this.lostEnds.has(attemptId)) continue;
      this.lostEnds.add(attemptId);
      warn(`the compaction ${attemptId} lost its feed from Claude Code (the command mod's reader reconnected or could not deliver); no end will be made up for it`);
    }
    this.heard.clear();
  }

  /** Whether the journal refused the end of this attempt, so how it ended is not known. */
  lost(attemptId: string): boolean {
    return this.lostEnds.has(attemptId);
  }

  /** End the streams of the turn that no saved entry closed. */
  endStreams(): void {
    const c = this.current;
    if (!c || this.closed || c.keys.size === 0) return;
    const keys = [...c.keys];
    c.keys.clear();
    try {
      c.journal.abandon(keys);
    } catch (e) {
      warn(`the turn's streamed reply text could not be ended: ${(e as Error).message}`);
    }
  }

  close(): void {
    this.closed = true;
    this.current?.journal.close();
  }
}

const warn = (msg: string): void => void process.stderr.write(`[cotal-connector] ${msg}\n`);
