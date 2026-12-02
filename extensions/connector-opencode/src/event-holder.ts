/**
 * One AG-UI holder per OpenCode 1.x session. A holder binds to one thread for the life of its
 * emitter, so `/new` builds another rather than re-adopting. The principal lock is process-wide:
 * a swap assigns the same lock and never releases it.
 */
import { randomUUID } from "node:crypto";
import {
  AguiEmitterHolder,
  BoundStartSource,
  DeltaMergedSource,
  EventWal,
  FileSubjectFrontier,
  ensureEventWalDir,
  eventPlaneStopped,
  resolveEventsStateRoot,
  streamSeed,
  type AgentConfig,
  type Merged,
  type MeshAgent,
  type PrincipalLock,
} from "@cotal-ai/connector-core";
import { AguiEmitter } from "@cotal-ai/connector-core";
import { principalKey } from "@cotal-ai/core";
import { OpenCode1DeltaStream } from "./stream1.js";
import { withAnswerRunOpened } from "./sent-runs.js";
import { createOpenCodeMapper, type OpenCodeMapper } from "./agui-map.js";
import { OpenCodeSessionSource, type OpenCodeMessageWithParts, type OpenCodeRecord } from "./agui-source.js";

/** What the seat hands the factory. The lock lands back on the seat, because teardown releases it. */
export interface EventHolderDeps {
  agent: MeshAgent;
  config: AgentConfig;
  commands: { owned?: { opened(threadId: string, messageId: string, runId: string): void } };
  opencodeApi<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T>;
  turnEndedAt: Map<string, string>;
  deltaStreams: Map<AguiEmitterHolder<Merged<OpenCodeRecord>>, OpenCode1DeltaStream>;
  log(line: string): void;
  setLock(lock: PrincipalLock): void;
}

/** Build the holder for one session. The first event that names the session starts the plane. */
export function newEventHolder(deps: EventHolderDeps): AguiEmitterHolder<Merged<OpenCodeRecord>> {
  let mapper: OpenCodeMapper | undefined;
  let start: { session: OpenCodeSessionSource; boundary: string } | undefined;
  let source: BoundStartSource<Merged<OpenCodeRecord>> | undefined;
  let merged: DeltaMergedSource<OpenCodeRecord> | undefined;
  const stream = new OpenCode1DeltaStream(deps.config.reasoningEvents === true);
  // The plane bindings are a mutable cell shared by the start closure below, which is why the
  // holder itself is passed in as a THUNK ((): holder) rather than captured directly: a direct
  // capture would make the holder's own initializer reference itself, which tsc reports as a
  // circular inferred type (TS7022). The thunk breaks the cycle at one line of indirection.
  let holderRef: AguiEmitterHolder<Merged<OpenCodeRecord>> | undefined;
  const bindings: PlaneBindings = {
    stream,
    get start() { return start; },
    set start(value) { start = value; },
    get source() { return source; },
    set source(value) { source = value; },
    get merged() { return merged; },
    set merged(value) { merged = value; },
    set mapper(value: OpenCodeMapper) { mapper = value; },
    holder: () => holderRef!,
  };
  const holder = new AguiEmitterHolder<Merged<OpenCodeRecord>>(
    (id) => bindEventPlane(deps, id, bindings),
    {
      onError: eventPlaneStopped({ log: deps.log }),
      sourceEnd: (sessionId) => endEventSource(deps, sessionId, merged, stream),
      onRunClosed: (runId) => mapper?.forgetOpenRun(runId),
    },
  );
  holderRef = holder;
  deps.deltaStreams.set(holder, stream);
  return holder;
}

interface PlaneBindings {
  stream: OpenCode1DeltaStream;
  start: { session: OpenCodeSessionSource; boundary: string } | undefined;
  source: BoundStartSource<Merged<OpenCodeRecord>> | undefined;
  merged: DeltaMergedSource<OpenCodeRecord> | undefined;
  mapper: OpenCodeMapper | undefined;
  holder(): AguiEmitterHolder<Merged<OpenCodeRecord>>;
}

async function bindEventPlane(deps: EventHolderDeps, id: string, plane: PlaneBindings): Promise<AguiEmitter<Merged<OpenCodeRecord>>> {
  const at = plane.start ?? (plane.start = await captureStart(deps, id));
  await deps.agent.whenConnected(20_000);
  const workspaceRoot = resolveEventsStateRoot(process.env);
  const principal = principalKey(deps.agent.ep.principal.owner, deps.agent.ep.principal.actor).key;
  const paths = await ensureEventWalDir({ workspaceRoot, space: deps.config.space, principal, threadId: id });
  deps.setLock(paths.lock);
  const subjectFrontier = await FileSubjectFrontier.open(paths.subjectPath, { space: deps.config.space, principal });
  const wal = await EventWal.open(paths.walPath, { space: deps.config.space, threadId: id, principal, subjectMayExist: false });
  if (!plane.source) {
    plane.stream.open(id, {
      path: paths.deltaJournalPath,
      onWrite: () => plane.holder().flush(id),
      onError: (e) => deps.log(`AG-UI: streamed text could not be journaled, the saved part carries it: ${e.message}`),
    });
    plane.merged = new DeltaMergedSource(at.session, paths.deltaJournalPath);
    plane.source = new BoundStartSource(plane.merged, plane.merged.start(at.boundary));
  }
  const brackets = wal.pending === null ? wal.brackets : wal.pending.brackets;
  const seed = await streamSeed(paths.deltaJournalPath, wal.pending === null ? wal.frontier.sourceCursor : wal.pending.sourceCursor, brackets);
  plane.mapper = createOpenCodeMapper({ threadId: id, mintRunId: () => randomUUID(), resumeRunId: brackets?.run, reasoning: deps.config.reasoningEvents, seed });
  return AguiEmitter.start<Merged<OpenCodeRecord>>({
    endpoint: deps.agent.ep,
    withholdPayloads: deps.config.eventPayloadsWithheld,
    wal,
    subjectFrontier,
    source: plane.source,
    map: withAnswerRunOpened(plane.mapper.mapMerged, (messageId, runId) => deps.commands.owned?.opened(id, messageId, runId)),
    onUnreadable: (gap) => deps.log(`AG-UI source: skipped an unreadable ${gap.file ? "delta journal line" : "session record"} at offset ${gap.offset} (${gap.bytes} bytes): ${gap.reason}`),
  });
}

async function captureStart(deps: EventHolderDeps, id: string): Promise<{ session: OpenCodeSessionSource; boundary: string }> {
  const session = new OpenCodeSessionSource({
    endedAt: () => deps.turnEndedAt.get(id),
    read: () => deps.opencodeApi<OpenCodeMessageWithParts[]>(`/session/${encodeURIComponent(id)}/message`, undefined, 30_000),
    onVanished: (cursor) => deps.log(`AG-UI: the resume cursor was removed from the session (revert): ${cursor}`),
  });
  return { session, boundary: (await session.read(undefined)).cursor };
}

async function endEventSource(
  deps: EventHolderDeps,
  sessionId: string,
  merged: DeltaMergedSource<OpenCodeRecord> | undefined,
  stream: OpenCode1DeltaStream,
): Promise<string> {
  const end = await new OpenCodeSessionSource({
    read: () => deps.opencodeApi<OpenCodeMessageWithParts[]>(`/session/${encodeURIComponent(sessionId)}/message`, undefined, 30_000),
  }).end();
  deps.turnEndedAt.set(sessionId, end);
  if (!merged) return end;
  stream.turnEnded(end);
  return merged.start(end);
}
