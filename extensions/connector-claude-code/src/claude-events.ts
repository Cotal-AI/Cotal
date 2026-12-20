import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { principalKey } from "@cotal-ai/core";
import {
  AguiEmitter, AguiEmitterHolder, DeltaMergedSource, EventWal, FileSubjectFrontier, StreamedParts, ensureEventWalDir,
  eventPlaneStopped, resolveEventsStateRoot, streamSeed, type AgentConfig, type DurableSource, type Merged, type MeshAgent,
} from "@cotal-ai/connector-core";
import { createClaudeMapper, type ClaudeEntry, type ClaudeMapper } from "./agui-map.js";
import { createBoundClaudeTranscriptSource } from "./agui-source.js";
import { ClaudeStreamPrimer, OrderedTranscript, StreamJournal } from "./claude-stream.js";
import type { ModCompaction, ModDelta } from "./command-frames.js";

/** The session's AG-UI emitter holder, over the transcript merged with the delta journal. Before it
 *  closes a turn's run, it ends the streams of the turn no saved entry closed, so their end is read
 *  ahead of the terminal: a run does not close while a streamed part is open. */
export class ClaudeEventHolder extends AguiEmitterHolder<Merged<ClaudeEntry>, unknown> {
  /** Set by the plane that owns the journal. */
  endStreams: () => void = () => {};

  /** Ends the turn's open streams first, so the position read lies behind their ends. */
  override sourceEnd(): Promise<string> | undefined {
    this.endStreams();
    return super.sourceEnd();
  }

  override closeRun(timestamp: number, error?: { message: string; code?: string }, position?: string): Promise<void> {
    // A position the caller read with `sourceEnd` already lies behind the stream ends.
    if (position === undefined) this.endStreams();
    return super.closeRun(timestamp, error, position);
  }
}

export interface ClaudeEventPlane {
  events: ClaudeEventHolder;
  /** The run this plane has open, on the session it reads, with the id of the prompt that opened it
   *  (`ClaudeMapper.openTurn`): the run a `steer` may name. */
  openTurn(): { threadId: string; runId: string; promptId: string } | undefined;
  /** Journal reply text the mod relayed. Dropped until the plane has adopted its transcript. */
  deltas(list: readonly ModDelta[]): void;
  /** Journal one edge of a compaction the mod relayed. Dropped until the plane has adopted its transcript. */
  compaction(edge: ModCompaction): void;
  /** Persist the connected transcript and journal boundary before adopting the transcript. */
  prepareConnectedTranscript(path: string, cut: string): Promise<void>;
  /** The mod's reader was replaced or went away: the compactions open lose their feed. */
  feedLost(): void;
  stop(): void;
}

