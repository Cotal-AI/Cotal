import { loadAgentFile, type PresenceCondition, type PresenceStatus } from "@cotal-ai/core";
import {
  configFromEnv,
  eventPlaneArmed,
  hasIdentity,
  MeshAgent,
  formatUnheld,
  fmtFrom,
  fmtChannel,
  briefing,
  AguiEmitterHolder,
  controlFromEnv,
  scrubLaunchMaterial,
  registerOnceExit,
  type InboxItem,
  type Merged,
  type PrincipalLock,
} from "@cotal-ai/connector-core";
import { OpenCode1DeltaStream } from "./stream1.js";
import { OwnerMessages } from "./sent-runs.js";
import type { OpenCodeMessageWithParts, OpenCodeRecord } from "./agui-source.js";
import { userTexts1 } from "./user-texts.js";
import type { Hooks, ToolDefinition, ToolResult } from "@opencode-ai/plugin";
import { buildCotalTools } from "./tools.js";
import { opencode1FailureCondition, type TurnFailure } from "./failure-condition.js";
import { opencode1Commands } from "./commands1.js";
import {
  log,
  SWAP_SETTLE_MS,
  INTAKE_SETTLE_MS,
  SESSION_RETIRED,
  verifyServerModel,
  settleWithin,
  SurfacedBatch,
} from "./plugin-seams.js";
import { pluginIo } from "./plugin-io.js";
import { opencode1Asks } from "./prompt-asks.js";
import { resolve1xSession, resolveManagedSession, persistSessionState, sessionStatePathFromEnv } from "./session-continuation.js";
import { RULES_NOT_READ, rulesMarked, settleRules1 } from "./permission-rules.js";
import { startSleepControl, persistQuitState, reasonWhenInFlight, tuiCaller } from "./sleep-gate.js";
import { opencode1BackgroundWork } from "./background-work.js";
import { sessionStatusIdle } from "./native-idle.js";
import { scrubTuiEndpoint, tuiEndpointFromEnv } from "./tui-control.js";
import { newEventHolder as buildEventHolder } from "./event-holder.js";
import { openCode1SkillSync } from "./skills.js";
import { AgentProject } from "./agent-project.js";
import { OPENCODE_UNLOADED } from "./startup.js";

export {
  SESSION_RETIRED,
  SETTLE_ABANDONED,
  WAL_REAPED,
  WAL_KEPT,
  modelRefusalSentence,
  verifyServerModel,
  settleWithin,
  SurfacedBatch,
} from "./plugin-seams.js";

/** Gives each load of the plugin the hooks of the one seat. */
const guard = globalThis as { __cotalOpencodeHooks?: (directory?: string) => Hooks };
const ERROR_RETRY_INITIAL_MS = 1_000;
const ERROR_RETRY_MAX_MS = 30_000;
const INTERRUPT_INTENT_TTL_MS = 30_000;
/** How long after an abort OpenCode may still close the project it cut the turn with (1.19.6 took at most 14 ms). */
const ABORT_SETTLE_MS = 500;
const PROJECT_CLOSED = "OpenCode closed the project during this turn.";


export async function cotalBody(directory?: string): Promise<Hooks> {
  return new CotalSeat().start(directory);
}

class CotalSeat {
  private config!: ReturnType<typeof configFromEnv>;
  /** Whether OpenCode has handed over a config with the launch's mark among its rules. */
  private rulesRead = false;
  private control!: ReturnType<typeof controlFromEnv>;
  private tuiEndpoint!: ReturnType<typeof tuiEndpointFromEnv>;
  private serverUrl!: string;
  private serverAuth!: string;
  private commands!: ReturnType<typeof opencode1Commands>;
  private agent!: MeshAgent;
  private reapRetiredWal!: (id: string, drained: boolean) => Promise<void>;
  private opencodeApi!: <T>(path: string, init?: RequestInit, timeoutMs?: number) => Promise<T>;
  private isMessageAbortedError!: (error: unknown) => boolean;
  private runErrorOf!: (error: unknown) => { message: string; code?: string | undefined };
  private asks!: ReturnType<typeof opencode1Asks>;
  private events: AguiEmitterHolder<Merged<OpenCodeRecord>> | undefined;
  private readonly deltaStreams = new Map<AguiEmitterHolder<Merged<OpenCodeRecord>>, OpenCode1DeltaStream>();
  private readonly turnEndedAt = new Map<string, string>();
  private eventLock: PrincipalLock | undefined;
  private swapChain: Promise<void> = Promise.resolve();
  private swapping = false;
  private persona: string | undefined;
  private sessionID: string | undefined;
  private busy = false;
  private driving = false;
  private lastTurnWasCommand = false;
  private primed = false;
  private briefed = false;
  private batch!: SurfacedBatch;
  private turnEndsSeen = 0;
  private errorRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private errorRetryMs = ERROR_RETRY_INITIAL_MS;
  private interruptIntent: { sessionID?: string; expires: number } | undefined;
  private stopping = false;
  private sessionStatePath!: ReturnType<typeof sessionStatePathFromEnv>;
  private bootPrompt = process.env.COTAL_OPENCODE_PROMPT?.trim() || undefined;
  private bootReady = false;
  private pendingWake: string | undefined;
  private wakeSeq = 0;
  private submittedWake: string | undefined;
  private readonly inFlight = new Set<Promise<unknown>>();
  private controlServer: ReturnType<typeof startSleepControl> | undefined;
  private quiescing = false;
  private activeNativeHooks = 0;
  private sessionReady!: Promise<string | undefined>;
  private readonly turnEnds = new Map<string, Promise<void>>();
  private skills?: ReturnType<typeof openCode1SkillSync>;
  private readonly project = new AgentProject({
    stopping: () => this.stopping,
    closed: () => this.projectClosed(),
    knock: () => this.opencodeApi("/session/status"),
    opened: () => { if (!this.errorRetryTimer && this.workPending()) void this.drive(); },
    gone: () => { log(OPENCODE_UNLOADED); void this.shutdown(1); },
  });

  async start(directory?: string): Promise<Hooks> {
    return this.run(directory);
  }

