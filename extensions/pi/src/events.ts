import { principalKey } from "@cotal-ai/core";
import { existsSync } from "node:fs";
import {
  AguiEmitter, AguiEmitterHolder, DeltaJournal, DeltaMergedSource, EventWal, FileSubjectFrontier,
  ensureEventWalDir, eventWalLocation, JsonlFileSource, resolveEventsStateRoot, streamSeed,
  type DisplayedRun, type HeldEventWalLocation, type Merged, type MeshAgent, type PrincipalLock,
} from "@cotal-ai/connector-core";
import { createTrackedPiMapper, piStreamKey, type PiSessionEntry, type TrackedPiMapper } from "./agui-map.js";
import { PiSessionSource } from "./agui-source.js";

const FIRST_FILE = "pi:first-file";
const personalWriters = new Set<string>();

/** The fields of Pi's `message_update` event a delta is taken from. */
interface PiStreamUpdate {
  type: string;
  contentIndex?: number;
  delta?: string;
  partial?: { timestamp: number; content?: ReadonlyArray<{ type?: string; redacted?: boolean }> };
}

/** What one adopted native session reads: Pi's file merged with the deltas its replies streamed. */
interface Adopted {
  source: DeltaMergedSource<PiSessionEntry>;
  journalPath: string;
}

export interface PiOpenRun extends DisplayedRun {
  readonly turn: object;
}

/** One holder per native session. The file is the source, while hooks only wake its reader. */
export class PiEvents {
  private holder?: AguiEmitterHolder<Merged<PiSessionEntry>>;
  private mapper?: TrackedPiMapper;
  private readonly continued = new Set<string>();
  private readonly runTurns = new Map<string, object>();
  private lock?: PrincipalLock;
  private deltas?: DeltaJournal;
  private sessionId?: string;
  private path?: string;
  private pending: Promise<void> = Promise.resolve();
  private closing = false;
  private personalLock?: string;

  /** @param stopped Told of each failure that stopped this seat's event plane, with the delay before
   *  the holder re-establishes it (`0` for at once), or `null` for a failure of this adapter's own
   *  that no holder retries. */
  constructor(
    private readonly mesh: MeshAgent,
    private readonly space: string,
    private readonly stopped: (error: Error, retryInMs: number | null) => void,
    private readonly withholdPayloads = false,
    private readonly reasoning = false,
    private readonly env?: NodeJS.ProcessEnv,
  ) {}

  async start(sessionId: string, path: string | undefined, freshSession = false): Promise<void> {
    if (this.closing) return;
    if (!path) {
      this.fail(new Error("Pi AG-UI: persistent native session file is required"));
      return;
    }
    const step = this.pending.then(async () => {
      if (this.sessionId === sessionId && this.path === path) return; // reload of the same native session
      await this.release();
      this.sessionId = sessionId;
      this.path = path;
      const existed = existsSync(path);
      const adopted = await this.adopt(sessionId, path);
      if (!existed && freshSession) await this.prepareFirstFile(sessionId, adopted.source);
      if (existed) await this.prepareExistingFile(sessionId, path, adopted.source);
      const holder = this.newHolder(sessionId, path, !existed && freshSession, adopted);
      this.holder = holder;
      holder.adopt(path);
      if (existsSync(path)) holder.flush(path);
    });
    this.pending = step.catch((error: Error) => this.fail(error));
    await this.pending;
  }

  async startPersonal(sessionId: string, path: string, cut: string, assertActive: () => void, assertFile: () => void): Promise<void> {
    assertActive();
    this.sessionId = sessionId;
    this.path = path;
    const workspaceRoot = resolveEventsStateRoot(this.env ?? process.env);
    const { lockPath } = eventWalLocation({ workspaceRoot, space: this.space, principal: this.principal(), threadId: sessionId });
    if (personalWriters.has(lockPath)) throw new Error("This Cotal identity already has a personal Pi event writer.");
    personalWriters.add(lockPath);
    this.personalLock = lockPath;
    const adopted = await this.adopt(sessionId, path, assertFile);
    assertActive();
    const holder = this.newHolder(sessionId, path, false, adopted, { cut, assertActive });
    this.holder = holder;
    holder.adopt(path);
    await holder.settled();
    if (!holder.running) throw new Error("Pi could not start publishing activity for this connection.");
  }

