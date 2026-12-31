/**
 * The Cotal OpenCode plugin, OpenCode 2.x adapter. Loaded from the same bundle directory as the
 * 1.x factory (`plugin.ts`) — `plugin.entry.ts`'s default export carries both `server` (1.x) and
 * `setup` (this module's `setupCotal`, 2.x); the 2.x loader calls `setup(context)` only, never
 * `server`. The context subset this adapter reads is declared in `opencode2-types.ts`.
 *
 * The smallest port that joins, checks the model, creates ONE session, drives turns into it over
 * the authenticated HTTP API (`/api/session/:id/prompt` — 2.x has no `prompt_async`), registers the
 * cotal_* tools, maps the event stream to presence, and publishes the session's AG-UI event plane
 * from its message list (`agui-source2.ts`, `agui-map2.ts`). Reuses `plugin.ts`'s exported seams
 * (env config, `MeshAgent` construction, `modelRefusalSentence`, `SurfacedBatch`, `settleWithin`)
 * rather than duplicating them; the model check and session/turn routes are 2.x's own
 * (`/api/model`, `/api/session`, `/api/session/:id/prompt`) because the 2.x response shapes
 * differ from 1.x's (`{data:...}` wrapping, no `prompt_async`).
 */
import { randomUUID } from "node:crypto";
import { loadAgentFile, principalKey, processRuntime, type PresenceCondition, type PresenceStatus } from "@cotal-ai/core";
import {
  hasIdentity,
  MeshAgent,
  formatUnheld,
  registerOnceExit,
  AguiEmitter,
  AguiEmitterHolder,
  eventPlaneStopped,
  BoundStartSource,
  DeltaMergedSource,
  streamSeed,
  EventWal,
  FileSubjectFrontier,
  ensureEventWalDir,
  resolveEventsStateRoot,
  type InboxItem,
  type Merged,
  type PrincipalLock,
} from "@cotal-ai/connector-core";
import { modelRefusalSentence, SurfacedBatch, settleWithin } from "./plugin.js";
import type { OpenCode2Context, OpenCode2Event } from "./opencode2-types.js";
import { OpenCode2SessionSource, stuckPositionLine, type OpenCode2MessagePage, type OpenCode2Record } from "./agui-source2.js";
import { userTexts2 } from "./user-texts.js";
import { createOpenCode2Mapper, type OpenCode2Mapper } from "./agui-map2.js";
import { OwnerMessages, ownerMessageId, withUserRunOpened } from "./sent-runs.js";
import { opencode2BackgroundWork, opencode2TurnEnd, QueuedItems } from "./background-work.js";
import { confirmSessionIdle2, prepareManagedWake } from "./managed-wake.js";
import { OpenCode2Compaction, afterCompaction, newestCompaction } from "./compaction2.js";
import { OpenCode2DeltaStream } from "./stream2.js";
import { ForkNoticeRepair, REPAIR_ATTEMPTS } from "./fork-stuck2.js";
import { seatTools2 } from "./tools.js";
import { ReplyCheck } from "./reply-check.js";
import { opencode2FailureCondition, type TurnFailure } from "./failure-condition.js";
import { opencode2Asks, type Send } from "./prompt-asks.js";
import { opencode2Commands } from "./commands2.js";
import { opencodeOptions } from "./options2.js";
import { opencodeNative2 } from "./native2.js";
import { qualifiedOpenCode2Version, unqualifiedOpenCode2 } from "./opencode-line.js";
import { applyRootStatus, IdleGate, opencodeSessionSteer, promptHookPassThrough, SESSION_STEER_STOP_MS, SubmittedPrompt, UnboundDeletions, type ExecutionState } from "./session-steer2.js";
import { listOpenCode2ModelChoices } from "./model-choices2.js";
import { OpenCodeHttpError, privateOpenCodeApi, readOpenCodeExport, type OpenCodeApi } from "./opencode2-http.js";
import { openCodeForkSource } from "./fork-source2.js";
import { opencode2Naming } from "./naming2.js";
import { readSettledModels } from "./settled-models.js";
import { OPENCODE_NOT_RECOVERED, OPENCODE_UNLOADED } from "./startup.js";
import { resolveManagedSession } from "./session-continuation.js";
import { startSleepControl, persistQuitState, reasonWhenInFlight, tuiCaller } from "./sleep-gate.js";
import { clearOpencode2Launch, opencode2Launch, pinnedModelRef, provisionOpencode2Instructions, resolveOpencode2Root } from "./opencode2-launch.js";
import { createTakeover, type LoopGate, type Takeover } from "./seat-takeover.js";
import { createPersonal, personalModeOn } from "./personal2.js";
import type { ConnectedOpenCode } from "./native-connected2.js";
import { openCode2SkillSync } from "./skills.js";
import { RULES_NOT_READ, rulesEdit2, rulesMarked } from "./permission-rules.js";

function log(msg: string): void {
  process.stderr.write(`[cotal-connector] ${msg}\n`);
}

/** One setup attempt or completed session per process, shared across location boots. */
interface SetupState {
  complete: boolean;
  ready: Promise<() => Promise<void>>;
  /** A second setup finds the seat complete: it takes the seat over when its location is the one being replaced. */
  adopt?: (ctx: OpenCode2Context) => Promise<(() => Promise<void>) | undefined>;
}

/** A started seat: its full teardown, and the takeover that hands it between contexts. */
interface SeatHandle {
  teardown: () => Promise<void>;
  takeover: Takeover;
}
const guard = globalThis as {
  __cotalOpencodeSetup?: SetupState;
  __cotalOpencodeReload?: ReturnType<typeof setTimeout>;
  __cotalOpencodePersonal?: { personal: ReturnType<typeof createPersonal>; holders: number };
};

/** 2.x model check: `GET /api/model` lists the configured model directly (no `/provider.all`
 *  nesting to walk, unlike 1.x's `verifyServerModel`). Same refusal sentence shape, different
 *  route and body. The check runs while the server is still loading its plugins, so it judges only
 *  the settled list (settled-models.ts). The wait is bounded: a server whose plugins never finish
 *  loading within the deadline is a real refusal, not a hang. */
const MODEL_LIST_SETTLE_MS = 10_000;

/** The bare nudge a focus @mention wake submits; the mention itself is read with cotal_inbox. */
const MENTION_NUDGE = "📨 You were mentioned — read it with cotal_inbox.";

async function verifyServerModel2(
  serverUrl: string,
  serverAuth: string,
  selectedModel: string,
  settleMs = MODEL_LIST_SETTLE_MS,
): Promise<void> {
  const slash = selectedModel.indexOf("/");
  const provider = selectedModel.slice(0, slash);
  const model = selectedModel.slice(slash + 1);
  let data: unknown[];
  try {
    data = await readSettledModels(serverUrl, serverAuth, settleMs);
  } catch (error) {
    throw new Error(modelRefusalSentence(selectedModel, (error as Error).message));
  }
  const listed = data.some((m) => {
    const { providerID, modelID } = (m ?? {}) as Record<string, unknown>;
    return providerID === provider && modelID === model;
  });
  if (slash < 1 || !model || !listed) throw new Error(modelRefusalSentence(selectedModel, "GET /api/model does not list it"));
}

/** How long a command OpenCode accepted has to start its turn. 2.2.5 accepts some commands, such as
 *  `goal clear`, without starting one, and then no execution event frees the session. */
const COMMAND_TURN_START_MS = 5_000;

/** How long the detached event loop's in-flight iteration may be waited on at teardown before it
 *  is abandoned out loud — the same bounded-settle shape `plugin.ts`'s `quiesce` uses, via its
 *  exported `settleWithin`, rather than a second copy of the tradeoff (see that file's note). */
const EVENT_QUIESCE_MS = 10_000;

// OpenCode 2.4.3 called setup 1 ms after cleanup in a live file reload. Allow 5 s for a
// loaded host to register its replacement; an eviction with no replacement must end the seat.
const PLUGIN_RELOAD_GRACE_MS = 5_000;

function exitUnlessOpenCodeSetsUp(message: string): void {
  guard.__cotalOpencodeReload = setTimeout(() => {
    log(message);
    clearOpencode2Launch();
    process.exit(1);
  }, PLUGIN_RELOAD_GRACE_MS).unref();
}