  private async run(directory?: string): Promise<Hooks> {

  // No identity → a plain `opencode`, not a launcher-spawned agent. Stay inert.
  if (!hasIdentity()) {
    log("no COTAL_NAME — not a managed session; staying off the mesh");
    return {};
  }
  if (guard.__cotalOpencodeHooks) return guard.__cotalOpencodeHooks(directory);
  this.config = configFromEnv();
  this.control = controlFromEnv();
  this.tuiEndpoint = tuiEndpointFromEnv();
  scrubTuiEndpoint();
  // Read before the agent start below is queued, so a bad value refuses with nothing started.
  const eventsArmed = eventPlaneArmed(this.config);
  // Both readers of the launch material have now read it, so the pointer is dropped: the shells and
  // tools this seat runs from here on inherit no reference to its credential or control token.
  scrubLaunchMaterial();
  this.config.connector = "opencode";
  const serverUrl = process.env.COTAL_OPENCODE_SERVER_URL?.trim();
  const serverUsername = process.env.OPENCODE_SERVER_USERNAME?.trim() || "opencode";
  const serverPassword = process.env.OPENCODE_SERVER_PASSWORD?.trim();
  if (!serverUrl || !serverPassword) throw new Error("opencode connector: missing COTAL_OPENCODE_SERVER_URL/OPENCODE_SERVER_PASSWORD");
  this.serverUrl = serverUrl;
  this.serverAuth = `Basic ${Buffer.from(`${serverUsername}:${serverPassword}`).toString("base64")}`;

  const selectedModel = process.env.COTAL_MODEL?.trim();
  const modelReady = (async () => {
    if (!selectedModel) return;
    await verifyServerModel(this.serverUrl, this.serverAuth, selectedModel);
  })();
  this.commands = opencode1Commands({
    api: <T>(path: string, init?: RequestInit, timeoutMs?: number) => this.opencodeApi<T>(path, init, timeoutMs),
    ensureSession: () => this.ensureSession(),
    running: () => (this.busy || this.batch.open ? this.sessionID : undefined),
    markInterrupt: (sessionID?: string) => this.markInterruptIntent(sessionID),
    firstTurnSystem: () => this.firstTurnSystem(),
    primed: () => { this.primed = true; },
    launch: { model: this.config.model, variant: this.config.variant },
    warn: log,
    owned: new OwnerMessages((id, run) => this.agent.reportSentRun(id, run)),
  });
  this.agent = new MeshAgent(this.config, undefined, { commands: this.commands.dispatcher });
  const { reapRetiredWal, opencodeApi, isMessageAbortedError, runErrorOf } = pluginIo({ agent: this.agent, config: this.config, serverUrl: this.serverUrl, serverAuth: this.serverAuth });
  this.reapRetiredWal = reapRetiredWal;
  this.opencodeApi = opencodeApi;
  this.isMessageAbortedError = isMessageAbortedError;
  this.runErrorOf = runErrorOf;
  this.asks = opencode1Asks({
    desk: () => this.agent.prompts,
    warn: log,
    session: () => this.sessionID,
    send: (path, init) => this.opencodeApi(path, init).then(() => true, (e: { status?: number }) => {
      if (e.status === 404) return false;
      throw e;
    }),
  });
  // OpenCode lazily loads plugins while answering /provider. Awaiting that request in this
  // plugin's initializer would deadlock the server. Return hooks first, but do not join or
  // create a session until the server has answered. This is a managed serve process: on a
  // refusal, exit it so the shim reports the failure instead of waiting for a handshake.
  const meshReady = modelReady.then(() => this.agent.start());
  void meshReady.catch((error: Error) => {
    log(error.message);
    process.exit(1);
  });
    this.swapping = false;
  if (eventsArmed) this.events = this.newEventHolder();

  const def = process.env.COTAL_AGENT_FILE?.trim() ? loadAgentFile(process.env.COTAL_AGENT_FILE.trim()) : undefined;
  this.persona = def?.persona || undefined;
  this.busy = false;
  this.driving = false;
  this.lastTurnWasCommand = false;
  this.primed = false;
  this.briefed = false;
  this.batch = new SurfacedBatch(this.agent, () => userTexts1(async () =>
    this.sessionID === undefined ? [] : this.opencodeApi<OpenCodeMessageWithParts[]>(`/session/${encodeURIComponent(this.sessionID)}/message`, undefined, 30_000)));
  this.turnEndsSeen = 0;
  this.errorRetryMs = ERROR_RETRY_INITIAL_MS;
  this.stopping = false;
  this.sessionStatePath = sessionStatePathFromEnv();
  this.bootPrompt = process.env.COTAL_OPENCODE_PROMPT?.trim() || undefined;
  this.bootReady = false;
  this.wakeSeq = 0;
  const hooks = this.wireSeat(meshReady);
  guard.__cotalOpencodeHooks = (from) => this.project.load(hooks, from);
  return guard.__cotalOpencodeHooks(directory);
  }

  private async quiesce(): Promise<void> {
      this.stopping = true;
      this.skills?.stop();
      this.commands.close();
      try {
        this.controlServer?.close();
      } catch {
        /* ignore */
      }
      // BEFORE DEPARTURE IS ATTEMPTED, so that work this seat already admitted that settles within the
      // bound is ordered ahead of the departure it announces. NOT "nothing admitted can act after it
      // said it left": the bound is the honest part, and a straggler that outlives it is not
      // cancelled, so the teardown goes on to ATTEMPT the departure publish and that straggler can
      // still finish afterwards. Attempt is the accurate word throughout: safeStatus skips the write
      // outright when the connection is already gone and swallows its failure when it is not, so this
      // publish has no deadline of its own, no result anyone reads, and a kill inside it takes it.
      // Waiting unboundedly instead is the worse of the two, because departure would go back to being
      // inferred from a dropped connection.
      // `allSettled` WAITS FOR EVERY ADMITTED CALL AND NEVER REJECTS, so the bounded wait covers all
      // of them. `Promise.all` rejects the moment ONE call does, without waiting for the others, and
      // settleWithin counts any settlement including a rejection as done, so departure would publish
      // while another call was still parked. That rejection is reachable: setStatus begins with a
      // connection assertion and this helper's own check is a read before an await, so a stop landing
      // in between produces it.
      const settled = await settleWithin(Promise.allSettled([...this.inFlight]), INTAKE_SETTLE_MS, "admitted intake at teardown");
      // The generic line above already says the work is uncancelled and may land late. This adds the
      // part specific to THIS site: the teardown stops waiting and moves on to the departure publish,
      // so a straggler here can publish or SEND around it rather than merely out of order.
      if (!settled) {
        log(
          `admitted work outlived the ${INTAKE_SETTLE_MS}ms intake bound: the teardown stops waiting and ` +
            `ATTEMPTS the departure publish next, which is best effort and may not land; that work is ` +
            `NOT cancelled either, so it may still publish or send afterwards`,
        );
        // AND THE ATTEMPT HAS TO BE ABLE TO RUN, which is a second thing from having stopped waiting.
        // Presence writes are serialized agent-side, so departure would queue behind exactly the write
        // this bound just abandoned: the wait ends, the publish does not happen, and the bound buys
        // nothing. Releasing the chain here is what makes the line above true. It is deliberately
        // inside this branch, because on the settled path the chain is already drained and departure
        // must keep its ordering behind every write that DID land.
        this.agent.abandonPresenceWrites();
      }
      await this.safeStatus("offline");
      // The final session-state write: `status: "quit"`; the shared shape is sleep-gate.ts.
      persistQuitState(this.sessionStatePath, this.sessionID, log);
      await settleWithin(this.swapChain, SWAP_SETTLE_MS, "swap chain at teardown");
      await settleWithin(this.closeHolder(this.events), SWAP_SETTLE_MS, "event holder at teardown");
      await this.releaseEventLock();
      this.clearErrorRetry(true);
      await this.agent.stop();
    }

  private async shutdown(code = 0): Promise<void> {
      try {
        await this.quiesce();
      } finally {
        process.exit(code);
      }
    }

  private pendingForWake(): number {
      return this.agent.pendingWake(); // mode-and-channel-aware: excludes held dnd/quiet ambient
    }

