/**
 * A personal Codex conversation's activity on its own event channel. The source is the thread's
 * rollout, read through the same mapper, write-ahead log and emitter the managed host uses. It
 * starts where the rollout ended when the person's approval issued the identity, so nothing the
 * conversation recorded before then, including while the person decided, is published. The same turns
 * set the conversation's presence.
 */
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { principalKey } from "@cotal-ai/core";
import {
  AguiEmitter, AguiEmitterHolder, BoundStartSource, EventWal, FileSubjectFrontier, JsonlFileSource, ensureEventWalDir,
  eventPlaneStopped, resolveEventsStateRoot, showConnectedTurns, type AgentConfig, type CodexPersonalEvents, type ConnectedTurnEdge,
  type MeshAgent,
} from "@cotal-ai/connector-core";
import { codexCondition, createCodexMapper, type CodexMapper, type CodexRecord } from "./agui-map.js";

const log = (line: string) => process.stderr.write(`[cotal-codex] ${line}\n`);

export type { CodexPersonalEvents } from "@cotal-ai/connector-core";

/** The turn a rollout record starts or ends, read from the run events the mapper made of it, so presence and
 *  the published activity agree on which turn runs. The time is the record's own: an event without one carries
 *  the time of the record before it. The rollout names an error's kind in snake case, where the app-server
 *  uses camel case. */
function turnEdge(record: CodexRecord, mapped: ReturnType<CodexMapper["map"]> | undefined): ConnectedTurnEdge | undefined {
  for (const event of mapped?.events ?? []) {
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    if (event.type === "RUN_STARTED") return { at, ended: false };
    if (event.type === "RUN_FINISHED") return { at, ended: true };
    if (event.type === "RUN_ERROR") {
      const { error } = record.payload as { error?: { codex_error_info?: unknown } };
      const kind = JSON.stringify(error?.codex_error_info ?? null).replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
      return { at, ended: true, failure: codexCondition({ codexErrorInfo: JSON.parse(kind) as unknown }) };
    }
  }
  return undefined;
}

/** Publish the thread's rollout from `start`, a position taken from the file itself. Codex appends
 *  to the rollout, so a change to the file is what asks the emitter to read. */
export function startCodexPersonalEvents(agent: MeshAgent, config: AgentConfig, env: NodeJS.ProcessEnv,
  threadId: string, rollout: string, start: string): CodexPersonalEvents {
  let mapper: CodexMapper | undefined;
  const show = showConnectedTurns(agent);
  // The turn that connects the chat began before `start`, so the publisher's mapper holds no run for it. This one
  // does, and is read until the first edge. It takes any end for that turn's, as the publisher's does for a run it
  // resumes: a thread runs one turn at a time, so an end with no start before it belongs to the turn that was running.
  let connecting: CodexMapper | undefined = createCodexMapper({ threadId, mintRunId: () => randomUUID(), resumeRunId: threadId });
  const events = new AguiEmitterHolder<CodexRecord>(async (path: string) => {
    await agent.whenConnected(20_000);
    const workspaceRoot = resolveEventsStateRoot(env);
    const own = agent.eventPlane.principal();
    const principal = principalKey(own.owner, own.actor).key;
    const { walPath, subjectPath } = await ensureEventWalDir({ workspaceRoot, space: config.space, principal, threadId });
    const subjectFrontier = await FileSubjectFrontier.open(subjectPath, { space: config.space, principal });
    const wal = await EventWal.open(walPath, { space: config.space, threadId, principal, subjectMayExist: false });
    const resumeRunId = wal.pending === null ? wal.brackets?.run : wal.pending.brackets.run;
    mapper = createCodexMapper({ threadId, mintRunId: () => randomUUID(), resumeRunId, reasoning: config.reasoningEvents });
    const source = new BoundStartSource<CodexRecord>(new JsonlFileSource<CodexRecord>(path), start);
    const { map } = mapper;
    const emitter = await AguiEmitter.start<CodexRecord>({
      endpoint: agent.eventPlane.events(), withholdPayloads: config.eventPayloadsWithheld, wal, subjectFrontier, source,
      map: (record) => {
        const mapped = map(record);
        const turn = turnEdge(record, mapped) ?? turnEdge(record, connecting?.map(record));
        if (turn) {
          connecting = undefined;
          show(turn);
        }
        return mapped;
      },
      onUnreadable: (gap) => log(`AG-UI source: skipped an unreadable rollout record at offset ${gap.offset} (${gap.bytes} bytes): ${gap.reason}`),
    });
    // A log with no cursor would otherwise take its boundary from the file's later end.
    if (wal.frontier.sourceCursor === undefined) await wal.advanceCursorOnly(start);
    return emitter;
  }, {
    onError: eventPlaneStopped({ log }),
    sourceEnd: (path: string) => new JsonlFileSource<CodexRecord>(path).end(),
    onRunClosed: (runId: string) => mapper?.forgetOpenRun(runId),
  });
  agent.eventHolder = events;
  events.adopt(rollout);
  events.flush(rollout);
  let watcher: FSWatcher | undefined = watch(rollout, () => events.flush(rollout));
  watcher.on("error", (e) => log(`the rollout watch stopped: ${e.message}`));
  return {
    async stop() {
      watcher?.close();
      watcher = undefined;
      events.flush(rollout);
      await events.settled();
      await events.close();
    },
  };
}
