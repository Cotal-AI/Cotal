import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { principalKey } from "@cotal-ai/core";
import {
  AguiEmitter, AguiEmitterHolder, DeltaMergedSource, EventWal, FileSubjectFrontier, StreamedParts, ensureEventWalDir,
  eventPlaneStopped, resolveEventsStateRoot, streamSeed, type AgentConfig, type DurableSource, type Merged, type MeshAgent,
} from "@cotal-ai/connector-core";
import { createClaudeMapper, type ClaudeEntry, type ClaudeMapper } from "./agui-map.js";
import { createBoundClaudeTranscriptSource } from "./agui-source.js";
import { ClaudeStreamPrimer, OrderedTranscript, StreamJournal, type ClaudeTextDelta } from "./claude-stream.js";
import type { ModCompaction } from "./command-frames.js";

/** The session's AG-UI emitter holder, over the transcript merged with the delta journal. Before it
 *  closes a turn's run, it ends the streams of the turn no saved entry closed, so their end is read
 *  ahead of the terminal: a run does not close while a streamed part is open. */
export class ClaudeEventHolder extends AguiEmitterHolder<Merged<ClaudeEntry>, unknown> {
  /** Set by the plane that owns the journal. */
  endStreams: () => void = () => {};

  override closeRun(timestamp: number, error?: { message: string; code?: string }): Promise<void> {
    this.endStreams();
    return super.closeRun(timestamp, error);
  }
}

export interface ClaudeEventPlane {
  events: ClaudeEventHolder;
  /** The run this plane has open, on the session it reads, with the id of the prompt that opened it
   *  (`ClaudeMapper.openTurn`): the run a `steer` may name. */
  openTurn(): { threadId: string; runId: string; promptId: string } | undefined;
  /** Journal reply text the mod relayed. Dropped until the plane has adopted its transcript. */
  deltas(list: readonly ClaudeTextDelta[]): void;
  /** Journal one edge of a compaction the mod relayed. Dropped until the plane has adopted its transcript. */
  compaction(edge: ModCompaction): void;
  /** Position the connected journal before asking the mod to relay edges. */
  prepareCompactions(path: string): Promise<void>;
  /** The mod's reader was replaced or went away: the compactions open lose their feed. */
  feedLost(): void;
  stop(): void;
}

/** The managed and personal native paths use the same transcript, WAL and recovery semantics. */
export function createClaudeEventPlane(agent: MeshAgent, config: AgentConfig, env: NodeJS.ProcessEnv,
  transcriptBoundary?: string): ClaudeEventPlane {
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
  let source: DurableSource<ClaudeEntry> | undefined;
  let boundMerged: DeltaMergedSource<ClaudeEntry> | undefined;
  let mapper: ClaudeMapper | undefined;
  let thread: string | undefined;
  let streamPrimer: ClaudeStreamPrimer | undefined;
  const journal = new StreamJournal({
    path: async (threadId) => (await ensureEventWalDir({ workspaceRoot, space: config.space, principal, threadId })).deltaJournalPath,
    wake: (path) => events.flush(path),
  });
  const bindMerged = (s: Awaited<ReturnType<StreamJournal["open"]>>) => {
    // Keep this position across retries before the first pump checkpoints a merged cursor.
    return boundMerged ??= new DeltaMergedSource(s.transcript, s.journalPath, transcriptBoundary);
  };
  stop.signal.addEventListener("abort", () => journal.close());
  const events = new ClaudeEventHolder(async (transcriptPath, sessionSource) => {
    const s = await journal.open(transcriptPath);
    const merged = transcriptBoundary === undefined
      ? new DeltaMergedSource(new OrderedTranscript(source ??= await createBoundClaudeTranscriptSource(transcriptPath, sessionSource), transcriptPath), s.journalPath)
      : bindMerged(s);
    await waitLive();
    const threadId = basename(transcriptPath, ".jsonl");
    const { walPath, subjectPath } = await ensureEventWalDir({ workspaceRoot, space: config.space, principal, threadId });
    const subjectFrontier = await FileSubjectFrontier.open(subjectPath, { space: config.space, principal });
    const wal = await EventWal.open(walPath, { space: config.space, threadId, principal, subjectMayExist: false });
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
    return AguiEmitter.start<Merged<ClaudeEntry>>({ endpoint: agent.eventPlane.events(), withholdPayloads: config.eventPayloadsWithheld, wal, subjectFrontier, source: merged, map: mapper.mapMerged,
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
    prepareCompactions: async (path) => { bindMerged(await journal.open(path)); },
    feedLost: () => journal.feedLost(),
    stop: () => stop.abort(),
  };
}