  private clearErrorRetry(resetDelay = false): void {
      if (this.errorRetryTimer) clearTimeout(this.errorRetryTimer);
      this.errorRetryTimer = undefined;
      if (resetDelay) this.errorRetryMs = ERROR_RETRY_INITIAL_MS;
    }

  private markInterruptIntent(sessionID?: string): void {
      if (!this.busy && !this.batch.open) return;
      this.interruptIntent = { sessionID, expires: Date.now() + INTERRUPT_INTENT_TTL_MS };
    }

  private clearInterruptIntent(): void {
      this.interruptIntent = undefined;
    }

  private consumeInterruptIntent(sessionID?: string): boolean {
      const intent = this.interruptIntent;
      this.interruptIntent = undefined;
      if (!intent || Date.now() > intent.expires) return false;
      return !intent.sessionID || !this.sessionID || intent.sessionID === this.sessionID;
    }

  private scheduleErrorRetry(): void {
      if (this.errorRetryTimer || !this.workPending()) return;
      const delay = this.errorRetryMs;
      this.errorRetryMs = Math.min(this.errorRetryMs * 2, ERROR_RETRY_MAX_MS);
      this.errorRetryTimer = setTimeout(() => {
        this.errorRetryTimer = undefined;
        if (!this.busy && this.workPending()) void this.drive();
      }, delay);
      this.errorRetryTimer.unref?.();
    }

  private eventsFor(id: string | undefined): AguiEmitterHolder<Merged<OpenCodeRecord>> | undefined {
      const holder = this.events;
      if (holder === undefined || id === undefined) return undefined;
      return holder.path === undefined || holder.path === id ? holder : undefined;
    }

  private adoptSession(id: string, reason: string): void {
      if (this.sessionID === id) return;
      if (!this.stopping) persistSessionState(this.sessionStatePath, id, "running");
      const previous = this.sessionID;
      // OpenCode has built its agents once it holds a session.
      if (!previous && !this.rulesRead && rulesMarked()) log(RULES_NOT_READ);
      this.sessionID = id;
      this.agent.setContextId(id);
      this.busy = false;
      this.end = undefined;
      this.driving = false;
      this.primed = false;
      this.briefed = false;
      this.batch.abandon();
      this.clearInterruptIntent();
      this.clearErrorRetry(true);
      if (previous) {
        log(`adopted opencode session ${id} after ${reason}; mesh identity unchanged`);
        if (this.workPending()) void this.drive();
      }
    }

  private async ensureSession(): Promise<string | undefined> {
      return this.sessionID ?? (await this.sessionReady);
    }

  private async drive(): Promise<void> {
      // THE REFUSALS LIVE HERE, at the one place this connector submits a turn, rather than at each
      // caller.
      //
      // Two of them are about WHEN rather than who, and the earlier version of this line named the
      // callers instead and so missed one. `swapping` refuses mid-cutover, because a turn started
      // then runs against a session whose replacement holder is not installed. `stopping` refuses
      // once teardown has begun: the swap's own deferred drive fires after its cutover completes,
      // which can be while `quiesce` is still joining the chain, so a stop that carefully drained the
      // old work would start NEW work behind its own back, after presence had already gone offline.
      // Listing which callers are covered is what let that through; the condition is the state, so a
      // caller that reaches this line is refused by it. A prompt submitted natively in the host does
      // not route through `drive` at all; the fence note on the hook table below covers that path.
      // A refusal holds nothing: a pending wake stays in `pendingWake`, and the next turn end or wake
      // drives it.
      if (this.held() || this.driving || this.busy) return;
      if (this.skills) {
        await this.skills.settle();
        if (this.held() || this.driving || this.busy) return;
      }
      // THE BOOT TURN GOES FIRST AND IS RETRIED HERE. While it is pending, other work waits; once its
      // preconditions are met, whichever wake reaches this line carries it, so one early return no
      // longer decides whether the operator's prompt is ever submitted. "Other work" is not only an
      // inbox batch: a focus @mention is a nudge with no inbox entry behind it, and it waits in
      // `pendingWake` rather than in this call.
      //
      // READ, NOT TAKEN. The slot keeps the wake until a submission carrying it lands, so every return
      // and the catch below leave it pending with nothing to put back. The generation is read with it
      // so the clear after the submission can tell a wake that arrived meanwhile from this one.
      const carried = this.pendingWake;
      const carriedSeq = this.wakeSeq;
      // THE BOOT TEXT IS CARRIED WHENEVER THE BOOT IS PENDING, WITH OR WITHOUT A WAKE PENDING, and the
      // "with" is the whole correction. This line once read `carried === undefined && bootPending()`,
      // so a call holding a nudge took no boot text, fell into the branch below, and parked the nudge
      // straight back. Nothing could then empty the slot: emptying it takes a submission, a submission
      // takes `bootPrompt` cleared, and clearing it takes the boot submission this branch had just
      // refused. A focus @mention landing while the boot task was parked at session creation therefore
      // starved the boot prompt, the wake itself, and every later connector-submitted turn including a
      // directed DM, silently and for the life of the process. Reproduced live against this plugin
      // before it was changed: the seat stayed online, nothing was logged, and the operator's own
      // spawn prompt was never submitted.
      const boot = this.bootPending() ? this.bootPrompt : undefined;
      // The boot text EXISTS but is not ready yet (no session, or the mesh link is still coming up), so
      // there is nothing to compose with. The boot task's own drive reaches this line once the
      // preconditions are met, and a pending wake waits in its slot until then.
      if (this.bootPrompt !== undefined && boot === undefined) return;
      return this.driveRest(boot, carried, carriedSeq);
    }

