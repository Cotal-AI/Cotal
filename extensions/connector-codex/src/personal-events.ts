/**
 * A personal Codex conversation's activity on its own event channel. The source is the thread's
 * rollout, read through the same mapper, write-ahead log and emitter the managed host uses. It
 * starts where the rollout ended when the person's approval issued the identity, so nothing the
 * conversation recorded before then, including while the person decided, is published. The same turns
 * set the conversation's presence.
 */
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { principalKey, type PresenceCondition } from "@cotal-ai/core";
import {
  AguiEmitter, AguiEmitterHolder, BoundStartSource, EventWal, FileSubjectFrontier, JsonlFileSource, ensureEventWalDir,
  eventPlaneStopped, presenceFromRuns, resolveEventsStateRoot, type AgentConfig, type CodexPersonalEvents, type MeshAgent,
} from "@cotal-ai/connector-core";
import { codexCondition, createCodexMapper, type CodexMapper, type CodexRecord } from "./agui-map.js";

const log = (line: string) => process.stderr.write(`[cotal-codex] ${line}\n`);

export type { CodexPersonalEvents } from "@cotal-ai/connector-core";

/** The condition of the failed turn a rollout record ends, or undefined for any other record. The
 *  rollout names the error's kind in snake case, where the app-server uses camel case. */
export function rolloutFailure(record: CodexRecord): PresenceCondition | undefined {
  const error = (record?.payload as { error?: { codex_error_info?: unknown } } | undefined)?.error;
  if (error === undefined || error === null) return undefined;
  const kind = JSON.stringify(error.codex_error_info ?? null).replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return codexCondition({ codexErrorInfo: JSON.parse(kind) as unknown });
}

/** Publish the thread's rollout from `start`, a position taken from the file itself. Codex appends
 *  to the rollout, so a change to the file is what asks the emitter to read. */
export function startCodexPersonalEvents(agent: MeshAgent, config: AgentConfig, env: NodeJS.ProcessEnv,
  threadId: string, rollout: string, start: string): CodexPersonalEvents {
  let mapper: CodexMapper | undefined;
  const presence = presenceFromRuns(agent);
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
        if (mapped) presence(mapped.events, rolloutFailure(record));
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