  flush(sessionId: string, path: string | undefined): void {
    if (this.closing) return;
    if (!path) {
      this.fail(new Error("Pi AG-UI: persistent native session file is required"));
      return;
    }
    const step = this.pending.then(async () => {
      if (this.sessionId !== sessionId || this.path !== path) throw new Error("Pi AG-UI: turn belongs to an unadopted session");
      if (!this.holder) throw new Error("Pi AG-UI: no emitter was adopted before the turn");
      // A failure inside the holder reaches `stopped` through the holder's own sink, and the holder
      // re-establishes the plane itself; it is not rethrown here, which would report it twice.
      this.holder.flush(path);
      await this.holder.settled();
    });
    this.pending = step.catch((error: Error) => this.fail(error));
  }

  /** The run the event plane displays as open, bound to the in-process turn that produced it. */
  openRun(): PiOpenRun | undefined {
    const runId = this.holder?.running ? this.mapper?.openRun() : undefined;
    const turn = runId ? this.runTurns.get(runId) : undefined;
    return this.sessionId && runId && turn ? { threadId: this.sessionId, runId, turn } : undefined;
  }

  /** Record which in-process turn owns a stream key or saved assistant entry id that can open a run. */
  noteRunTurn(runKey: string | undefined, turn: object | undefined): void {
    if (!runKey || !turn) return;
    this.runTurns.set(runKey, turn);
    if (this.runTurns.size > 64) this.runTurns.delete(this.runTurns.keys().next().value!);
  }

  /** Mark a saved assistant entry whose turn continues via a queued steer, keeping its run open. */
  noteContinuedEntry(entryId: string): void {
    if (!entryId) return;
    this.continued.add(entryId);
    if (this.continued.size > 64) this.continued.delete(this.continued.values().next().value!);
  }

  /** Flush at `agent_end` and close any run an aborted continuation left open without a final entry. */
  finishTurn(sessionId: string, path: string | undefined): Promise<void> | void {
    if (this.closing || !path) return;
    const step = this.pending.then(async () => {
      if (this.sessionId !== sessionId || this.path !== path || !this.holder) return;
      this.holder.flush(path);
      await this.holder.settled();
      if (this.mapper?.openRun() !== undefined) {
        await this.holder.closeRun(Date.now());
        await this.holder.settled();
      }
    });
    this.pending = step.catch((error: Error) => this.fail(error));
    // A personal agent_end hook must finish this read before Pi can append the next turn's tools.
    return this.pending;
  }

  /** A piece of the reply Pi is streaming. Thinking is journaled only when reasoning is published,
   *  and never once its block is redacted: Pi then streams a placeholder, not the model's reasoning. */
  delta(update: PiStreamUpdate, turn?: object): void {
    if (this.closing || !this.deltas || update.partial === undefined || update.contentIndex === undefined || update.delta === undefined) return;
    const at = (kind: "text" | "thinking") => {
      const key = piStreamKey(update.partial!.timestamp, kind, update.contentIndex!);
      this.noteRunTurn(key, turn);
      return key;
    };
    if (update.type === "text_delta") this.deltas.append({ key: at("text"), kind: "text", text: update.delta });
    else if (update.type === "thinking_delta" && this.reasoning && !update.partial.content?.[update.contentIndex]?.redacted)
      this.deltas.append({ key: at("thinking"), kind: "reasoning", text: update.delta });
  }

  /** Pi is about to save a message: its record carries the text not journaled yet. */
  settle(): void {
    this.deltas?.settle();
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    await this.pending;
    try { await this.release(); }
    finally {
      if (this.personalLock) personalWriters.delete(this.personalLock);
      this.personalLock = undefined;
      this.closing = false;
    }
  }