  private async driveRest(boot: string | undefined, carried: string | undefined, carriedSeq: number): Promise<void> {
      if (this.takeCommandTurn(boot, carried)) return this.driveCommand();
      this.driving = true;
      // The turns this submission carries under a claim, released if it fails.
      let turnIds: string[] = [];
      try {
        const id = await this.ensureSession();
        if (!id) return; // no visible session yet, retry on the next event/wake
        // COMPOSED, NOT CHOSEN BETWEEN, and that is what lets a wake arrive at ANY point relative to
        // the boot. The floor says the operator's prompt is the first turn this connector submits; a
        // wake says nothing more than "go and look", and its body is recovered by the pull it triggers
        // rather than carried here. Two claims that do not compete, so one turn answers both and
        // neither has to wait for the other. Choosing one and re-parking the other is the deadlock.
        const text = boot !== undefined && carried !== undefined ? `${boot}\n\n${carried}` : (boot ?? carried);
        // A role request is shown only once its take is recorded (SPEC §8.1), so only a turn that
        // carries the inbox takes one, and the recheck below covers this await too.
        const shown = text ? { items: [], held: new Set<string>() } : await this.batch.showable(() => this.held());
        // RECHECKED AFTER THE AWAIT, because the guard above is a read and this is a resume. Session
        // creation is a server round trip, so a drive admitted while the seat was running can park
        // here and come back after `quiesce` has set `stopping` and published departure. Submitting
        // then is the defect this change exists to stop, arriving through the one door that was
        // already past the check rather than through a door that was never guarded. A reviewer
        // reproduced it live by holding POST /session and disposing while a real DM was parked here.
        // Nothing has been consumed at this point: a take acks nothing and nothing is surfaced, so
        // returning leaves the batch in the inbox for a later wake IN THIS PROCESS. That is the whole
        // of the promise. A batch still held when the seat tears down does not survive the process:
        // measured, by restarting the identity on a fresh uid and then on the same one and finding the
        // message was owed to neither. Durability across a stop is a delivery question, not this one.
        if (this.held()) return;
        if (!shown) return this.scheduleErrorRetry();
        const { items, held } = shown;
        const parts: { type: "text"; text: string }[] = [];
        let ids: string[] = [];
        // Run turns ride the same composed submission; their ids commit as surfaced only once the
        // submission lands below (two-phase — a failed submit re-surfaces them, never a lie).
        const turnPeek = this.agent.peekPendingTurns();
        if (text) {
          parts.push({ type: "text", text });
        } else {
          if (items.length === 0 && !turnPeek) return;
          if (items.length > 0) {
            ids = items.map((i) => i.recvKey);
            const inj = formatUnheld(items, held);
            if (inj) parts.push({ type: "text", text: inj });
          }
        }
        // NOT marked consumed here. Setting the flag before the submission meant a throw below cost
        // the briefing permanently, on this turn and every later one.
        const brief = this.briefed ? undefined : this.agent.channelBriefing();
        if (brief) parts.unshift({ type: "text", text: brief });
        if (parts.length === 0 && !turnPeek) return;
        // persona once, as system (no --append-system-prompt), with the shared briefing after it —
        // gated on a persona or standing guidance so we never replace OpenCode's default system otherwise. The model an owner switched
        // to rides every prompt, since 1.x has no route that sets a session's model.
        const body = { parts, ...this.commands.promptModel(), system: this.firstTurnSystem() };
        // The surface opens the batch, which arms the turn end BEFORE the await: a turn-end signal can
        // land before the server request resolves, and completeTurn bails unless armed — arming after
        // would drop it and wedge the agent.
        if (!this.batch.surface(ids)) return; // at the in-flight ceiling: the batch stays queued for a later turn
        // The turns' permit, after the last gate and right before the send with no await between: a
        // once task another dispatch already took is left out, and a submission left with nothing to
        // say is not sent.
        if (turnPeek && this.agent.claimTurns(turnPeek.goalIds)) {
          turnIds = turnPeek.goalIds;
          parts.push({ type: "text", text: turnPeek.text });
        }
        if (!text && ids.length === 0 && turnIds.length === 0) { this.batch.abandon(); return; }
        this.busy = true;
        const endsAtSend = this.turnEndsSeen;
        await this.opencodeApi(`/session/${encodeURIComponent(id)}/prompt_async`, { method: "POST", body: JSON.stringify(body) }, 10_000);
        // A turn that ended before this answer may be the once task's own turn, already over, or one
        // the host ran meanwhile, and nothing here tells which; a session replaced meanwhile (`/new`)
        // hides the old one's end. Either way the task is sealed and reported rather than confirmed,
        // so a later turn's end cannot yield it.
        if (turnIds.length && (this.turnEndsSeen !== endsAtSend || this.sessionID !== id)) this.agent.releaseTurns(turnIds);
        // The submission landed with the run turns in its prompt — they are surfaced.
        if (turnIds.length) this.agent.commitSurfacedTurns(turnIds);
        // WHAT THIS TURN CARRIED, so the `session.error` arm can re-arm it if this turn fails instead
        // of finishing. `undefined` when no wake rode this submission.
        this.submittedWake = carried;
        if (boot !== undefined) this.bootPrompt = undefined;
        // THE ONLY WRITE `drive` MAKES TO THE WAKE SLOT, and it sits after the submission landed, so
        // every other exit leaves the wake pending for the next drive.
        //
        // GENERATION-CHECKED, because this clear sits AFTER an await. The value was read before that
        // await; while it was outstanding the `mention-wake` handler can have written a NEW wake here.
        // Clearing on the strength of what THIS call read would then discard a wake that was never
        // submitted, which is a lost update across an await.
        //
        // BY GENERATION, NOT BY VALUE, and that distinction is load-bearing rather than fastidious:
        // two @mentions from the same sender produce a byte-identical nudge, so a value comparison
        // would say "already submitted" about the later wake in precisely the case this guards.
        //
        // ONE SLOT IS DELIBERATE, NOT AN OVERSIGHT. A wake is not content: an @mention in focus is
        // acked at ingest, and where the channel permits replay it stays recallable, so any single
        // wake that fires makes the seat pull its inbox and recover the messages that channel will
        // give back. Collapsing several wakes into one therefore loses nothing a seat could otherwise
        // have observed, while erasing the LAST one loses the pull entirely. The
        // invariant is that at least one wake survives to fire, which this predicate gives; a queue
        // would preserve duplicates of an identical hint and buy nothing.
        if (carried !== undefined && this.wakeSeq === carriedSeq) this.pendingWake = undefined;
        this.briefed = true;
        this.primed = true;
      } catch (e) {
        // First, before any retry is scheduled: a once task in a submission that failed after it may
        // have reached the server is sealed and reported, never sent again.
        this.agent.releaseTurns(turnIds);
        this.busy = false;
        this.batch.abandon();
        // NOTHING TO PUT BACK. A failed submission did not land, so the wake it carried, and any wake
        // that arrived while it was in flight, is still in `pendingWake`, and `workPending()` gives the
        // retry below something to carry.
        log(`drive failed: ${(e as Error).message}`);
        this.scheduleErrorRetry();
      } finally {
        this.driving = false;
        // Messages went first after a command turn, and a command still waits when they sent nothing.
        if (boot === undefined && !this.busy && this.agent.queuedCommands > 0) void this.drive();
      }

    }

  private takeCommandTurn(boot: string | undefined, carried: string | undefined): boolean {
      if (boot !== undefined || this.agent.queuedCommands === 0) return false;
      const messagesFirst = this.lastTurnWasCommand && (carried !== undefined || this.pendingForWake() > 0);
      this.lastTurnWasCommand = false;
      return !messagesFirst;
    }

  private async driveCommand(): Promise<void> {
      if (!this.batch.surface([])) return;
      this.busy = true;
      const endsAtSend = this.turnEndsSeen;
      if ((await this.agent.dispatchNextCommand()) === "dispatched") {
        this.lastTurnWasCommand = true;
        return;
      }
      // A turn end seen meanwhile, such as the session error OpenCode publishes with a refusal, has
      // already released the session, and a turn started after it may hold it now.
      if (this.turnEndsSeen === endsAtSend) {
        this.busy = false;
        this.batch.abandon();
      }
      if (!this.busy && this.workPending()) void this.drive();
    }

  private async turnEnded(session: string | undefined, close: Promise<void> | undefined): Promise<void> {
      if (!close) return;
      if (session === undefined) return close; // a session-less error names no session for a prompt to wait on
      // Every turn end still settling, not the latest alone: one turn can end twice, by its error and
      // by the idle that follows, and the later read can answer first, so the new barrier chains on
      // the one held and removes itself only while it is still the entry.
      const settled = Promise.all([this.turnEnds.get(session), close]).then(() => undefined);
      const barrier = settled.finally(() => {
        if (this.turnEnds.get(session) === barrier) this.turnEnds.delete(session);
      });
      this.turnEnds.set(session, barrier);
      await barrier;
    }