/** The managed and personal native paths use the same transcript, WAL and recovery semantics. */
export function createClaudeEventPlane(agent: MeshAgent, config: AgentConfig, env: NodeJS.ProcessEnv): ClaudeEventPlane {
  const stop = new AbortController();
  const waitLive = (): Promise<void> => new Promise((resolve, reject) => {
    const release = () => {
      agent.off("connection", connected);
      agent.off("transport", connected);
      stop.signal.removeEventListener("abort", stopped);
    };
    const connected = () => { if (agent.connected && agent.transportConnected) { release(); resolve(); } };
    const stopped = () => { release(); reject(new Error("seat stopping while the mesh connection is down; unpublished events stay in the transcript")); };
    agent.on("connection", connected);
    agent.on("transport", connected);
    stop.signal.addEventListener("abort", stopped);
    if (stop.signal.aborted) stopped();
    else connected();
  });
  const own = agent.eventPlane.principal();
  const principal = principalKey(own.owner, own.actor).key;
  const workspaceRoot = resolveEventsStateRoot(env);
  const walDir = (threadId: string) => ensureEventWalDir({ workspaceRoot, space: config.space, principal, threadId });
  const openWal = (walPath: string, threadId: string) => EventWal.open(walPath, { space: config.space, threadId, principal, subjectMayExist: false });
  let source: DurableSource<ClaudeEntry> | undefined;
  let connectedSource: DeltaMergedSource<ClaudeEntry> | undefined;
  let mapper: ClaudeMapper | undefined;
  let thread: string | undefined;
  let streamPrimer: ClaudeStreamPrimer | undefined;
  const journal = new StreamJournal({
    path: async (threadId) => (await walDir(threadId)).deltaJournalPath,
    wake: (path) => events.flush(path),
  });
  stop.signal.addEventListener("abort", () => journal.close());
  const events = new ClaudeEventHolder(async (transcriptPath, sessionSource) => {
    const s = await journal.open(transcriptPath);
    const merged = connectedSource ?? new DeltaMergedSource(
      new OrderedTranscript(source ??= await createBoundClaudeTranscriptSource(transcriptPath, sessionSource), transcriptPath),
      s.journalPath,
    );
    await waitLive();
    const threadId = basename(transcriptPath, ".jsonl");
    const { walPath, subjectPath } = await walDir(threadId);
    const subjectFrontier = await FileSubjectFrontier.open(subjectPath, { space: config.space, principal });
    const wal = await openWal(walPath, threadId);
    const brackets = wal.pending === null ? wal.brackets : wal.pending.brackets;
    const cursor = wal.frontier.sourceCursor;
    const stream = {
      order: await (streamPrimer ??= new ClaudeStreamPrimer(transcriptPath)).at(cursor === undefined ? undefined : merged.harnessOf(cursor)),
      parts: new StreamedParts(await streamSeed(s.journalPath, cursor, brackets ?? null)),
    };
    // Said once per value: every prompt of that provenance would repeat it.
    const unmeasured = new Set<string>();
    thread = threadId;
    mapper = createClaudeMapper({ threadId, mintRunId: () => randomUUID(), resumeRunId: brackets?.run, reasoning: config.reasoningEvents, stream,
      lostCompactionEnd: (attemptId) => journal.lost(attemptId),
      onUnmeasured: (what) => {
        if (unmeasured.has(what)) return;
        unmeasured.add(what);
        process.stderr.write(`[cotal-connector] AG-UI source: a prompt carries an unmeasured ${what}; its turn is published as "unknown" with its text withheld\n`);
      },
    });
    // The transcript records a call's `tool_use` id and its `tool_result`'s `tool_use_id`, so a
    // START and its RESULT pair by the harness's own id (SPEC 13.19). The structured stream path
    // does not record with the same pairing qualified and records nothing.
    return AguiEmitter.start<Merged<ClaudeEntry>>({ endpoint: agent.eventPlane.events(), withholdPayloads: config.eventPayloadsWithheld, recordToolResults: true, wal, subjectFrontier, source: merged, map: mapper.mapMerged,
      onUnreadable: (gap) => process.stderr.write(
        `[cotal-connector] AG-UI source: skipped an unreadable transcript record at offset ${gap.offset} ` +
        `(${gap.bytes} bytes): ${gap.reason}\n`,
      ),
    });
  }, {
    onError: eventPlaneStopped({ log: (line) => process.stderr.write(`[cotal-connector] ${line}\n`) }),
    sourceEnd: async (path: string) => {
      const s = await journal.open(path);
      return new DeltaMergedSource(s.transcript, s.journalPath).end();
    },
    onRunClosed: (runId) => mapper?.forgetOpenRun(runId),
    endOpen: (runId, timestamp) => mapper?.pendingEnds(runId, timestamp) ?? [],
    waitLive,
  });
  events.endStreams = () => journal.endStreams();
  return {
    events,
    openTurn: () => {
      const turn = mapper?.openTurn();
      return turn && thread !== undefined ? { threadId: thread, ...turn } : undefined;
    },
    deltas: (list) => journal.deltas(list),
    compaction: (edge) => journal.compaction(edge),
    async prepareConnectedTranscript(path, cut) {
      const { transcript, journalPath } = await journal.open(path);
      const merged = new DeltaMergedSource(transcript, journalPath);
      const threadId = basename(path, ".jsonl");
      const { walPath } = await walDir(threadId);
      const wal = await openWal(walPath, threadId);
      // Checkpoint both positions before the command mod can journal the first edge.
      if (wal.pending === null && wal.frontier.sourceCursor === undefined)
        await wal.advanceCursorOnly(merged.start(cut));
      connectedSource = merged;
    },
    feedLost: () => journal.feedLost(),
    stop: () => stop.abort(),
  };
}