  private async release(): Promise<void> {
    const holder = this.holder;
    this.holder = undefined;
    this.mapper = undefined;
    this.continued.clear();
    this.runTurns.clear();
    if (holder) await holder.close();
    this.deltas?.close();
    this.deltas = undefined;
    const lock = this.lock;
    this.lock = undefined;
    if (lock) await lock.release();
    this.sessionId = undefined;
    this.path = undefined;
  }

  private principal(): string {
    const own = this.mesh.eventPlane.principal();
    return principalKey(own.owner, own.actor).key;
  }

  /** The thread's WAL directory, holding this principal's lock. */
  private async walDir(threadId: string): Promise<HeldEventWalLocation> {
    const workspaceRoot = resolveEventsStateRoot(this.env ?? process.env);
    const principal = this.principal();
    const loc = await ensureEventWalDir({ workspaceRoot, space: this.space, principal, threadId });
    this.lock = loc.lock;
    return loc;
  }

  /** Open the session's delta journal before anything positions on it. A written line wakes the
   *  emitter, and a line that cannot be written stops the plane by name. */
  private async adopt(sessionId: string, path: string, assertFile?: () => void): Promise<Adopted> {
    const harness = new PiSessionSource(path, assertFile);
    const { deltaJournalPath } = await this.walDir(sessionId);
    this.deltas = DeltaJournal.open({
      path: deltaJournalPath,
      anchor: () => harness.anchor(),
      onWrite: () => this.flush(sessionId, path),
      onError: (error) => this.fail(new Error(`Pi AG-UI: streamed text could not be journaled: ${error.message}`)),
    });
    return { source: new DeltaMergedSource(harness, deltaJournalPath), journalPath: deltaJournalPath };
  }

  private async openWal(threadId: string): Promise<{ wal: EventWal; subjectPath: string }> {
    const { walPath, subjectPath } = await this.walDir(threadId);
    const principal = this.principal();
    return { wal: await EventWal.open(walPath, { space: this.space, principal, threadId, subjectMayExist: false }), subjectPath };
  }

  /** A file-free native session needs its durable start cursor before Pi may save its first answer.
   * This is local filesystem work only: no broker dial or AG-UI preflight blocks the host hook. */
  private async prepareFirstFile(threadId: string, source: DeltaMergedSource<PiSessionEntry>): Promise<void> {
    const { wal } = await this.openWal(threadId);
    if (wal.frontier.sourceCursor === undefined) await wal.advanceCursorOnly(source.start(FIRST_FILE));
    if (source.harnessOf(wal.frontier.sourceCursor!) !== FIRST_FILE && wal.frontier.seq === 0)
      throw new Error("Pi AG-UI: fresh native session has a different source boundary");
  }

  /** A resumed/forked native file can already contain history. Capture its end before allowing
   * the next turn to append. An acknowledged WAL cursor takes precedence on a process restart. */
  private async prepareExistingFile(threadId: string, path: string, source: DeltaMergedSource<PiSessionEntry>): Promise<void> {
    const { wal } = await this.openWal(threadId);
    if (wal.frontier.sourceCursor === undefined)
      await wal.advanceCursorOnly(source.start((await new PiSessionSource(path).read(undefined)).cursor));
  }