  private async injectIntoPrompt(output: { parts?: unknown[] }): Promise<void> {
      if (this.driving) return; // drive() is submitting the batch itself; an open batch is refused by `inject`
      const textPart = output.parts?.find(
        (p): p is { type: "text"; text: string } =>
          typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string",
      );
      if (!textPart) return;
      if (this.batch.open) return;
      const shown = await this.batch.showable(() => this.driving || this.batch.open);
      if (this.driving || !shown) return;
      const prefix = this.batch.inject(shown);
      if (prefix === undefined) return;
      textPart.text = `${prefix}\n\n${textPart.text}`;
      if (this.batch.open) this.busy = true; // it carried inbox keys, which this turn's end acks
    }

  private completeTurn(): void {
      if (!this.busy && !this.batch.open) return; // stray/duplicate idle — no turn to close
      this.busy = false;
      if (this.batch.open) this.batch.ack(); // our driven turn: ack the surfaced batch (the sole ack site)
      this.submittedWake = undefined; // The delivered wake need not be re-armed.
      this.clearInterruptIntent();
      this.clearErrorRetry(true);
      if (this.workPending()) void this.drive();
    }
  private firstTurnSystem(): string | undefined { return !this.primed && (this.persona || this.config.guidance) ? [this.persona, briefing(this.config, "opencode")].filter(Boolean).join("\n\n") : undefined; }

  private noteTurnEnd(): void {
      this.turnEndsSeen += 1;
    }

  private noteTurnStart(id: string): void {
      this.end?.settle?.();
      this.commands.turnStarted(id);
      this.agent.noteActivity();
      this.busy = true;
      this.retrying = false;
      this.end = undefined;
    }

  private async track<T>(work: Promise<T>): Promise<T> {
      this.inFlight.add(work);
      try {
        return await work;
      } finally {
        this.inFlight.delete(work);
      }
    }

  /** Why the turn that just ended failed, for whichever `idle` is written for that end. */
  private failedTurn: string | undefined;
  private async safeStatus(status: PresenceStatus, activity?: string): Promise<void> {
      if (status === "working") this.failedTurn = undefined;
      try {
        const write = this.agent.setStatus(status, activity, status === "idle" ? this.failedTurn : undefined);
        // Without a connection the agent keeps the status and the end of the turn, and nothing here waits for it.
        if (this.agent.connected) await this.track(write);
        else write.catch(() => {});
      } catch {
        /* presence is best-effort — never throw into opencode */
      }
    }

  private async showIdle(): Promise<void> {
      try {
        if (this.agent.connected) await this.track(this.agent.resetStatus("idle"));
      } catch {
        /* best-effort, as safeStatus */
      }
    }

  private async safeCondition(condition: PresenceCondition): Promise<void> {
      try {
        if (this.agent.connected) await this.track(this.agent.setCondition(condition));
      } catch {
        /* best-effort, as safeStatus */
      }
    }

  private phaseClosed(): boolean { return this.stopping || this.swapping || this.quiescing || this.agent.quiesced; }

  /** No prompt of the connector's own may start. A closed project holds only those; OpenCode opens it for a person's prompt. */
  private held(): boolean { return this.phaseClosed() || this.project.closed; }

  private bootPending(): boolean { return this.bootReady && this.bootPrompt !== undefined; }

  private workPending(): boolean { return this.bootPending() || this.pendingWake !== undefined || this.pendingForWake() > 0 || this.agent.queuedCommands > 0; }

  private ours(id?: string): boolean {
      if (!id) return !this.sessionID; // a session-less event counts as ours only before we've adopted one
      if (!this.sessionID) this.adoptSession(id, "first event");
      return id === this.sessionID;
    }
  private intakeHooks(): Partial<Hooks> {
    return {
    // OpenCode calls this for each location, before it builds the agents there from the config.
    config: async (config) => {
      if (settleRules1(config)) this.rulesRead = true;
    },
    event: async ({ event }) => {
      if (await this.presenceEvent(event)) return;
      switch (event.type) {
        case "session.created": {
          // Adopt every top-level session created in this OpenCode process. That makes `/new` a
          // Cotal-aware context reset: same mesh identity, new OpenCode context/session id.
          if (event.properties.info.parentID) break;
          const created = event.properties.info.id;
          // Serialize swaps so two sessions cannot adopt the same holder. Retirement awaits the
          // preceding holder, even if its own start is still pending.
          const swap = this.swapChain.then(() => this.swapToSession(created));
          // The chain carries the SUCCESSFUL tail only: a rejected swap is absorbed so the next one
          // still runs, while this invocation still sees its own failure.
          this.swapChain = swap.catch(() => undefined);
          await swap;
          break;
        }
        case "session.idle": {
          const idleSession = event.properties.sessionID;
          if (!this.ours(idleSession)) return;
          if (this.end !== undefined && this.end.how !== "settling") return; // the end reported ahead of it settles this turn
          // OpenCode starts every attempt with `busy`, so nothing finished a turn that ends while it waits for the next one.
          if (this.retrying) return this.turnError(idleSession, undefined, true);
          const end = (this.end = { how: "settling" });
          this.noteTurnEnd();
          this.asks.turnEnded();
          // Order matters and is not stylistic: flush the turn's records FIRST, then close the run.
          // Both land on the holder's chain in the order they were enqueued, so closing first would
          // terminate a run the records that follow still belong to.
          this.eventsFor(this.sessionID)?.flush(this.sessionID);
          // The close's position read is awaited BEFORE the next turn is admitted, on every path
          // that admits one: this arm for the driven turn, and the prompt hook for a native one.
          // The position is the session's messages over HTTP, and a next prompt that lands before
          // that read answers puts the terminal after the next turn's records, which closes that
          // turn with it: a failed turn closed as a finish and its successor as the error.
          await this.turnEnded(idleSession, this.eventsFor(this.sessionID)?.closeRun(Date.now()));
          await this.safeStatus("idle");
          if (this.end === end) this.end = undefined;
          this.completeTurn(); // the sole turn-end site: ack-on-surface + drive the next batch
          break;
        }
        case "session.status": {
          if (!this.ours(event.properties.sessionID)) return;
          const s = event.properties.status;
          if (s.type === "busy") {
            this.noteTurnStart(event.properties.sessionID);
            await this.safeStatus("working");
          } else if (s.type === "idle") {
            // This only shows session state. session.idle and session.error settle the turn.
            if (this.end?.how !== "cut") this.noteTurnEnd();
            await this.showIdle();
          } else if (s.type === "retry") {
            this.retrying = true;
            await this.safeStatus("working", "retrying");
          }
          break;
        }
        case "session.error":
          // session.error's sessionID is OPTIONAL; skip only a DIFFERENT session's error — a
          // session-less one (id undefined) during an in-flight turn must still close it, else
          // `busy` stays stuck and every later push is buffered behind a turn that already failed.
          if (event.properties.sessionID && !this.ours(event.properties.sessionID)) return;
          await this.turnError(event.properties.sessionID, event.properties.error);
          break;
        default:
          await this.tailEvent(event);
      }
    },

    // The turn of a command the agent endpoint started is about to start.
    "command.execute.before": async (input) => {
      if (this.phaseClosed() && this.ours(input.sessionID)) throw new Error("opencode is asleep");
      this.activeNativeHooks++;
      try { this.commands.starting(input.sessionID, input.command); }
      finally { this.activeNativeHooks--; }
    },

    "tool.execute.before": async (input, output) => {
      this.asks.toolStarted(input.callID, { name: input.tool, input: () => output.args }, input.sessionID);
      if (!this.ours(input.sessionID)) return;
      this.agent.noteActivity();
      await this.safeStatus("working", input.tool);
    },
    };
  }

