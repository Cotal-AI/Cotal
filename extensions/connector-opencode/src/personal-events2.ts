/**
 * A personal OpenCode chat's activity on its own event channel. The source is the session's message
 * list, read through the same source and mapper a managed 2.x seat uses. It starts where the list
 * ended when the person's approval issued the identity, so nothing the chat recorded before then is
 * published. The same messages set the chat's presence.
 */
import { randomUUID } from "node:crypto";
import { principalKey } from "@cotal-ai/core";
import {
  AguiEmitter, AguiEmitterHolder, BoundStartSource, EventWal, FileSubjectFrontier, ensureEventWalDir,
  eventPlaneStopped, resolveEventsStateRoot, showConnectedTurns, type AgentConfig, type CodexPersonalEvents, type ConnectedTurnEdge,
  type MeshAgent,
} from "@cotal-ai/connector-core";
import { createOpenCode2Mapper, type OpenCode2Mapper } from "./agui-map2.js";
import { OpenCode2SessionSource, type OpenCode2MessagePage, type OpenCode2Record } from "./agui-source2.js";
import { opencode2FailureCondition } from "./failure-condition.js";

type Page = (next: string | undefined) => Promise<OpenCode2MessagePage>;

const log = (line: string) => process.stderr.write(`[cotal-opencode] ${line}\n`);
/** How often the list is read while a chat is connected. The server's event stream is not shared
 *  with this mode, so a read on an interval is what moves the emitter. */
const READ_MS = 1_000;

const sourceOf = (page: Page) => new OpenCode2SessionSource({ page, onVanished: (cursor) => log(`AG-UI: the session's position was removed (revert): ${cursor}`) });

/** Where the session's message list ends now. */
export function sessionEnd(page: Page): Promise<string> {
  return sourceOf(page).end();
}

/** The turn a message starts or ends, or undefined for any other. A message that joins a running turn
 *  reads as a start, which it is not, and changes nothing: the chat goes on working, although its
 *  published activity ends one run there and opens the next. */
function messageTurn({ message }: OpenCode2Record): ConnectedTurnEdge | undefined {
  const { type, time, outcome, error } = message;
  if (type !== "user" && type !== "idle") return undefined;
  if (type === "user" || outcome !== "failed") return { at: time.created, ended: type === "idle" };
  // The kind alone: the error's text is OpenCode's or the provider's, and the whole space reads presence.
  return { at: time.created, ended: true, failure: opencode2FailureCondition({ error: { type: error?.type } }) };
}

/** Publish the session's messages from `start`. */
export function startOpenCodePersonalEvents(agent: MeshAgent, config: AgentConfig, env: NodeJS.ProcessEnv,
  session: string, page: Page, start: string): CodexPersonalEvents {
  let mapper: OpenCode2Mapper | undefined;
  const show = showConnectedTurns(agent);
  const events = new AguiEmitterHolder<OpenCode2Record>(async (id: string) => {
    await agent.whenConnected(20_000);
    const own = agent.eventPlane.principal();
    const principal = principalKey(own.owner, own.actor).key;
    const { walPath, subjectPath } = await ensureEventWalDir({ workspaceRoot: resolveEventsStateRoot(env), space: config.space, principal, threadId: id });
    const subjectFrontier = await FileSubjectFrontier.open(subjectPath, { space: config.space, principal });
    const wal = await EventWal.open(walPath, { space: config.space, threadId: id, principal, subjectMayExist: false });
    const brackets = wal.pending === null ? wal.brackets : wal.pending.brackets;
    mapper = createOpenCode2Mapper({ threadId: id, mintRunId: () => randomUUID(), resumeRunId: brackets?.run, reasoning: config.reasoningEvents });
    const { map } = mapper;
    const emitter = await AguiEmitter.start<OpenCode2Record>({
      endpoint: agent.eventPlane.events(), withholdPayloads: config.eventPayloadsWithheld, wal, subjectFrontier,
      source: new BoundStartSource<OpenCode2Record>(sourceOf(page), start),
      map: (record) => {
        const turn = messageTurn(record);
        if (turn) show(turn);
        return map(record);
      },
      onUnreadable: (gap) => log(`AG-UI source: skipped an unreadable session record at offset ${gap.offset} (${gap.bytes} bytes): ${gap.reason}`),
    });
    if (wal.frontier.sourceCursor === undefined) await wal.advanceCursorOnly(start);
    return emitter;
  }, {
    onError: eventPlaneStopped({ log }),
    sourceEnd: () => sessionEnd(page),
    onRunClosed: (runId: string) => mapper?.forgetOpenRun(runId),
  });
  agent.eventHolder = events;
  events.adopt(session);
  events.flush(session);
  const timer = setInterval(() => events.flush(session), READ_MS);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      events.flush(session);
      await events.settled();
      await events.close();
    },
  };
}