/** The 2.x `setup(context)` entry point. Concurrent callers share the attempt's result. A refused
 *  attempt releases its slot; a completed one owns it until its teardown has finished. */
export async function setupCotal(ctx: OpenCode2Context): Promise<(() => Promise<void>) | void> {
  // A shared server has no seat identity of its own. Its only Cotal tools come from the shared plugin.
  if (process.env.COTAL_SHARED_ROUTES) return;
  if (personalModeOn(ctx.options)) return hasIdentity() ? undefined : setupPersonalOnce(ctx);
  return setupSeat(ctx);
}

type BindRoot = (id: string, directory: string | undefined) => Promise<void>;

export async function setupSeat(ctx: OpenCode2Context, bind?: BindRoot): Promise<(() => Promise<void>) | void> {
  if (!hasIdentity()) return;
  // OpenCode builds the agents of each location by itself, so each context gets the edit, also one the seat doesn't live in.
  const settleRules = rulesMarked() ? rulesEdit2(ctx.agent) : undefined;
  await settleRules?.();
  const previous = guard.__cotalOpencodeSetup;
  if (previous) return previous.complete ? previous.adopt?.(ctx) : previous.ready;
  const seatServer = process.env.COTAL_OPENCODE_LINE === "2";
  const replacing = guard.__cotalOpencodeReload !== undefined;
  clearTimeout(guard.__cotalOpencodeReload);
  delete guard.__cotalOpencodeReload;
  let seat: SeatHandle | undefined;
  let stopping: Promise<void> | undefined;
  // The seat's full teardown, run by the cleanup of the context that owns it or by the owner's own shutdown when it has no cleanup.
  const finish = (): Promise<void> => stopping ??= seat!.teardown().finally(() => {
    if (guard.__cotalOpencodeSetup !== state) return;
    delete guard.__cotalOpencodeSetup;
    if (!seatServer) return;
    exitUnlessOpenCodeSetsUp(OPENCODE_UNLOADED);
  });
  const cleanupOf = (owner: OpenCode2Context) => async (): Promise<void> => {
    if (await seat!.takeover.leave(owner)) await finish();
  };
  const state: SetupState = {
    complete: false,
    // Install ownership before the host can call back into setup from a registration hook.
    ready: Promise.resolve().then(async () => {
      seat = await setupSession(ctx, () => void finish(), bind, settleRules);
      state.complete = true;
      state.adopt = async (next) => (await seat!.takeover.arrive(next)) === "adopt" ? cleanupOf(next) : undefined;
      return cleanupOf(ctx);
    }),
  };
  guard.__cotalOpencodeSetup = state;
  try { return await state.ready; }
  catch (error) {
    if (guard.__cotalOpencodeSetup === state) delete guard.__cotalOpencodeSetup;
    // OpenCode handles rejection by trying the original module. Let that setup cancel the exit.
    if (seatServer && replacing) {
      log("OpenCode could not set up the replacement Cotal plugin; waiting for fallback");
      exitUnlessOpenCodeSetsUp(OPENCODE_NOT_RECOVERED);
    }
    throw error;
  }
}

/** The plugin context calls a connected chat's native controls make, when OpenCode offers them all;
 *  otherwise the chat serves no native controls. */
function connectedContext(ctx: OpenCode2Context): ConnectedOpenCode | undefined {
  const c = ctx as unknown as { session?: Record<string, unknown>; mcp?: { list?: unknown }; plugin?: { list?: unknown }; skill?: { list?: unknown } };
  const fns = [c.session?.get, c.session?.list, c.session?.context, c.session?.update, c.mcp?.list, c.plugin?.list, c.skill?.list];
  return fns.every((f) => typeof f === "function") ? (ctx as unknown as ConnectedOpenCode) : undefined;
}

/** One personal host per server process. OpenCode sets the plugin up once per location, so each
 *  location's context registers the tools, and the host stops only when the last location unloads. */
async function setupPersonalOnce(ctx: OpenCode2Context): Promise<() => Promise<void>> {
  if (typeof ctx.session.get !== "function" || typeof ctx.session.prompt !== "function" || typeof ctx.session.context !== "function")
    throw new Error("Cotal personal chats need OpenCode's plugin session API (get, prompt, context); update OpenCode");
  const native = connectedContext(ctx);
  const shared = guard.__cotalOpencodePersonal ??= { personal: createPersonal(ctx as Parameters<typeof createPersonal>[0], { env: process.env, ...(native ? { native } : {}) }), holders: 0 };
  await shared.personal.register(ctx);
  shared.holders++;
  let left = false;
  return async () => {
    if (left) return;
    left = true;
    if (--shared.holders > 0) return;
    if (guard.__cotalOpencodePersonal === shared) delete guard.__cotalOpencodePersonal;
    await shared.personal.stop();
  };
}

/** OpenCode answers a reply to an ask it does not hold with a 404, or for a form already
 *  answered with `FormAlreadySettledError`. */
function askSender(opencodeApi: OpenCodeApi): Send {
  return (path, init) => opencodeApi(path, init).then(() => true, (e: unknown) => {
    if (e instanceof OpenCodeHttpError && (e.status === 404 || e.tag === "FormAlreadySettledError")) return false;
    throw e;
  });
}

function modelListBudget(): number {
  const override = Number(process.env.COTAL_MODEL_LIST_SETTLE_MS);
  return Number.isFinite(override) && override > 0 ? override : MODEL_LIST_SETTLE_MS;
}