  /** How OpenCode ended the turn that is open here, until the seat has settled that end. `settle` ends a stopped turn now
   *  instead of after its wait. After a `cut` one it stays until the next turn starts, because OpenCode can report that end
   *  once more after it has loaded the plugin again. */
  private end: { readonly how: "settling" | "stop" | "abort" | "cut"; readonly settle?: () => void } | undefined;

  /** OpenCode waits before it tries the turn's request again. */
  private retrying = false;

  /** The turn's end by `session.error`, or by an idle that finished nothing. */
  private async turnError(session: string | undefined, error: unknown, aborted = this.isMessageAbortedError(error)): Promise<void> {
    if (aborted && this.end?.how === "cut") return;
    this.noteTurnEnd();
    this.asks.turnEnded();
    if (!this.busy && !this.batch.open) return; // no turn to fail — stray error
    // WHICH `session.error`s ARE FAILED TURNS. Every error that reaches this line ended a turn before it
    // finished, and its batch stays un-acked so it can retry. The ONE exception is a person pressing Stop,
    // which OpenCode delivers as this same bus event: `MessageAbortedError`, in some clients corroborated
    // by the TUI's own `session.interrupt` command. That is a turn someone ENDED, not one that failed, and
    // it closes as a finish.
    //
    // `announced` IS COMPUTED ONCE: it consumes a one-shot intent, so a second read would be a different
    // answer.
    const announced = this.consumeInterruptIntent(session);
    if (aborted || announced) return this.turnStopped(announced);
    const end = (this.end = { how: "settling" });
    await this.turnFailed(opencode1FailureCondition(error), this.runErrorOf(error));
    if (this.end === end) this.end = undefined;
  }

  /** OpenCode closed the agent's project. A turn still open was cut with it, which is a failed turn and nobody's Stop. */
  private projectClosed(): void {
    if ((!this.busy && !this.batch.open) || (this.end !== undefined && this.end.how !== "abort")) return;
    this.noteTurnEnd();
    this.asks.turnEnded();
    const failed = (e: Error): void => log(`settling the cut turn failed: ${e.message}`);
    if (this.consumeInterruptIntent()) return void this.turnStopped(true).catch(failed);
    const abort = this.end;
    this.end = { how: "cut" };
    abort?.settle?.(); // this only ends its wait: the turn is settled below, as cut
    // OpenCode named no error for this end, so neither does the seat.
    void this.turnFailed({ ...opencode1FailureCondition(undefined), message: PROJECT_CLOSED }, { message: PROJECT_CLOSED }).catch(failed);
  }

  /** A person stopped the turn: its run closes with no outcome, which says it ended and does not claim it succeeded, and its
   *  batch counts as dismissed. OpenCode reports a turn it cut with the project in the same words, right before it closes the
   *  project, so a stop nobody announced waits that long for the close. A turn that starts proves that the project stayed
   *  open: it settles the stop first, all at once, so that nothing of the stopped turn reaches the new one. */
  private async turnStopped(announced: boolean): Promise<void> {
    const events = this.eventsFor(this.sessionID);
    events?.flush(this.sessionID);
    // The run ends where the session ends now. A turn that starts during the wait writes after it.
    const at = events?.sourceEnd();
    const read = at?.catch(() => undefined);
    let idle: Promise<void> | undefined;
    await this.turnEnded(this.sessionID, new Promise<void>((resolve) => {
      const settle = (): void => {
        resolve();
        if (this.end !== end) return;
        this.end = undefined;
        void events?.closeRun(Date.now(), undefined, at);
        this.busy = false;
        if (this.batch.open) this.batch.ack();
        this.submittedWake = undefined; // dismissed the same way as the batch it rode with, not re-armed
        this.clearErrorRetry(true);
        this.failedTurn = undefined;
        idle = this.safeStatus("idle");
      };
      const end = (this.end = { how: announced ? "stop" : "abort", settle });
      setTimeout(() => void Promise.resolve(read).then(settle), announced ? 0 : ABORT_SETTLE_MS);
    }));
    // The stop ended the turn, and the `session.idle` after it finds no turn to close, so drive what
    // arrived during it here.
    await idle;
    if (idle && this.workPending()) void this.drive();
  }

  private async turnFailed(failure: TurnFailure, error: { message: string; code?: string | undefined }): Promise<void> {
    // A failed turn says why before it reads idle. The next turn's `working` clears it
    // (connector-core). OpenCode reports the session idle right after the error, and that arm runs
    // while this one waits below, so the reason is written and noted first.
    this.failedTurn = failure.message;
    void this.safeCondition(failure);
    // Main made holders session-scoped across swaps. Select the current session's holder here,
    // then keep this branch's one-predicate RUN_ERROR mapping on that holder.
    const eventHolder = this.eventsFor(this.sessionID);
    // Order matters and is not stylistic: flush the turn's records FIRST, then close the run,
    // or the closing frame terminates a run the records that follow still belong to.
    eventHolder?.flush(this.sessionID);
    // A failed turn still ENDED, so the run is closed rather than left open for the next one to
    // be refused against. It closes with `RUN_ERROR`, so a reader can tell it from a turn that
    // finished. `RUN_ERROR` closes a run by itself, so no second terminal follows it.
    // Awaited for its position read, as the idle arm does, before the next turn is admitted.
    await this.turnEnded(this.sessionID, eventHolder?.closeRun(Date.now(), error));
    this.busy = false;
    if (this.batch.open) {
      this.batch.abandon(); // failed turn: leave inbox unacked so the batch can retry on a later safe turn
      // Re-arm the wake: a landed submission clears `pendingWake`, so a turn that
      // then fails would leave `workPending()` false and the retry below a no-op, unlike a
      // submission that never lands, which leaves the wake pending. Only into an empty slot:
      // a wake that arrived during the turn is already pending and is not overwritten.
      if (this.submittedWake !== undefined && this.pendingWake === undefined) {
        this.pendingWake = this.submittedWake;
        this.wakeSeq += 1;
      }
      this.submittedWake = undefined;
    }
    await this.safeStatus("idle");
    this.scheduleErrorRetry();
  }

