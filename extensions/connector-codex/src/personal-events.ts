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

/** Reads the turn a rollout record starts or ends, or undefined for any other record, for one with no
 *  readable time, and for an end when that turn is not running. A rollout line can hold any JSON value.
 *  The rollout names an error's kind in snake case, where the app-server uses camel case. */
function rolloutTurns(): (record: CodexRecord | null) => ConnectedTurnEdge | undefined {
  // The running turn's id, or "" for a turn whose id is not known, as for the one that connects the chat.
  let running: string | undefined = "";
  return (record) => {
    const { type, turn_id, error } = (record?.payload ?? {}) as { type?: string; turn_id?: unknown; error?: { codex_error_info?: unknown } | null };
    if (record?.type !== "event_msg" || (type !== "task_started" && type !== "task_complete" && type !== "turn_aborted")) return undefined;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    if (!Number.isFinite(at)) return undefined;
    const turn = typeof turn_id === "string" ? turn_id : "";
    if (type === "task_started") {
      running = turn;
      return { at, ended: false };
    }
    if (running === undefined || (running && turn && turn !== running)) return undefined;
    running = undefined;
    if (!error) return { at, ended: true };
    const kind = JSON.stringify(error.codex_error_info ?? null).replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
    return { at, ended: true, failure: codexCondition({ codexErrorInfo: JSON.parse(kind) as unknown }) };
  };
}

/** Publish the thread's rollout from `start`, a position taken from the file itself. Codex appends
 *  to the rollout, so a change to the file is what asks the emitter to read. */
export function startCodexPersonalEvents(agent: MeshAgent, config: AgentConfig, env: NodeJS.ProcessEnv,
  threadId: string, rollout: string, start: string): CodexPersonalEvents {
  let mapper: CodexMapper | undefined;
  const show = showConnectedTurns(agent);
  const turnOf = rolloutTurns();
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
        const turn = turnOf(record);
        if (turn) show(turn);
        return map(record);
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