function serverAddress(): { serverUrl: string; serverAuth: string } {
  const serverUrl = process.env.COTAL_OPENCODE_SERVER_URL?.trim();
  const username = process.env.OPENCODE_SERVER_USERNAME?.trim() || "opencode";
  const password = process.env.OPENCODE_SERVER_PASSWORD?.trim();
  if (!serverUrl || !password) throw new Error("opencode connector: missing COTAL_OPENCODE_SERVER_URL/OPENCODE_SERVER_PASSWORD");
  return { serverUrl, serverAuth: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` };
}

/** A session's message list read a page at a time, the AG-UI source over it, and what its user messages say. */
function sessionReaders(opencodeApi: OpenCodeApi): {
  sessionPage: (id: string) => (next: string | undefined) => Promise<OpenCode2MessagePage>;
  sessionSource: (id: string) => OpenCode2SessionSource;
  userTexts: (id: string | undefined) => AsyncIterable<string[]>;
} {
  /** One page of a session's message list, newest first, 200 messages a page (measured: the server
   *  refuses more). A later page is named by its cursor alone, which carries the order. */
  const sessionPage = (id: string) => (next: string | undefined) =>
    opencodeApi<OpenCode2MessagePage>(
      `/api/session/${encodeURIComponent(id)}/message?limit=200&${next === undefined ? "order=desc" : `cursor=${encodeURIComponent(next)}`}`,
      undefined,
      30_000,
    );
  const sessionSource = (id: string): OpenCode2SessionSource =>
    new OpenCode2SessionSource({
      page: sessionPage(id),
      onVanished: (cursor) => log(`AG-UI: the resume cursor was removed from the session (revert): ${cursor}`),
      onStuck: (cursor) => log(stuckPositionLine(cursor)),
    });
  const userTexts = (id: string | undefined): AsyncIterable<string[]> =>
    userTexts2(async (next) => id === undefined ? { data: [], cursor: {} } : sessionPage(id)(next));
  return { sessionPage, sessionSource, userTexts };
}

/** Close the open run at a turn end the session's list does not record. The flush goes first, so the
 *  turn's last records land in the run before it closes. The promise resolves once the source
 *  position the terminal is placed at has been read; a next turn admitted before that would take
 *  the terminal (see `turnEnded` in plugin.ts). */
function closeRunOutOfBand(events: AguiEmitterHolder<Merged<OpenCode2Record>> | undefined): Promise<void> | undefined {
  if (events?.path === undefined) return undefined;
  events.flush(events.path);
  return events.closeRun(Date.now());
}

/**
 * Publishes a session's activity as AG-UI events on `events.<owner>.<actor>`. It is bound to the
 * one session this adapter creates, and reads that session from its first record: the session is
 * new, so everything in it is this seat's to publish. Turn ends are records in the list, except
 * an interrupted execution's, which {@link completeTurn} closes out of band. The emitter starts on
 * the first adopt and the holder starts it again after a failure, from the same source.
 */
function createOpenCode2EventHolder(
  agent: MeshAgent,
  config: ReturnType<typeof opencode2Launch>["config"],
  opencodeApi: OpenCodeApi,
  sessionSource: (id: string) => OpenCode2SessionSource,
  sessionPage: (id: string) => (next: string | undefined) => Promise<OpenCode2MessagePage>,
  owned: OwnerMessages | undefined,
  setEventLock: (lock: PrincipalLock) => void,
): { holder: AguiEmitterHolder<Merged<OpenCode2Record>>; stream: OpenCode2DeltaStream; compaction: OpenCode2Compaction } {
  let harness: OpenCode2SessionSource | undefined;
  let merged: DeltaMergedSource<OpenCode2Record> | undefined;
  let bound: BoundStartSource<Merged<OpenCode2Record>> | undefined;
  let mapper: OpenCode2Mapper | undefined;
  const repairs = { left: REPAIR_ATTEMPTS };
  const stream = new OpenCode2DeltaStream(config.reasoningEvents === true);
  const holder = new AguiEmitterHolder<Merged<OpenCode2Record>>(
    async (id: string) => {
      const session = (harness ??= sessionSource(id));
      await agent.whenConnected(20_000);
      const own = agent.eventPlane.principal();
      const principal = principalKey(own.owner, own.actor).key;
      const { walPath, subjectPath, deltaJournalPath, lock } = await ensureEventWalDir({
        workspaceRoot: resolveEventsStateRoot(process.env),
        space: config.space,
        principal,
        threadId: id,
      });
      setEventLock(lock);
      const subjectFrontier = await FileSubjectFrontier.open(subjectPath, { space: config.space, principal });
      const wal = await EventWal.open(walPath, { space: config.space, threadId: id, principal, subjectMayExist: false });
      if (!bound) {
        stream.open(id, {
          path: deltaJournalPath,
          onWrite: () => holder.flush(id),
          onError: (e) => log(`AG-UI: streamed text could not be journaled, the saved element carries it: ${e.message}`),
        });
        merged = new DeltaMergedSource(session, deltaJournalPath);
        bound = new BoundStartSource(merged, merged.start(""));
      }
      // A re-established plane starts with the log's run open, so the mapper continues it.
      const brackets = wal.pending === null ? wal.brackets : wal.pending.brackets;
      const seed = await streamSeed(deltaJournalPath, wal.pending === null ? wal.frontier.sourceCursor : wal.pending.sourceCursor, brackets);
      mapper = createOpenCode2Mapper({
        threadId: id, mintRunId: () => randomUUID(), resumeRunId: brackets?.run, reasoning: config.reasoningEvents, seed,
        lostCompactionEnd: (attemptId) => compaction.lost(attemptId), compactionCloses: () => compaction.closed,
      });
      return AguiEmitter.start<Merged<OpenCode2Record>>({
        endpoint: agent.eventPlane.events(),
        withholdPayloads: config.eventPayloadsWithheld,
        wal,
        subjectFrontier,
        // A position a seat saved on a fork's notice is repaired once, at this start's first read.
        source: afterCompaction(
          new ForkNoticeRepair(bound, merged!, sessionPage(id), { known: brackets !== null, run: brackets?.run !== undefined }, repairs, log),
          () => compaction.settle(),
        ),
        map: withUserRunOpened(mapper.mapMerged, (messageId, runId) => owned?.opened(id, messageId, runId)),
        onUnreadable: (gap) =>
          log(`AG-UI source: skipped an unreadable ${gap.file ? "delta journal line" : "session record"} at offset ${gap.offset} (${gap.bytes} bytes): ${gap.reason}`),
      });
    },
    {
      onError: eventPlaneStopped({ log }),
      // Before the first start opens the journal nothing is journaled, so the session's end is the
      // whole position: the merged source reads a session cursor alone as that position.
      sourceEnd: async (id) => {
        const end = await sessionSource(id).end();
        if (!merged) return end;
        // The streams no saved element will close end here, before the run does.
        stream.turnEnded(end);
        return merged.start(end);
      },
      onRunClosed: (runId) => {
        mapper?.forgetOpenRun(runId);
        compaction.runClosed();
      },
      endOpen: (runId, timestamp) => mapper?.pendingEnds(runId, timestamp) ?? [],
    },
  );
  const compaction: OpenCode2Compaction = new OpenCode2Compaction({
    session: () => stream.session,
    since: () => stream.since,
    write: (record, anchor) => stream.record(record, anchor),
    newest: async () => newestCompaction(opencodeApi, stream.session),
    warn: log,
  });
  agent.eventHolder = holder;
  return { holder, stream, compaction };
}

/** The seat's session, once its rules are settled. OpenCode answers for a session when all its plugins are set up, and the first turn waits for
 *  this. */
async function withRules<T>(session: Promise<T>, settleRules?: () => Promise<boolean>): Promise<T> {
  const answer = await session;
  if (settleRules && !(await settleRules())) log(RULES_NOT_READ);
  return answer;
}

/** Wait for a status write. Without a connection the agent keeps the status and the end of the turn, and nothing waits for it. */
async function whenConnected(agent: MeshAgent, write: Promise<void>): Promise<void> {
  if (agent.connected) return write;
  write.catch(() => {});
}

/** Validate and register one session before queuing its agent start. */
async function setupSession(ctx: OpenCode2Context, endSeat: () => void, bind?: BindRoot, settleRules?: () => Promise<boolean>): Promise<SeatHandle> {
  const { serverUrl, serverAuth } = serverAddress();
  const launch = opencode2Launch(serverUrl);
  const { config, eventsArmed, control, tuiEndpoint, sessionStatePath } = launch;
  const opencodeApi = privateOpenCodeApi(serverUrl, serverAuth);
  const reattaching = launch.root !== undefined;
  const version = process.env.COTAL_OPENCODE_VERSION;
  const presenceMeta = { ...config.meta };
  delete presenceMeta["ai.cotal.managed-participant"];
  config.meta = !bind && sessionStatePath && qualifiedOpenCode2Version(version)
    ? { ...presenceMeta, "ai.cotal.managed-participant": "1" } : presenceMeta;
  let reloadNeedsIdle = reattaching;
  const launchPrompt = launch.bootSent ? undefined : process.env.COTAL_OPENCODE_PROMPT?.trim() || undefined;

  const selectedModel = process.env.COTAL_MODEL?.trim();
  const modelReady = (async () => {
    // The existing root passed preflight. OpenCode can expose a partial catalog during reload.
    if (!selectedModel || reattaching) return;
    await verifyServerModel2(serverUrl, serverAuth, selectedModel, modelListBudget());
  })();

  const controller = new AbortController(); // aborted when teardown begins
  let stopping: Promise<void> | undefined;
  let quiescing = false;
  let activeNativeHooks = 0;
  // The session's mode, served when the launch installed the cotal agents (options2.ts).
  const modes = process.env.COTAL_OPENCODE_MODES === "1" ? opencodeOptions({ api: opencodeApi, ensureSession, session: () => sessionID }) : undefined;
  const commands = opencode2Commands({
    api: opencodeApi,
    ensureSession: () => ensureSession(),
    session: () => sessionID,
    compactSession: () => sessionID === createdSession ? createdSession : undefined,
    version,
    signal: controller.signal,
    launchModel: config.model,
    owned: new OwnerMessages((id, run) => agent.reportSentRun(id, run)),
  });
  const native = opencodeNative2({
    api: opencodeApi,
    version: process.env.COTAL_OPENCODE_VERSION,
    signal: controller.signal,
    profileOwned: !config.userAuth,
    credentialCustody: launch.credentialCustody,
    credentialRefusal: launch.credentialRefusal,
    header: launch.header,
    localDirectory: () => createdDirectory,
    // Use the verified launch-owned root, never a session id seen on the event stream.
    session: () => createdSession,
    sessionReady: () => sessionReady.then(() => createdSession),
    running: () => execution !== undefined || reloadNeedsIdle,
    // A shared host serves several roots on one native server, so an MCP change would reach them all.
    sharedHost: bind !== undefined,
  });
  // The owner's session steers. The version is the launched binary's, read by the launcher.
  const sessionSteerPassThrough = new Set<string>();
  const sessionSteer = opencodeSessionSteer({
    api: opencodeApi, version, session: () => createdSession, passThrough: sessionSteerPassThrough,
    asleep: () => controller.signal.aborted || stopping !== undefined ? "this agent is stopping"
      : quiescing || agent.quiesced ? "this agent is about to sleep" : undefined,
    hook: () => steerHold(() => execution, idleGate, (d) => { activeNativeHooks += d; }),
    idle: (id) => confirmSessionIdle2(opencodeApi, id).catch(() => false),
    // A prompt only submitted never runs: abandoned first, an earlier deferred end cannot yield it.
    deleted: (why) => (abandonSubmitted(), commands.sessionGone(why), idleGate.sessionGone()),
  });
  const unboundDeletions = new UnboundDeletions();
  const queued = new QueuedItems(() => createdSession);
  // A session steer in flight may start a turn, so the seat does not read idle until it settles.
  const idleGate = new IdleGate(() => sessionSteer.inFlight(),
    (failure, turns) => safeStatus("idle", undefined, failure, turns),
    (status) => (agent.connected ? agent.resetStatus(status).catch(() => {}) : Promise.resolve()),
    () => opencode2TurnEnd(opencodeApi, agent, createdSession, queued));
  const agent = new MeshAgent(config, undefined, {
    commands: {
      ...commands.dispatcher,
      sessionSteer: sessionSteer.dispatcher,
      ...(modes && { options: modes.dispatcher }),
      native: native.dispatcher,
      ...(native.mcp && { mcp: native.mcp }),
      ...(qualifiedOpenCode2Version(version) ? {
        listModelChoices: (signal: AbortSignal) => listOpenCode2ModelChoices(opencodeApi,
          () => createdSession && createdDirectory ? { id: createdSession, directory: createdDirectory } : undefined,
          AbortSignal.any([controller.signal, signal])),
      } : {
        modelChoicesUnsupported: () => unqualifiedOpenCode2(version),
      }),
    },
    naming: opencode2Naming({ api: opencodeApi, session: () => sessionReady, log, launchPrompt, model: () => pinnedModelRef(config) }),
    // The consent comes from this seat's own Cotal launch (opencode2-launch.ts). A root bound on a
    // shared server has no launch of its own, so it carries none.
    mcpConsent: bind ? "off" : launch.mcpConsent,
  });

  const asks = opencode2Asks({ desk: () => agent.prompts, warn: log, send: askSender(opencodeApi), session: () => sessionID });

  const { sessionPage, sessionSource, userTexts } = sessionReaders(opencodeApi);

  /** This principal's event WAL lock, held from the emitter's first start until teardown. */
  let eventLock: PrincipalLock | undefined;

  const plane = eventsArmed
    ? createOpenCode2EventHolder(agent, config, opencodeApi, sessionSource, sessionPage, commands.owned, (lock) => { eventLock = lock; })
    : undefined;
  const events = plane?.holder;

  const personaFile = process.env.COTAL_AGENT_FILE?.trim();
  // The owner's standing guidance reaches the agent with the persona's instructions, or on its own.
  const persona = (personaFile ? loadAgentFile(personaFile).persona : undefined) || (config.guidance ? "" : undefined);

  // The operator's --prompt (`buildLaunch` in extension.ts), held until the boot task below opens
  // the gate. `bootPending` mirrors plugin.ts's own predicate: the text outlives a failed attempt,
  // only `drive` clears it, and only once the submission has landed.
  let bootPrompt = launchPrompt;
  let bootReady = false;
  const bootPending = (): boolean => bootReady && bootPrompt !== undefined;

  let sessionID: string | undefined;
  let createdSession: string | undefined;
  let createdDirectory: string | undefined;
  // What holds the session, so nothing else is submitted into it (2.x coalesces natively submitted
  // turns): our prompt waiting for its execution to start, or a started execution. Only the end of a
  // started execution settles the batch; an end seen before it started belongs to an earlier one.
  let execution: "submitted" | "running" | undefined;
  let submission = 0; // numbers our submissions, so the bound set for one command can never free a later one
  let turnStartBound: NodeJS.Timeout | undefined;
  let briefed = false; // channel briefing goes out once, same rule as 1.x
  const batch = new SurfacedBatch(agent, () => userTexts(sessionID)); // the batch the current turn carries, acked on completion
  let ended: OpenCode2Event["durable"]; // log position of the event that ended the last turn
  let started: OpenCode2Event["durable"]; // log position of the running execution's start
  let workAt: OpenCode2Event["durable"]; // newest work event, so replay cannot manufacture fresh progress
  let unorderedEnds = 0; // ends of this session with no log position, which no submission can order itself against
  // A focus @mention wake that `drive` could not submit (a turn was running). Its body was acked at
  // ingest, so this is all that carries it until a turn end delivers it (#3859).
  // Held as the number of the newest mention, 0 for none, so a nudge clears only the mention it carried.
  let pendingMention = 0;
  let mentions = 0;
  let submitting: Promise<void> | undefined; // the prompt POST in flight; what it carries settles when it answers
  const submitted = new SubmittedPrompt(); // our prompt until it starts: deleted or cancelled, it is abandoned
  const abandonSubmitted = (match?: { session: unknown; inboxId: unknown }): Promise<void> | undefined => execution !== "submitted" ? undefined :
    submitted.abandon(agent, () => { execution = undefined; batch.abandon(); return idleGate.submissionAbandoned(); }, match);
  let lastTurnWasCommand = false;
  const replyCheck = new ReplyCheck();
  let turnEnd: Promise<void> | undefined; // the last out-of-band close, whose position read must answer before a next turn
  let skillContext = ctx;
  const skills = openCode2SkillSync({ api: opencodeApi, directory: () => createdDirectory, context: () => skillContext,
    idle: () => !!createdSession && !execution && !idleGate.sessionClosed && !reloadNeedsIdle && !controller.signal.aborted,
    shared: bind !== undefined,
  });

  async function ensureSession(): Promise<string | undefined> {
    return (persona !== undefined || reattaching ? createdSession : sessionID) ?? (await sessionReady);
  }

  const safeStatus = async (status: PresenceStatus, activity?: string, failure?: string, turns?: "kept"): Promise<void> => {
    try {
      await whenConnected(agent, agent.setStatus(status, activity, failure, turns));
    } catch {
      /* presence is best-effort — never throw into opencode, same rule as plugin.ts's safeStatus */
    }
  };
  const safeCondition = async (condition: PresenceCondition): Promise<void> => {
    try {
      if (agent.connected) await agent.setCondition(condition);
    } catch {
      /* best-effort, as safeStatus */
    }
  };

  /** Drive a turn carrying the current inbox batch into the owned session, via
   *  `POST /api/session/:id/prompt` (2.x has no `prompt_async` — measured 404). Never prompts into
   *  a running turn (`execution`), matching 1.x's coalesce-avoidance. A held `pendingMention` goes
   *  out as a bare nudge body (a focus @mention pull); it surfaces nothing to ack. */
  async function drive(): Promise<void> {
    // A turn driven once teardown has begun would outlive the seat, and its batch would never be acked.
    if (execution || submitting || controller.signal.aborted || quiescing || agent.quiesced) return;
    const id = await ensureSession();
    if (!id) return; // no visible session yet — the boot task above retries via sessionReady
    if (reloadNeedsIdle) {
      if (!await confirmSessionIdle2(opencodeApi, id).catch(() => false)) return;
      reloadNeedsIdle = false;
    }
    await turnEnd;
    await idleGate.released(); // the boundary an abandoned prompt let out is written before a next one is posted
    if (skills) await skills.settleBeforeTurn();
    if (execution || submitting || controller.signal.aborted || quiescing || agent.quiesced) return; // rechecked after the await, same reason as plugin.ts's `drive`
    // Asked before any take or command: a take recorded here would close its sender's cancellation
    // window while the prompt waits for the deferred end. A held drive takes nothing and runs again once
    // it is written. A deleted session takes nothing and gets no post, whenever the drive was woken.
    if (idleGate.sessionClosed || idleGate.holdsEnd(() => void drive())) return;
    // The floor: while boot text exists and its gate is closed, nothing else goes out (the 1.x
    // boot floor in `drive` without the `pendingWake` slot, which 2.x does not have).
    const boot = bootPending() ? bootPrompt : undefined;
    const mention = pendingMention;
    const override = mention ? MENTION_NUDGE : undefined;
    if (bootPrompt !== undefined && boot === undefined) return;
    // A command takes an idle turn of its own. Right after a command turn, waiting messages go first,
    // so a stream of commands cannot hold the inbox back; when they have nothing to send, it runs.
    const messagesFirst = lastTurnWasCommand && (override !== undefined || agent.pendingWake() > 0);
    if (boot === undefined && agent.queuedCommands > 0 && !messagesFirst) return driveCommand();
    const nothingToSend = (): Promise<void> | undefined => {
      if (boot !== undefined || agent.queuedCommands === 0) return undefined;
      lastTurnWasCommand = false;
      return driveCommand();
    };
    const parts: string[] = [];
    let ids: string[] = [];
    let turnIds: string[] = [];
    let carried: InboxItem[] = [];
    const turnPeek = agent.peekPendingTurns(true);
    const managedTurn = turnPeek && agent.managedParticipantTurn(turnPeek.goalIds);
    if (boot !== undefined) {
      parts.push(boot);
    } else if (override !== undefined) {
      parts.push(override);
    } else {
      // A role request is shown only once its take is recorded (SPEC §8.1), so only a turn that carries
      // the inbox takes one. A batch that a native prompt opens during this await goes out alone. One
      // already open before is replaced, since a native prompt the host refuses after its hook (an
      // unreadable attachment, an unknown skill) never runs and nothing else closes it.
      const openBefore = batch.open;
      const closed = (): boolean => !!(execution || submitting || (!openBefore && batch.open) || controller.signal.aborted || quiescing || agent.quiesced || idleGate.sessionClosed);
      let shut = false; // no prompt may go out now, so the messages keep their turn before a command
      const shown = await batch.showable(() => (shut = closed() || idleGate.holdsEnd(() => void drive())));
      if (shut || closed()) return;
      if (!shown) return nothingToSend(); // the session cannot be read; the broker's redelivery drives again
      if (shown.items.length === 0 && !turnPeek && !replyCheck.pending) return nothingToSend();
      if (shown.items.length > 0) {
        carried = shown.items;
        ids = carried.map((i) => i.recvKey);
        const inj = formatUnheld(carried, shown.held);
        if (inj) parts.push(inj);
      }
    }
    const brief = briefed ? undefined : agent.channelBriefing();
    if (brief) parts.unshift(brief);
    if (parts.length === 0 && !turnPeek && !replyCheck.pending) return nothingToSend();
    // A deferred end holds the items already taken and drives them once it is written.
    if (idleGate.holdsEnd(() => void drive())) return;
    if (managedTurn) {
      if (!sessionStatePath || !await confirmSessionIdle2(opencodeApi, id).catch(() => false) ||
          !await agent.confirmManagedParticipantTurn(managedTurn.goalId).catch(() => false)) return;
      if (execution || submitting || controller.signal.aborted || quiescing || agent.quiesced || idleGate.sessionClosed ||
          idleGate.holdsEnd(() => void drive()) || Date.now() >= managedTurn.deadlineAt) return;
    }
    if (!batch.surface(ids)) return; // at the in-flight ceiling: the batch stays queued for a later turn
    let managedMessageId: string | undefined;
    if (managedTurn && sessionStatePath) {
      const prepared = prepareManagedWake(sessionStatePath, managedTurn, () => sessionPage(id), agent,
        () => controller.signal.aborted || quiescing || agent.quiesced, () => batch.abandon(), log);
      if (!prepared) return;
      if ("recovery" in prepared) { await prepared.recovery; return; }
      managedMessageId = prepared.messageId;
    }
    // The fresh path does not await between the last gate, the turn permit and the POST.
    if (turnPeek && agent.claimTurns(turnPeek.goalIds)) {
      turnIds = turnPeek.goalIds;
      parts.push(turnPeek.text);
    }
    const check = boot === undefined ? replyCheck.take() : undefined;
    if (check) parts.unshift(check.text);
    if (boot === undefined && override === undefined && ids.length === 0 && turnIds.length === 0 && !check) { batch.abandon(); return nothingToSend(); }
    const text = parts.join("\n\n");
    const inboxId = managedMessageId ?? ownerMessageId(randomUUID());
    let cancelledInFlight = false;
    replyCheck.submitted(carried);
    execution = "submitted";
    submission++;
    lastTurnWasCommand = false;
    briefed = true;
    const unorderedAtSend = unorderedEnds;
    // Committed when OpenCode delivers the prompt, whether before or after the POST answers; the
    // delivery is the send. OpenCode publishes an item's delivery before the terminal event of the
    // execution that runs it, so a positioned end since the send is an earlier execution's. Only an
    // end with no log position may be the once task's own turn, and then the task is sealed.
    const mine = submitted.posted(id, inboxId, turnIds, () => {
      replyCheck.abandon();
      check?.restore();
    }, () => {
      if (turnIds.length && unorderedEnds !== unorderedAtSend) agent.releaseTurns(turnIds);
      if (turnIds.length) agent.commitSurfacedTurns(turnIds);
      if (boot !== undefined) bootPrompt = undefined;
      else if (override !== undefined && pendingMention === mention) pendingMention = 0;
    });
    if (boot !== undefined) launch.bootSent = true;
    // The turn can end before this POST answers: the event stream is a separate transport. The boot
    // text and run turns settle only on the answer, so until then no second
    // submission starts and `completeTurn` waits before it drives; either would send them again.
    submitting = (async () => {
      try {
        await opencodeApi(
          `/api/session/${encodeURIComponent(id)}/prompt`,
          { method: "POST", body: JSON.stringify({ id: inboxId, text }) },
          10_000,
        );
        // Abandoned while the POST was answering: its turns are already released, and the drive
        // its cancellation asked for declined while this POST was in flight.
        if (mine.state === "abandoned") return void (cancelledInFlight = true);
        if (boot !== undefined) bootPrompt = undefined;
        else if (override !== undefined && pendingMention === mention) pendingMention = 0;
      } catch (e) {
        if (mine.state === "abandoned") return void (cancelledInFlight = true);
        // Delivered, so it runs: its turns are committed and its execution's end settles it.
        if (mine.state === "delivered") return void log(`drive: OpenCode delivered the prompt but its POST failed: ${(e as Error).message}`);
        submitted.clear();
        // A once task in a submission that failed after it may have reached the server is sealed and
        // reported, never sent again.
        agent.releaseTurns(turnIds);
        // An execution that started meanwhile still holds the session: only our submission is released.
        if (execution === "submitted") execution = undefined;
        batch.abandon();
        idleGate.submissionAbandoned();
        mine.restore();
        log(`drive failed: ${(e as Error).message}`);
      } finally {
        submitting = undefined;
      }
    })();
    await submitting;
    if (cancelledInFlight) void drive();
  }

  /** The batch opens empty, so neither the inbox nor the prompt hook's prefix rides the command's
   *  turn. A command the harness did not take leaves the session free, and whatever waits behind it
   *  drives at once. So does a command OpenCode took whose turn has not started
   *  {@link COMMAND_TURN_START_MS} after the answer. */
  async function driveCommand(): Promise<void> {
    // An owner `turn` posts a prompt too: a deferred end is written first, and the command stays queued
    // until then. Into a deleted session it is never posted.
    if (idleGate.sessionClosed || idleGate.holdsEnd(() => void drive())) return;
    if (!batch.surface([])) return;
    submitted.clear();
    execution = "submitted";
    replyCheck.submitted([]);
    const mine = ++submission;
    submitting = (async () => {
      try {
        if ((await agent.dispatchNextCommand()) === "dispatched") {
          lastTurnWasCommand = true;
          clearTimeout(turnStartBound);
          turnStartBound = setTimeout(() => {
            if (execution !== "submitted" || submission !== mine) return;
            execution = undefined;
            batch.abandon();
            idleGate.submissionAbandoned();
            void drive();
          }, COMMAND_TURN_START_MS);
          return;
        }
        if (execution === "submitted") execution = undefined;
        batch.abandon();
        idleGate.submissionAbandoned();
      } finally {
        submitting = undefined;
      }
    })();
    await submitting;
    if (!execution) void drive();
  }

  /** A turn ended: release `execution`, settle the batch it carried, then drive whatever waited
   *  behind it, as 1.x's `completeTurn` does. The incoming handler and the boot task decline while a
   *  turn runs, so nothing else would. The carried batch is left out of the wake count: after a failed
   *  turn it is still in the inbox, and driving it again here would loop a turn that keeps failing. It
   *  goes out with the next drive or when the broker redelivers it. A replayed end, or one with no
   *  started execution, closes nothing: acting on it would resubmit a failed batch, or settle the
   *  batch driven below before its turn ran. The latter's position is still recorded, so a replay of
   *  it closes nothing either once an execution is running. An end at or before the running
   *  execution's start belongs to an earlier one, so it is not recorded and closes nothing. */
  async function completeTurn(ev: OpenCode2Event, settle: () => void, succeeded: boolean, failure?: TurnFailure): Promise<void> {
    // An end with no log position closes nothing, but a submission in flight cannot order itself
    // against it, so it counts as a turn end for that submission's once task.
    if (!positioned(ev)) unorderedEnds += 1;
    if (replayed(ev, ended) || (execution === "running" && replayed(ev, started))) return;
    ended = ev.durable;
    if (execution !== "running") {
      if (reloadNeedsIdle) void drive();
      return;
    }
    execution = undefined;
    asks.turnEnded();
    // OpenCode records no `idle` for an execution a rejected permission or a dismissed question
    // interrupted (measured on 2.0.24), so its run closes here, after a flush maps its last records.
    if (ev.type === "session.execution.interrupted") {
      await plane?.compaction.settle();
      turnEnd = closeRunOutOfBand(events);
    }
    const carried = new Set(batch.keys);
    settle();
    replyCheck.ended(succeeded);
    // A failed turn says why before it reads idle, so no observer sees a bare idle for it. The
    // next turn's `working` clears it (connector-core).
    if (failure) await safeCondition(failure);
    const written = idleGate.turnEnded(failure?.message);
    // Not awaited: the event loop must keep consuming while the end or the POST is unanswered, so a turn
    // that starts meanwhile drops that end, sets `execution`, and `drive` declines instead of submitting into it.
    void (async () => {
      await written;
      await submitting;
      if (ended !== ev.durable) return; // a later turn ended during the wait: only its task leaves out the batch that turn failed
      if (bootPending() || pendingMention || replyCheck.pending || agent.queuedCommands > 0 || agent.pendingWake((item) => carried.has(item.recvKey)) > 0) void drive();
    })();
  }

  driveOnMeshEvents(agent, () => !!execution, () => { pendingMention = ++mentions; }, drive);

  // `e.prompt` is `DeepMutable` (measured) — mutate the text part directly, as 1.x's
  // `injectIntoPrompt` does, through the shared batch so the two callers can't drift. A role request
  // held for its take rides the prompt only once its take is recorded, so the prompt takes the held
  // requests it will carry first; OpenCode 2.x awaits this hook before it stores the prompt (measured).
  // One function, so a context that takes the seat over registers exactly what the first one did.
  const registerTools = seatTools2(agent, config, { signal: controller.signal, succeeded: (tool) => replyCheck.toolSucceeded(tool), log });
  const register = async (target: OpenCode2Context): Promise<void> => {
    await target.session.hook("prompt", async (e) => {
      if (persona !== undefined && !createdSession) throw new Error("OpenCode is still preparing the agent's instructions");
      if ((reattaching && !createdSession) || (sessionID && e.sessionID !== sessionID)) return;
      activeNativeHooks++;
      try {
        if (skills && !controller.signal.aborted) await skills.settleBeforeTurn();
        // A session steer goes in as the owner sent it, so `changed` reports only what other hooks did.
        if (promptHookPassThrough(sessionSteerPassThrough, e.messageID, controller.signal.aborted || quiescing || agent.quiesced)) return;
        await carryIntoNativePrompt({ turnEnd: () => turnEnd, batch, idleGate, drive }, e.prompt);
      } finally {
        activeNativeHooks--;
      }
    });

    // Measured: `model.request` fires `{model:{id,providerID}, kind:"primary"|"title", agent}` with
    // no `sessionID` field, so there is nothing to scope an `ours()` check against — this adapter
    // drives exactly one session, so every `primary` request is ours by construction. The model is
    // 2.4.1's `Model.Ref`, which carries the variant too.
    await target.session.hook("model.request", (e) => {
      if (e.kind !== "primary") return;
      const model = `${e.model.providerID}/${e.model.id}`;
      commands.modelRan(model);
      return agent.setModel(model, e.model.variant);
    });

    // Surface the running tool as presence activity — parity with 1.x's `tool.execute.before`.
    await target.tool.hook("execute.before", (e) => {
      asks.toolStarted(e.id, { name: e.tool, input: () => e.input }, e.sessionID); // a subagent's call too: its asks are served
      if (sessionID && e.sessionID !== sessionID) return;
      agent.noteActivity();
      void safeStatus("working", e.tool);
    });

    await registerTools(target);
    skillContext = target;
  };
  await register(ctx);

  // Queued only now, after the last step that can throw: a setup the host refuses returns no
  // teardown, so an agent started before the refusal would stay joined with nothing to stop it
  // (#4042). Same non-blocking shape as plugin.ts: awaiting the model check INSIDE setup would
  // deadlock the server if setup is running while answering the very request the check's fetch
  // targets. Prepare and verify a persona's instruction entry before starting the mesh agent. A
  // teardown that lands before the check settles owns what is queued here: it must neither start
  // the stopped agent nor exit the host process over a refusal nobody is waiting for.
  const resolveRoot = async () => {
    const root = await resolveOpencode2Root(launch, opencodeApi, `cotal:${config.space}:${config.name}`, bind ? process.cwd() : undefined);
    if (bind) {
      if (!root.id || controller.signal.aborted) throw Error("shared root unavailable");
      await bind(root.id, root.directory);
    }
    return root;
  };
  const preparedRoot = persona !== undefined || bind ? modelReady.then(async () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    const root = await resolveRoot();
    if (persona !== undefined) await provisionOpencode2Instructions(opencodeApi, root, config, persona, version, controller.signal);
    return root;
  }) : undefined;
  const meshReady = (preparedRoot ?? modelReady).then(() => {
    if (controller.signal.aborted) return;
    return agent.start();
  });
  void meshReady.catch((error: Error) => {
    if (controller.signal.aborted) return;
    log(error.message);
    process.exit(1);
  });

  const sessionReady: Promise<string | undefined> = resolveManagedSession({
    meshReady,
    aborted: () => stopping !== undefined || controller.signal.aborted,
    resolve: () => withRules(preparedRoot ?? resolveRoot(), settleRules),
    adopt: (session) => {
      createdSession = sessionID = session.id!;
      createdDirectory = session.directory;
      agent.setContextId(sessionID);
      sessionSteer.changed();
      // A deletion of this root seen before adoption still counts; an overflowed record fails closed.
      applyRootStatus(unboundDeletions.adopted(sessionID), sessionID, sessionSteer, () => void safeStatus("offline"), log);
    },
    sessionReady: () => persona !== undefined ? createdSession : sessionID,
    statePath: sessionStatePath,
    log,
    fail: () => shutdown(1),
  })();
  // The event plane is bound here for the same reason: a refused setup must leave no emitter waiting
  // on an agent that never starts. The source reads the session from its first record and the flush
  // reads it at once, so binding after a prompt has landed loses nothing.
  void sessionReady.then((id) => {
    if (id === undefined || controller.signal.aborted) return;
    events?.adopt(id);
    events?.flush(id);
  });

  // The event stream — a detached loop, never awaited here (setup must return). Maps
  // `session.execution.*`, `permission.asked`, `form.created`, their replies and session lifecycle
  // events to presence and turn-end/ack the same way plugin.ts's own event switch does, trimmed to
  // this adapter's single-session scope (no swap, no `/new` reset), and wakes the event plane.
  const loopSeat = {
    agent, commands, modes, native, plane, asks, events, safeStatus, completeTurn, sessionSteer, idleGate, queued, unboundDeletions, submitted,
    ack: () => batch.ack(), abandon: () => batch.abandon(),
    // The boundary the cancellation let out is written before the next prompt is posted.
    inboxCancelled: (session: unknown, inboxId: unknown) => { void abandonSubmitted({ session, inboxId })?.then(drive, drive); },
    state: {
      get sessionID() { return sessionID; }, set sessionID(v) { sessionID = v; },
      get execution() { return execution; }, set execution(v) { execution = v; },
      get ended() { return ended; }, set ended(v) { ended = v; },
      get started() { return started; }, set started(v) { started = v; },
      get workAt() { return workAt; }, set workAt(v) { workAt = v; },
    },
  };
  const takeover = createTakeover(ctx, {
    signal: controller.signal,
    directory: () => createdDirectory,
    register,
    run: (target, signal, gate) => runOpencode2Events(target, signal, loopSeat, gate),
    settle: (done, what) => settleWithin(done, EVENT_QUIESCE_MS, what),
    endSeat,
    log,
  });
  takeover.start(ctx);
  skills?.start();

  // Opens the boot floor once the session exists and the mesh link is up, then lets `drive`
  // carry and clear the text. Orders the connector's own submissions against each other, not
  // the host's native turns against the connector's — that window is not closed here either.
  void (async () => {
    if (bootPrompt === undefined && !reattaching) return;
    const id = await sessionReady;
    while (!controller.signal.aborted && !agent.connected) await new Promise((r) => setTimeout(r, 100).unref?.());
    if (controller.signal.aborted || (bootPrompt === undefined && !reattaching)) return;
    if (!id) {
      log("initial prompt not submitted — this session was never created");
      bootPrompt = undefined;
      return;
    }
    bootReady = true;
    await drive();
  })();

  const controlServer = control && startOpencode2Control({
    agent, control, sessionStatePath, sessionId: () => sessionID, tuiEndpoint, opencodeApi, credentialCustody: launch.credentialCustody,
    ...(qualifiedOpenCode2Version(process.env.COTAL_OPENCODE_VERSION) && { forkSource: openCodeForkSource({
      signal: controller.signal,
      api: opencodeApi,
      exportBytes: (id, signal, maxBytes) => readOpenCodeExport(serverUrl, serverAuth, id, signal, maxBytes),
      root: () => createdSession && sessionID === createdSession && createdDirectory ? { id: createdSession, directory: createdDirectory } : undefined,
      runtimeId: () => processRuntime(config.lifecycleUid).id,
      busy: () => quiescing || agent.quiesced || execution !== undefined || submitting !== undefined || batch.open || activeNativeHooks > 0 || bootPending(),
    }) }),
    stopping: () => controller.signal.aborted, shutdown: () => shutdown(0),
    turnOrBatch: () => execution !== undefined || batch.open, submitting: () => submitting !== undefined,
    bootPending, nativeHook: () => activeNativeHooks > 0, sessionSteer: () => sessionSteer.inFlight() > 0,
    quiescing: { get value() { return quiescing; }, set value(v) { quiescing = v; } },
    wake: () => {
      if (bootPending() || pendingMention || replyCheck.pending || agent.queuedCommands > 0 || agent.pendingWake() > 0) void drive();
    },
  });

  const teardown = () => stopping ??= stopSession();

  function shutdown(code: number): void {
    if (!controller.signal.aborted) void teardown().finally(() => {
      clearOpencode2Launch();
      process.exit(code);
    });
  }

  async function stopSession(): Promise<void> {
    controller.abort();
    skills?.stop();
    clearTimeout(turnStartBound);
    // A session steer already posted may still be admitted. A stop is killed after the runtime's
    // grace, so it waits only briefly, then goes on with the ordered teardown.
    if (!await sessionSteer.settled(SESSION_STEER_STOP_MS)) log("a session steer was still unanswered at teardown");
    try {
      controlServer?.close();
    } catch {
      /* ignore — same rule as 1.x's teardown close */
    }
    await settleWithin(takeover.owned().then(() => idleGate.released()), EVENT_QUIESCE_MS, "opencode 2.x event loop at teardown");
    // The reads already queued still publish while the endpoint is up; the lock goes back after them.
    await settleWithin(events?.close(), EVENT_QUIESCE_MS, "event holder at teardown");
    plane?.stream.close();
    await eventLock?.release().catch((e: Error) => log(`event WAL lock release failed: ${e.message}`));
    // The final session-state write: `status: "quit"`, after the settle bounds; see
    // sleep-gate.ts for the shared shape.
    persistQuitState(sessionStatePath, sessionID, log, launch.credentialCustody && agent.quiesced);
    await agent.stop();
  }
  // A once seat that must end itself, because its task's handoff could not be reported, runs the
  // teardown and then exits; the host is not asked.
  registerOnceExit(() => shutdown(1));
  return { teardown, takeover };
}

// Inbound mesh → drive (never interrupt a running turn). Mirrors plugin.ts's `agent.on`
// wiring, trimmed to this adapter's single-session scope: the event stream clears execution.
function driveOnMeshEvents(agent: MeshAgent, running: () => boolean, recordMention: () => void, drive: () => Promise<void>): void {
  agent.on("incoming", (item: { kind: string; mentionsMe?: boolean; recvKey: string }) => {
    if (running()) return;
    const automatic = agent.inboxScope(item.recvKey) === "automatic";
    const directed = item.kind !== "channel" || item.mentionsMe;
    if (automatic && (directed || agent.attention === "open")) void drive();
  });
  agent.on("mention-wake", () => {
    recordMention();
    void drive();
  });
  agent.on("wake", () => {
    if (!running()) void drive();
  });
  agent.on("command", () => {
    if (!running()) void drive();
  });
}

/** The authenticated control server 2.x never had. The shared gate wires the op set. This adapter
 *  supplies teardown, the session, the in-flight predicates, and the unquiesce wake. */
function startOpencode2Control(seat: {
  agent: MeshAgent;
  control: NonNullable<ReturnType<typeof opencode2Launch>["control"]>;
  sessionStatePath: ReturnType<typeof opencode2Launch>["sessionStatePath"];
  sessionId(): string | undefined;
  credentialCustody: boolean;
  forkSource?: ReturnType<typeof openCodeForkSource>;
  tuiEndpoint: ReturnType<typeof opencode2Launch>["tuiEndpoint"];
  opencodeApi: OpenCodeApi;
  stopping(): boolean;
  shutdown(): void;
  turnOrBatch(): boolean;
  submitting(): boolean;
  bootPending(): boolean;
  nativeHook(): boolean;
  sessionSteer(): boolean;
  quiescing: { value: boolean };
  wake(): void;
}): ReturnType<typeof startSleepControl> {
  return startSleepControl(seat.agent, seat.control, {
    statePath: seat.sessionStatePath,
    ...(seat.forkSource && { forkSource: seat.forkSource }),
    stopping: seat.stopping,
    shutdown: seat.shutdown,
    seat: {
      sessionId: seat.sessionId,
      credentialCustody: seat.credentialCustody,
      inFlight: () => reasonWhenInFlight(seat.agent, { turnOrBatch: seat.turnOrBatch(), submitting: seat.submitting(), bootPending: seat.bootPending(), nativeHook: seat.nativeHook(), sessionSteer: seat.sessionSteer() }),
      nativeHook: seat.nativeHook,
      confirmIdle: (id) => confirmSessionIdle2(seat.opencodeApi, id),
      background: (id) => opencode2BackgroundWork(seat.opencodeApi, id),
      tui: tuiCaller(seat.tuiEndpoint),
      quiescing: seat.quiescing,
    },
    wake: seat.wake,
  });
}

interface Opencode2LoopState {
  sessionID?: string;
  execution?: "submitted" | "running";
  ended?: OpenCode2Event["durable"];
  started?: OpenCode2Event["durable"];
  workAt?: OpenCode2Event["durable"];
}

/** The 2.x event stream. Setup returns without awaiting it. Exported for its smoke. */
export async function runOpencode2Events(ctx: OpenCode2Context, signal: AbortSignal, seat: {
  agent: MeshAgent;
  commands: { event(type: string): void };
  modes?: { event(type: string, data: Record<string, unknown>): void };
  native: { event(ev: OpenCode2Event): void };
  sessionSteer: { event(ev: OpenCode2Event): void };
  idleGate?: Pick<IdleGate, "executionStarted">;
  queued?: Pick<QueuedItems, "event">;
  unboundDeletions?: Pick<UnboundDeletions, "seen">;
  plane?: { stream: { event(ev: OpenCode2Event): void }; compaction: { event(ev: OpenCode2Event): void } };
  asks: { event(type: string, data: Record<string, unknown>, log: OpenCode2Event["durable"]): void };
  events?: { path?: string; flush(id: string): void };
  safeStatus(status: PresenceStatus, activity?: string): Promise<void>;
  completeTurn(ev: OpenCode2Event, settle: () => void, ok: boolean, failure?: TurnFailure): Promise<void>;
  ack(): void;
  abandon(): void;
  inboxCancelled?(session: unknown, inboxId: unknown): void;
  submitted?: Pick<SubmittedPrompt, "pending" | "delivered">;
  state: Opencode2LoopState;
}, gate: LoopGate): Promise<void> {
  const { state } = seat;
  try {
    for await (const ev of ctx.event.subscribe({ signal })) {
      if (ev.type === "location.shutdown" && gate.owns()) gate.shutdown(ev);
      // Only the context that owns the seat feeds it, so an overlap reads each event once.
      if (!gate.owns()) continue;
      const data = ev.data ?? {};
      if (seat.events?.path !== undefined && ev.durable?.aggregateID === seat.events.path) seat.events.flush(seat.events.path);
      seat.commands.event(ev.type);
      seat.modes?.event(ev.type, data);
      seat.native.event(ev);
      seat.sessionSteer.event(ev);
      seat.queued?.event(ev);
      seat.plane?.stream.event(ev);
      seat.plane?.compaction.event(ev);
      seat.asks.event(ev.type, data, ev.durable);
      await dispatchOpencode2Event(ev, data, seat, state);
    }
  } catch (e) {
    if (!signal.aborted) log(`event loop ended: ${(e as Error).message}`);
  } finally {
    gate.ended();
  }
}

/** One 2.x event: adopt a session, track an execution, or report presence. Exported for its smoke. */
export async function dispatchOpencode2Event(ev: OpenCode2Event, data: Record<string, unknown>, seat: {
  agent: MeshAgent;
  idleGate?: Pick<IdleGate, "executionStarted">;
  unboundDeletions?: Pick<UnboundDeletions, "seen">;
  safeStatus(status: PresenceStatus, activity?: string): Promise<void>;
  completeTurn(ev: OpenCode2Event, settle: () => void, ok: boolean, failure?: TurnFailure): Promise<void>;
  ack(): void;
  abandon(): void;
  inboxCancelled?(session: unknown, inboxId: unknown): void;
  submitted?: Pick<SubmittedPrompt, "pending" | "delivered">;
}, state: Opencode2LoopState): Promise<void> {
  switch (ev.type) {
    case "session.inbox.cancelled":
      // OpenCode cancelled a pending inbox item; the seat's own submitted prompt is matched by id.
      seat.inboxCancelled?.(data.sessionID, data.inboxID);
      break;
    case "session.created": {
      if (data.parentID) break;
      const id = data.sessionID as string | undefined;
      if (id && !state.sessionID) {
        state.sessionID = id;
        seat.agent.setContextId(id);
      }
      break;
    }
    case "session.execution.started": {
      if (data.sessionID !== state.sessionID || replayed(ev, state.ended) || replayed(ev, state.started)) break;
      seat.agent.noteActivity();
      // A start is session-wide: while the seat's own prompt waits, only its delivery makes it running.
      if (!seat.submitted?.pending()) await executionRunning(seat, state, ev.durable);
      break;
    }
    case "session.inbox.delivered":
      // The delivery comes after its execution's start and before its end, so it stands as the start.
      if (data.sessionID === state.sessionID && seat.submitted?.delivered(data.sessionID, data.inboxID) && state.execution === "submitted")
        await executionRunning(seat, state, ev.durable);
      break;
    case "session.step.ended": {
      if (data.sessionID !== state.sessionID || state.execution !== "running" || replayed(ev, state.ended) || replayed(ev, state.workAt)) break;
      state.workAt = ev.durable;
      seat.agent.noteActivity();
      break;
    }
    case "session.execution.succeeded":
      if (data.sessionID === state.sessionID) await seat.completeTurn(ev, seat.ack, true);
      break;
    case "session.execution.failed":
      if (data.sessionID === state.sessionID) await seat.completeTurn(ev, seat.abandon, false, opencode2FailureCondition(data));
      break;
    case "session.execution.interrupted":
      if (data.sessionID === state.sessionID) await seat.completeTurn(ev, seat.ack, false);
      break;
    case "permission.asked":
    case "form.created": {
      const p = (ev.type === "form.created" ? data.form : data) as { sessionID?: string } | undefined;
      if (p && (!p.sessionID || !state.sessionID || p.sessionID === state.sessionID))
        await seat.safeStatus("waiting", ev.type === "form.created" ? "question" : undefined);
      break;
    }
    case "permission.replied":
    case "form.replied":
    case "form.cancelled":
      if (data.sessionID === state.sessionID && state.execution === "running") await seat.safeStatus("working");
      break;
    case "session.deleted": {
      const id = (data as { sessionID?: string }).sessionID;
      // Every deletion is kept until managed adoption, whatever the provisional binding holds: the
      // root adopted next may be the one deleted. The record stops itself once adoption has run.
      if (id) seat.unboundDeletions?.seen(id);
      // Only the session this seat has bound goes offline. The steer's handler ran first and queued
      // any turn end it had deferred, so `offline` is last.
      if (id && state.sessionID && id === state.sessionID) await seat.safeStatus("offline");
      break;
    }
  }
}

/** What a native prompt carries: once the last out-of-band close is read, the held role requests it
 *  takes and the inbox batch, ahead of the owner's text. OpenCode awaits this hook before it admits
 *  the prompt, so no execution has started yet. While a turn end is deferred or being written the
 *  owner's text goes in as typed, and what waits is driven once the end is written. A take recorded
 *  before a hold is seen stays queued for that drive. A deleted session takes nothing. */
async function carryIntoNativePrompt(seat: {
  turnEnd(): Promise<void> | undefined;
  batch: Pick<SurfacedBatch, "open" | "showable" | "inject">;
  idleGate: Pick<IdleGate, "holdsEnd" | "sessionClosed">;
  drive(): Promise<void>;
}, prompt: { text: string }): Promise<void> {
  const held = () => seat.idleGate.sessionClosed || seat.idleGate.holdsEnd(() => void seat.drive());
  await seat.turnEnd();
  if (held()) return;
  const shown = seat.batch.open ? undefined : await seat.batch.showable(() => held() || seat.batch.open);
  if (held() || !shown) return;
  const prefix = seat.batch.inject(shown);
  if (prefix !== undefined) prompt.text = `${prefix}\n\n${prompt.text}`;
}

/** One session steer's hold on the seat: a native hook counted and the idle gate told, from the
 *  write until the returned release, which runs once. */
function steerHold(execution: () => ExecutionState, idleGate: Pick<IdleGate, "acquired" | "settled">, count: (delta: 1 | -1) => void): () => void {
  count(1);
  idleGate.acquired(execution());
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    count(-1);
    idleGate.settled(execution());
  };
}

/** The seat's execution runs from `at`: a submitted prompt started, so its own end is the boundary. */
async function executionRunning(seat: { idleGate?: Pick<IdleGate, "executionStarted">; safeStatus(status: PresenceStatus): Promise<void> }, state: Opencode2LoopState, at: OpenCode2Event["durable"]): Promise<void> {
  state.execution = "running";
  seat.idleGate?.executionStarted();
  state.started = at;
  state.workAt = at;
  await seat.safeStatus("working");
}

/** Whether an execution event is a replay at or before `mark` in the same durable log. */
function replayed(ev: OpenCode2Event, mark: OpenCode2Event["durable"]): boolean {
  if (!positioned(ev)) {
    log(`${ev.type} carries no durable log position; ignored`);
    return true;
  }
  return ev.durable.aggregateID === mark?.aggregateID && ev.durable.seq <= mark.seq;
}

/** Whether an execution event carries a non-empty aggregate and a finite sequence. */
function positioned(ev: OpenCode2Event): ev is OpenCode2Event & { durable: { aggregateID: string; seq: number } } {
  const at = ev.durable;
  return typeof at?.aggregateID === "string" && at.aggregateID.length > 0 && typeof at.seq === "number" && Number.isFinite(at.seq);
}