  private async swapToSession(created: string): Promise<void> {
    this.swapping = true;
    try {
      // The id is adopted here, ahead of the drain, so status and prompt work follow the new
      // session at once. It is deliberately NOT paired with the holder install below, and does
      // not need to be: the event plane routes on the holder's OWN binding, so an event landing
      // in this window reaches a holder only if that holder is already bound to its thread.
      // Ordering these two flips against each other was the earlier attempt; it only ever moved
      // the gap, because two variables cannot be made one by sequencing them.
      this.adoptSession(created, "top-level session create");
      const previous = this.events;
      if (previous && previous.path !== undefined && previous.path !== created) {
        // DRAIN, THEN SWAP. Flush first so the session being left publishes what it settled,
        // then close its open run: an observer that never sees the close holds a run that never
        // ends, and the plane's rule is that a divergence is on the wire rather than silent.
        //
        // THE AWAIT IS THE ORDERING AND IS NOT A STYLE CHOICE. The two calls above land on the
        // OLD holder's chain and the new session's frames go out on a DIFFERENT one, so without
        // a settled point between them the new session's first frame can reach the subject
        // before the old session's close.
        // Symmetric with the adoption line above, and load-bearing rather than decorative: a
        // retirement that never happens is otherwise invisible, because a dropped holder has no
        // frames left to publish and its open handle looks identical to a cleanly retired one.
        previous.flush(previous.path);
        previous.closeRun(Date.now());
        const drained = await settleWithin(previous.settled(), SWAP_SETTLE_MS, `drain of ${previous.path}`);
        // AFTER the settle, never before it. Logged before, this line reports that the retire
        // path was ENTERED, and a cell keyed on it stays green even if the drain never finishes.
        log(`${SESSION_RETIRED} ${previous.path} superseded by ${created}; ${drained ? "drained before release" : "ABANDONED UNDRAINED"}`);
        // Release the outgoing holder rather than only dropping its reference. Overwriting
        // `events` below makes this holder unreachable through `eventsFor`, which is not the
        // same as making it inert: it is still reachable from this scope and from any work
        // already on its chain, and a late pump would re-create the very log the next line may
        // remove. `close` refuses that synchronously and then joins what was queued; it
        // releases no durable state, because the log's lifetime and the lock's are not the
        // holder's to decide. Bounded like every other join here, for the same reason.
        const retired = previous.path;
        await settleWithin(this.closeHolder(previous), SWAP_SETTLE_MS, `release of ${retired}`);
        // The lifetime is stated on the reaper, not decided here: this hands over what only the
        // swap knows, which is whether the drain settled or spent its bound.
        await this.reapRetiredWal(retired, drained);
        this.events = this.newEventHolder();
      }
      // Adopt READS FROM HERE. A resumed session must not republish its history, and the
      // source's fresh adopt returns the position of the end for exactly that reason.
      this.eventsFor(created)?.adopt(created);
    } finally {
      this.swapping = false;
    }
    // THE DEFERRED DRIVE, and it is outside the `finally` on purpose. The cutover waiter is
    // complete at this line: the predecessor either drained or spent the bound, the
    // replacement holder is installed and bound, and `swapping` is already clear, so this
    // turn is allowed to start and produces records the holder publishes rather than records
    // it adopted past. Drained is not guaranteed, only waited for: a predecessor that
    // outlived the bound is released undrained and this line still runs.
    if (this.workPending()) void this.drive();
  }

  private wireSeat(meshReady: Promise<unknown>): Hooks {
    const seat = this;
  // A once seat that must end itself, because its task's handoff could not be reported, leaves
  // through the same teardown as every other stop.
  registerOnceExit(() => void this.shutdown(1));
  this.quiescing = false;
  this.activeNativeHooks = 0;
  if (this.control) {
    this.controlServer = startSleepControl(this.agent, this.control, {
      statePath: this.sessionStatePath,
      stopping: () => this.stopping,
      shutdown: () => void this.shutdown(),
      seat: {
        sessionId: () => this.sessionID,
        inFlight: () => reasonWhenInFlight(this.agent, { turnOrBatch: this.busy || this.batch.open, submitting: this.driving, bootPending: this.bootPending(), nativeHook: this.activeNativeHooks > 0 }),
        nativeHook: () => this.activeNativeHooks > 0,
        confirmIdle: async (id) => sessionStatusIdle(await this.opencodeApi<unknown>("/session/status"), id),
        background: (id) => opencode1BackgroundWork((path) => this.opencodeApi<unknown>(path), id),
        tui: tuiCaller(this.tuiEndpoint),
        quiescing: { get value(): boolean { return seat.quiescing; }, set value(v: boolean) { seat.quiescing = v; } },
      },
      wake: () => { if (this.workPending()) void this.drive(); },
    });
  }
    this.sessionReady = resolveManagedSession({
    meshReady: meshReady,
    aborted: () => this.stopping,
    resolve: () => resolve1xSession(
      this.opencodeApi as <T>(path: string, init?: RequestInit, timeoutMs?: number) => Promise<T>,
      `cotal:${this.config.space}:${this.config.name}`,
    ),
    adopt: (session: { id?: string; reason?: string }) => {
      this.adoptSession(session.id!, session.reason ?? "boot");
    },
    sessionReady: () => this.sessionID,
    statePath: this.sessionStatePath,
    log,
    fail: (reason: string) => { log(`session resolution failed: ${reason}`); if (!this.stopping) void this.shutdown(1); },
  })();

    void (async () => {
    if (this.bootPrompt === undefined) return;
    const id = await this.sessionReady;
    while (!this.stopping && !this.agent.connected) await new Promise((r) => setTimeout(r, 100).unref?.());
    if (this.stopping || this.bootPrompt === undefined) return;
    if (!id) {
      log("initial prompt not submitted — this session was never created");
      this.bootPrompt = undefined; // release the floor: nothing can carry it, so nothing may wait on it
      return;
    }
    // This task only opens the gate. `drive` carries the text and
    // clears it, so a return here costs a retry rather than the prompt.
    this.bootReady = true;
    await this.drive();
  })();

  // Inbound mesh → drive (never interrupt a running turn — matches Claude). A directed message
  // (DM / anycast / @mention) drives when idle; ambient channel chatter drives only in `open` while
  // idle (dnd/focus hold it for the next turn), and receive-time pull-only ambient never drives
  // (a quiet @mention remains automatic). `muted` ambient never reaches here
  // (ack-dropped at ingest); in `focus`, ambient/@mentions never reach "incoming" either.
  this.agent.on("incoming", (item: InboxItem) => {
    if (this.busy) return; // buffer; chat.message or completeTurn drives at the next safe boundary
    const automatic = this.agent.inboxScope(item.recvKey) === "automatic";
    const directed = item.kind !== "channel" || item.mentionsMe;
    if (automatic && (directed || this.agent.attention === "open")) void this.drive();
  });
  this.agent.on("mention-wake", (item: InboxItem) => {
    // Focus: the @mention body was acked-and-dropped at ingest — wake a turn to PULL it (recall).
    //
    // RECORDED FIRST AND UNCONDITIONALLY, whatever state the seat is in. The handler above may
    // return on `busy` because an `incoming` body is BUFFERED: it sits in the inbox and the next
    // drive peeks it, so declining to drive now defers the work. This wake has nothing behind it:
    // the body was acked and dropped at ingest, so the nudge is the only copy this process will ever
    // hold, and not recording it does not defer it, it destroys it. `completeTurn` would then see
    // `pendingForWake() === 0` and no pending wake, so no later drive carries it and the seat is
    // never told to look. Written here, the wake is held whether or not the drive below can run: a
    // refused or failed drive leaves it pending and the next turn end drives it.
    this.pendingWake = `📨 You were mentioned by ${fmtFrom(item)} on #${fmtChannel(item.channel)} — read it with cotal_inbox.`;
    this.wakeSeq += 1;
    void this.drive();
  });
  this.agent.on("wake", () => {
    if (!this.busy) void this.drive();
  });
  this.agent.on("command", () => void this.drive());

    // The fence wraps the INTAKE hooks (event, permission, chat.message, ...) whose OpenCode
    // signatures all resolve `Promise<void>`, so `Partial<Hooks>` maps onto it through a widened
    // entry type: the object it returns keeps the same keys, each answered or skipped on a stop.
    const fence = (intake: Partial<Hooks>): Partial<Hooks> =>
    Object.fromEntries(
      Object.entries(intake).map(([name, hook]) => [
        name,
        async (...args: unknown[]): Promise<unknown> => (this.stopping ? undefined : await (hook as (...a: unknown[]) => Promise<unknown>)(...args)),
      ]),
    ) as Partial<Hooks>;

    const fenceTools = (tools: Record<string, ToolDefinition>): Record<string, ToolDefinition> =>
    Object.fromEntries(
      Object.entries(tools).map(([name, def]) => [
        name,
        {
          ...def,
          // `execute` returns OpenCode's ToolResult (a string or a structured body), never a bare
          // string: the refusal branch returns a string and the passthrough keeps the tool's own
          // shape, both valid ToolResults.
          execute: async (...args: Parameters<ToolDefinition["execute"]>): Promise<ToolResult> =>
            this.stopping ? `⚠ ${name} was not run: this seat is shutting down` : await this.track(def.execute(...args)),
        },
      ]),
    );

  const intake = this.intakeHooks();

  const hooks: Hooks = {
    tool: fenceTools(buildCotalTools(this.agent, this.config)),
    ...fence(intake),

    // THE PROMPT HOOK IS REFUSED BY REJECTING, because a hook that returns lets the prompt through.
    // `chat.message`'s output names no cancel and no skip, but OpenCode awaits this hook before it
    // saves the user message or starts the model loop, and a rejection fails the prompt there. So a
    // prompt typed into the editor or posted to the server after the stop began starts no turn.
    // Session `abort` cannot stand in for it: an idle session has no run yet for the abort to find.
    // A turn already running when the stop began is not cancelled.
    "chat.message": async (input, output) => {
      if (this.stopping) throw new Error("the prompt was not run: this seat is shutting down");
      if (this.phaseClosed() && this.ours(input.sessionID)) throw new Error("opencode is asleep");
      if (!this.ours(input.sessionID)) return;
      this.activeNativeHooks++;
      try {
        if (this.skills) {
          await this.skills.settle();
          if (this.phaseClosed()) throw new Error("opencode is asleep");
        }
        for (let barrier = this.turnEnds.get(input.sessionID); barrier !== undefined; barrier = this.turnEnds.get(input.sessionID))
          await barrier;
        await this.reportPromptModel(input, output);
        await this.injectIntoPrompt(output);
      } finally { this.activeNativeHooks--; }
    },
  };

  this.skills = openCode1SkillSync(this.opencodeApi, () => this.sessionID !== undefined && !this.busy && !this.stopping);
  this.skills?.start();
  log(`opencode plugin ready — space="${this.config.space}" name="${this.config.name}"${this.config.role ? ` role="${this.config.role}"` : ""}`);
    return hooks;
  }