  private newHolder(sessionId: string, path: string, freshFile: boolean, adopted: Adopted,
    personal?: { cut: string; assertActive: () => void }): AguiEmitterHolder<Merged<PiSessionEntry>> {
    const { source, journalPath } = adopted;
    const personalWriter = personal !== undefined;
    const holder = new AguiEmitterHolder<Merged<PiSessionEntry>>(async () => {
      await this.mesh.waitUntilConnected();
      if (!freshFile && !existsSync(path))
        throw new Error("Pi AG-UI: resumed native session file does not exist; refusing to classify copied history as a fresh turn");
      const principal = this.principal();
      const { wal, subjectPath } = await this.openWal(sessionId);
      const subjectFrontier = await FileSubjectFrontier.open(subjectPath, { space: this.space, principal });
      if (personalWriter && (await wal.pendingSiblings()).length !== 0)
        throw new Error("Pi cannot publish while another thread has unsettled activity for this identity.");
      if (personal) {
        const { cut, assertActive } = personal;
        const mergedCut = this.personalCut(path, adopted, wal, cut);
        assertActive();
        const mapper = createTrackedPiMapper(sessionId, undefined, undefined, this.reasoning, undefined, (id) => this.continued.delete(id));
        const emitter = await this.startEmitter(wal, subjectFrontier, source, mapper.map);
        assertActive();
        await emitter.closeRun({ timestamp: Date.now() });
        assertActive();
        await wal.advanceCursorOnly(mergedCut);
        this.mapper = mapper;
        personal = undefined;
        return emitter;
      }
      // A re-establish starts this factory again with the cursor the first turns acknowledged, so
      // an acknowledged cursor alone no longer says the file vanished; the file does (Sol, review
      // of 2026-10-12: the first cut threw here on every re-establish of a new session).
      const acknowledged = wal.frontier.sourceCursor;
      if (freshFile && acknowledged !== undefined && source.harnessOf(acknowledged) !== FIRST_FILE && !existsSync(path))
        throw new Error("Pi AG-UI: native session file vanished after an event cursor was acknowledged");
      // For an existing transcript, capture its boundary before subsequent turns. A restart keeps
      // its acknowledged cursor. A new file is read from its beginning to retain the first turn.
      if (acknowledged === undefined)
        await wal.advanceCursorOnly(source.start(freshFile ? FIRST_FILE : (await new PiSessionSource(path).read(undefined)).cursor));
      // Seeded from the pending frame when there is one: `start` settles that frame, and its
      // brackets are the run, tool calls and streamed parts the wire will have open once it has.
      const brackets = wal.pending === null ? wal.brackets : wal.pending.brackets;
      const at = wal.pending === null ? wal.frontier.sourceCursor : wal.pending.sourceCursor;
      const mapper = createTrackedPiMapper(sessionId, brackets?.run, brackets?.tools, this.reasoning, await streamSeed(journalPath, at, brackets), (id) => this.continued.delete(id));
      this.mapper = mapper;
      return this.startEmitter(wal, subjectFrontier, source, mapper.map);
    }, { onError: (error, retryInMs) => this.stopped(error, retryInMs), sourceEnd: () => source.end(), onRunClosed: (runId) => this.mapper?.forgetOpenRun(runId) });
    this.mesh.eventHolder = holder;
    return holder;
  }

  private startEmitter(wal: EventWal, subjectFrontier: FileSubjectFrontier, source: Adopted["source"], map: TrackedPiMapper["map"]) {
    return AguiEmitter.start({
      withholdPayloads: this.withholdPayloads,
      endpoint: this.mesh.eventPlane.events(), wal, subjectFrontier, source, map,
      onUnreadable: (gap) =>
        console.error(`Pi AG-UI source: skipped an unreadable ${gap.file ? "delta journal line" : "session record"} at offset ${gap.offset} (${gap.bytes} bytes): ${gap.reason}`),
    });
  }

  private personalCut(path: string, adopted: Adopted, wal: EventWal, cut: string): string {
    const native = new JsonlFileSource(path);
    const journal = new JsonlFileSource(adopted.journalPath);
    const merged = adopted.source.start(cut);
    const [, journalEnd] = JSON.parse(merged) as [string, string];
    if (!native.holdsSync(cut)) throw new Error("Pi's session file changed before Cotal could publish activity.");
    for (const cursor of [wal.frontier.sourceCursor, wal.pending?.sourceCursor]) {
      if (cursor === undefined) continue;
      const position = adopted.source.harnessOf(cursor);
      const priorJournal = cursor.startsWith("[") ? (JSON.parse(cursor) as [string, string])[1] : undefined;
      if (!native.holdsSync(position) || native.compare(position, cut) > 0 ||
          (priorJournal !== undefined && (!journal.holdsSync(priorJournal) || journal.compare(priorJournal, journalEnd) > 0)))
        throw new Error("Pi cannot verify the saved event position for this session.");
    }
    return merged;
  }

  private fail(error: Error): void {
    this.stopped(error, null);
  }
}