  /** Report the model a native prompt names, or else the one OpenCode chose for its message. */
  private async reportPromptModel(...[input, output]: Parameters<NonNullable<Hooks["chat.message"]>>): Promise<void> {
    const resolved = output.message?.model;
    if (input.model)
      await this.track(this.agent.setModel(`${input.model.providerID}/${input.model.modelID}`, input.variant));
    else if (resolved) {
      const variant = "variant" in resolved && typeof resolved.variant === "string" ? resolved.variant : undefined;
      await this.track(this.agent.setModel(`${resolved.providerID}/${resolved.modelID}`, variant));
    }
  }

  private async presenceEvent(event: { type: string; properties: Record<string, unknown> }): Promise<boolean> {
    this.asks.event(event.type, event.properties);
    if (this.events) this.deltaStreams.get(this.events)?.event(event.type, event.properties);
    const info = event.properties.info as { role?: string; sessionID?: string } | undefined;
    if (event.type === "message.updated" && info?.role === "assistant" && this.ours(info.sessionID)) this.eventsFor(this.sessionID)?.flush(this.sessionID);
    // The server emits `permission.asked` (the SDK's `permission.updated` type ships but never
    // fires, so match the real runtime name out of band. Without `askPermissions` this rarely
    // triggers, but it keeps presence correct when a rule of the agent's own asks.
    if (event.type === "permission.asked") {
      const p = event.properties as { sessionID?: string };
      if (!p.sessionID || this.ours(p.sessionID)) await this.safeStatus("waiting");
      return true;
    }
    // A question waits on a person as a permission ask does.
    if (event.type === "question.asked") {
      const q = event.properties as { sessionID?: string };
      if (q.sessionID && this.ours(q.sessionID)) await this.safeStatus("waiting", "question");
      return true;
    }
    return false;
  }

  private async tailEvent(event: { type: string; properties: Record<string, unknown> }): Promise<void> {
    switch (event.type) {
      case "message.part.updated": {
        // NEAR-LIVE. The bus is the wake signal and never the data path: this says "look now", and
        // the source then reads the durable store and decides what is settled enough to publish.
        const props = event.properties as { part?: { type?: string; sessionID?: string }; delta?: unknown };
        const part = props.part;
        if (!this.ours(part?.sessionID) || !part) return;
        const delta = props.delta;
        if (this.busy && (part.type === "tool" || ((part.type === "text" || part.type === "reasoning") && typeof delta === "string" && delta.length > 0)))
          this.agent.noteActivity();
        this.eventsFor(this.sessionID)?.flush(this.sessionID);
        break;
      }
      case "tui.command.execute": {
        const p = event.properties as { command?: string; sessionID?: string };
        if (p.command === "session.interrupt") this.markInterruptIntent(p.sessionID);
        break;
      }
      case "session.deleted": {
        const info = event.properties.info as { id?: string } | undefined;
        if (!this.ours(info?.id)) return;
        await this.safeStatus("offline");
        break;
      }
    }
  }

  private newEventHolder(): AguiEmitterHolder<Merged<OpenCodeRecord>> {
    return buildEventHolder({
      agent: this.agent, config: this.config, commands: this.commands, opencodeApi: this.opencodeApi,
      turnEndedAt: this.turnEndedAt, deltaStreams: this.deltaStreams, log, setLock: (lock) => { this.eventLock = lock; },
    });
  }

  private async closeHolder(holder: AguiEmitterHolder<Merged<OpenCodeRecord>> | undefined): Promise<void> {
    if (!holder) return;
    try { await holder.close(); }
    finally { this.deltaStreams.get(holder)?.close(); }
  }

  private async releaseEventLock(): Promise<void> {
    const lock = this.eventLock;
    this.eventLock = undefined;
    if (!lock) return;
    try { await lock.release(); }
    catch (e) { log(`event WAL lock release failed: ${(e as Error).message}`); }
  }

}
