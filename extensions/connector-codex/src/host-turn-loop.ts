import { reportedCondition } from "@cotal-ai/core";
import { fmtChannel, fmtFrom, formatInjection, formatUnheld, takeShowable, type InboxItem, type MeshAgent } from "@cotal-ai/connector-core";
import { heldByThread } from "./held-messages.js";
import type { hostPresence } from "./host-presence.js";
import type { CodexHandoffState, CodexSupervisorSurface } from "./host-surface.js";

const ERROR_RETRY_INITIAL_MS = 1_000;
const ERROR_RETRY_MAX_MS = 30_000;
const MAX_BATCH_TURNS = 3;

export interface TurnLoopDeps {
  agent: MeshAgent;
  surface: CodexSupervisorSurface;
  safeStatus: ReturnType<typeof hostPresence>["safeStatus"];
  safeCondition: ReturnType<typeof hostPresence>["safeCondition"];
  initial?: CodexHandoffState["turnLoop"];
}

export class CodexTurnLoop {
  private readonly agent: MeshAgent;
  private readonly surface: CodexSupervisorSurface;
  private readonly safeStatus: TurnLoopDeps["safeStatus"];
  private readonly safeCondition: TurnLoopDeps["safeCondition"];
  private swapDraining = false;
  private driving = false;
  private driveSettled: Promise<unknown> = Promise.resolve();
  private steering = false;
  private awaitingTurnEnd: boolean;
  private surfaced: string[];
  private surfacedEmptyId = false;
  /** The run turns in the prompt Codex is being given, until they are marked as shown. */
  private handedTurns: string[] = [];
  private briefed: boolean;
  private pendingPullHint: string | undefined;
  private steerSettled: Promise<unknown> = Promise.resolve();
  private boundaryGen: number;
  /** Aborts when the turn that runs now ends, also one that the connector did not start. */
  private turnOver = new AbortController();
  private errorRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private errorRetryMs: number;
  private lastTurnWasCommand = false;
  private commandInFlight = false;
  private readonly failedTurns: Map<string, number>;
  /** The messages Codex was given in a turn that did not complete. The thread may hold them, so none is sent again
   *  before {@link lookUpHeld} has looked, also when it left the inbox meanwhile and the broker delivers it again. */
  private readonly given: Set<string>;

  constructor(deps: TurnLoopDeps) {
    this.agent = deps.agent;
    this.surface = deps.surface;
    this.safeStatus = deps.safeStatus;
    this.safeCondition = deps.safeCondition;
    this.awaitingTurnEnd = deps.initial?.awaitingTurnEnd ?? false;
    this.surfaced = deps.initial ? [...deps.initial.surfaced] : [];
    this.briefed = deps.initial?.briefed ?? false;
    this.pendingPullHint = deps.initial?.pendingPullHint;
    this.boundaryGen = deps.initial?.boundaryGen ?? 0;
    this.errorRetryMs = deps.initial?.errorRetryMs ?? ERROR_RETRY_INITIAL_MS;
    this.failedTurns = new Map<string, number>(deps.initial?.failedTurns ?? []);
    this.given = new Set(deps.initial?.given ?? this.failedTurns.keys());
  }

  private paused = (item: InboxItem): boolean => (this.failedTurns.get(item.recvKey) ?? 0) >= MAX_BATCH_TURNS;

  /** Those of `asked` that the thread holds already. One it does not hold is an ordinary message again. */
  private async lookUpHeld(asked: readonly InboxItem[]): Promise<ReadonlySet<string>> {
    const held = await heldByThread(this.surface.driver, asked);
    for (const { recvKey } of asked) if (!held.has(recvKey)) this.given.delete(recvKey);
    return held;
  }

  private async reportPaused(): Promise<void> {
    const items = this.agent.inboxPreview().filter(this.paused);
    if (!items.length) return;
    const message = `Delivery paused after 3 turns for message ids ${items.map((item) => item.id || `[receive ${item.recvKey}]`).join(", ")}; still unacknowledged. Read them with cotal_inbox.`;
    await this.safeStatus("waiting", message, true);
    await this.safeCondition({ code: "failed", source: "delivery-attempt-limit", message });
  }

  private recordFailures(ids: readonly string[]): void {
    for (const id of new Set(ids)) {
      const count = (this.failedTurns.get(id) ?? 0) + 1;
      this.failedTurns.set(id, count);
      if (count === MAX_BATCH_TURNS) {
        const item = this.agent.inboxPreview().find((entry) => entry.recvKey === id);
        this.surface.log(`Delivery paused after 3 turns for message id ${item?.id || id}; still unacknowledged. Read it with cotal_inbox.`);
      }
    }
  }

  clearErrorRetry(resetDelay = false): void {
    if (this.errorRetryTimer) clearTimeout(this.errorRetryTimer);
    this.errorRetryTimer = undefined;
    if (resetDelay) this.errorRetryMs = ERROR_RETRY_INITIAL_MS;
  }

  private scheduleErrorRetry(): void {
    if (this.surface.isStopping() || this.swapDraining || this.errorRetryTimer || (this.agent.pendingWake(this.paused) === 0 && !this.pendingPullHint)) return;
    const delay = this.errorRetryMs;
    this.errorRetryMs = Math.min(this.errorRetryMs * 2, ERROR_RETRY_MAX_MS);
    this.errorRetryTimer = setTimeout(() => {
      this.errorRetryTimer = undefined;
      if (this.surface.driver.busy || this.swapDraining) return;
      if (this.pendingPullHint) void this.drive(this.pendingPullHint);
      else if (this.agent.pendingWake(this.paused) > 0) void this.drive();
    }, delay);
    this.errorRetryTimer.unref?.();
  }

  private async dispatchQueuedCommand(): Promise<void> {
    this.driving = true;
    this.commandInFlight = true;
    let resolveDrive!: () => void;
    this.driveSettled = new Promise<void>((done) => { resolveDrive = done; });
    this.surfaced = [];
    let startsTurn = true;
    const dispatch = this.agent.dispatchNextCommand((value) => { startsTurn = value; });
    this.awaitingTurnEnd = startsTurn;
    let outcome;
    try {
      outcome = await dispatch;
    } finally {
      this.driving = false;
      this.commandInFlight = false;
      resolveDrive();
    }
    if (outcome === "dispatched") {
      this.lastTurnWasCommand = true;
      return;
    }
    this.awaitingTurnEnd = false;
    if (outcome === "completed") this.lastTurnWasCommand = true;
    this.surface.onLatchCleared();
    void this.drive();
  }

  async drive(override?: string): Promise<void> {
    const { driver } = this.surface;
    if (this.surface.isStopping() || this.swapDraining || this.agent.quiesced || !this.surface.isReady() || this.driving || driver.busy || this.awaitingTurnEnd) return;
    const cmdDue = !override && this.agent.queuedCommands > 0 && (this.agent.ownerFirst || !(this.lastTurnWasCommand && this.agent.pendingWake(this.paused) > 0));
    this.lastTurnWasCommand = false;
    if (cmdDue) return this.dispatchQueuedCommand();

    this.driving = true;
    let resolveDrive!: () => void;
    this.driveSettled = new Promise<void>((done) => { resolveDrive = done; });
    try {
      await driver.prepareTurn?.();
      if (this.surface.isStopping() || this.swapDraining || driver.busy || this.awaitingTurnEnd) return;
      const parts: string[] = [];
      let ids: string[] = [];
      let hasEmptyId = false;
      const turnPeek = this.agent.peekPendingTurns();
      if (override) {
        parts.push(override);
      } else {
        const closed = (): boolean => this.surface.isStopping() || this.swapDraining || driver.busy || this.awaitingTurnEnd;
        const shown = await takeShowable(this.agent, {
          wanted: (item) => !this.paused(item), given: (item) => this.given.has(item.recvKey), read: (asked) => this.lookUpHeld(asked), closed,
        });
        if (!shown || closed()) return;
        const { items, held } = shown;
        if (items.length === 0 && !turnPeek) {
          await this.reportPaused();
          if (this.agent.queuedCommands > 0) setImmediate(() => void this.drive());
          return;
        }
        if (items.length > 0) {
          ids = items.map((i) => i.recvKey);
          hasEmptyId = items.some((i) => i.id === "");
          const inj = formatUnheld(items, held);
          if (inj) parts.push(inj);
        }
      }
      if (turnPeek) parts.push(turnPeek.text);
      if (parts.length === 0) return;
      // The broker redelivers what a turn carries unless it is held until the turn's end.
      // Keep requests available for a failed turn's retry, but count only those still waiting for a turn.
      let turnId: string | undefined;
      if (!this.agent.holdInFlight(ids, () => this.surfaced === ids && this.awaitingTurnEnd &&
        turnId !== undefined && driver.currentTurnId === turnId)) return;
      if (!this.briefed) {
        this.briefed = true;
        const brief = this.agent.channelBriefing();
        if (brief) parts.unshift(brief);
      }
      this.surfaced = ids;
      this.surfacedEmptyId = hasEmptyId;
      this.awaitingTurnEnd = true;
      this.handedTurns = turnPeek?.goalIds ?? [];
      turnId = await driver.startTurn(parts.join("\n\n"));
      if (override && override === this.pendingPullHint) this.pendingPullHint = undefined;
      this.showHandedTurns();
    } catch (e) {
      this.handedTurns = [];
      this.dropSurfaced();
      this.awaitingTurnEnd = false;
      this.surface.log(`drive failed: ${(e as Error).message}`);
      this.scheduleErrorRetry();
    } finally {
      this.driving = false;
      resolveDrive();
    }
  }

  private showHandedTurns(): void {
    if (this.handedTurns.length) this.agent.commitSurfacedTurns(this.handedTurns);
    this.handedTurns = [];
  }

  async steerPending(): Promise<void> {
    const { driver } = this.surface;
    if (this.surface.isStopping() || this.swapDraining || this.agent.quiesced || this.steering || !driver.busy || !this.awaitingTurnEnd) return;
    this.steering = true;
    try {
      for (;;) {
        if (this.swapDraining) return;
        const surfacedSet = new Set(this.surfaced);
        const items = await this.agent.takeChosen("automatic", (preview) =>
          preview.filter((i) => !this.paused(i) && !surfacedSet.has(i.recvKey) && !this.given.has(i.recvKey) && (i.kind !== "channel" || i.mentionsMe)));
        if (this.swapDraining || items.length === 0 || !driver.busy || !this.awaitingTurnEnd) return;
        const inj = formatInjection(items);
        const keys = items.map((i) => i.recvKey);
        const batch = this.surfaced, turnId = driver.currentTurnId;
        let carried = false;
        if (!inj || !this.agent.holdInFlight(keys, () => carried && this.surfaced === batch && this.awaitingTurnEnd &&
          turnId !== undefined && driver.currentTurnId === turnId)) return;
        try {
          const rpc = driver.steer(inj);
          this.steerSettled = rpc.catch(() => false);
          carried = (await rpc) && this.awaitingTurnEnd;
        } finally {
          if (!carried) {
            // A steer without an answer may have arrived.
            for (const key of keys) this.given.add(key);
            this.agent.releaseInFlight(keys);
          }
        }
        if (!carried) return;
        this.surfaced.push(...keys);
        if (items.some((i) => i.id === "")) this.surfacedEmptyId = true;
      }
    } finally {
      this.steering = false;
    }
  }

  /** Empty the record of what the turn carries and end its hold on those messages. A commit goes first, and
   *  `settled` says that there was one. */
  private dropSurfaced(settled = false): void {
    for (const key of this.surfaced) {
      if (settled) this.given.delete(key);
      else this.given.add(key);
    }
    this.agent.releaseInFlight(this.surfaced);
    this.surfaced = [];
    this.surfacedEmptyId = false;
  }

  private completeUnownedTurn(failure: string | undefined): void {
    const { driver } = this.surface;
    void (async () => {
      if (driver.busy || this.agent.quiesced) return;
      await this.safeStatus("idle", undefined, false, failure);
      if (driver.busy) return;
      if (this.pendingPullHint) void this.drive(this.pendingPullHint);
      else if (this.agent.pendingWake(this.paused) > 0 || this.agent.queuedCommands > 0) void this.drive();
      else await this.reportPaused();
    })();
  }

  /** `failure` is why a failed turn failed. */
  completeTurn(status: string, owned: boolean, failure?: string): void {
    this.endTurnSignal();
    if (!owned) { this.completeUnownedTurn(failure); return; }
    const settle = this.steerSettled;
    void settle.finally(() => {
      // A turn can end before `drive` hears that it began. What ends with it is what it was given.
      this.showHandedTurns();
      const gen = ++this.boundaryGen;
      const wasOpen = this.awaitingTurnEnd;
      this.awaitingTurnEnd = false;
      const ids = this.surfaced;
      const dismissed = status === "completed" || (status === "interrupted" && !this.surface.isStopping());
      if (wasOpen && ids.length > 0 && dismissed) this.agent.drainInboxDeliveries(ids);
      this.dropSurfaced(dismissed);
      if (wasOpen && status === "failed") this.recordFailures(ids);
      if (dismissed) for (const id of ids) this.failedTurns.delete(id);
      if (status === "failed") this.scheduleErrorRetry();
      else this.clearErrorRetry(true);
      this.surface.onLatchCleared();
      void (async () => {
        if (gen !== this.boundaryGen) return;
        await this.safeStatus("idle", undefined, false, failure);
        if (gen !== this.boundaryGen) return;
        if (this.pendingPullHint) void this.drive(this.pendingPullHint);
        else if ((status !== "failed" && this.agent.pendingWake(this.paused) > 0) || this.agent.queuedCommands > 0) void this.drive();
        if (!this.surface.driver.busy) await this.reportPaused();
      })();
    });
  }

  noteMentionWake(item: InboxItem): void {
    if (this.surface.isStopping()) return;
    const hint = `📨 You were mentioned by ${fmtFrom(item)} on #${fmtChannel(item.channel)} — read it with cotal_inbox.`;
    this.pendingPullHint = hint;
    if (this.agent.quiesced || this.swapDraining) return;
    if (this.surface.driver.busy || this.awaitingTurnEnd) {
      const rpc = this.surface.driver.steer(hint);
      this.steerSettled = rpc.catch(() => false);
      void rpc.then((accepted) => { if (accepted && this.pendingPullHint === hint) this.pendingPullHint = undefined; });
    } else {
      void this.drive(hint);
    }
  }

  onIncoming(item: InboxItem): void {
    if (this.agent.inboxScope(item.recvKey) !== "automatic") return;
    const directed = item.kind !== "channel" || item.mentionsMe;
    if (this.surface.driver.busy || this.awaitingTurnEnd) {
      if (directed) void this.steerPending();
      return;
    }
    if (directed || this.agent.attention === "open") void this.drive();
  }

  /** While a turn runs that the connector did not start, such as one typed in Codex: a signal that aborts when it ends. */
  get personsTurn(): AbortSignal | undefined {
    return this.surface.driver.busy && !this.driving && !this.awaitingTurnEnd ? this.turnOver.signal : undefined;
  }

  private endTurnSignal(): void {
    this.turnOver.abort();
    this.turnOver = new AbortController();
  }

  bumpBoundaryGen(): void { this.boundaryGen++; }
  resume(): void { void this.drive(this.pendingPullHint); }
  surfacedIds(): readonly string[] { return this.surfaced; }
  hasEmptyIdSurfaced(): boolean { return this.surfacedEmptyId; }
  hasOutstandingCommandWork(): boolean { return this.commandInFlight; }

  async beginSwapDrain(): Promise<void> {
    this.swapDraining = true;
    this.clearErrorRetry();
    await Promise.allSettled([this.driveSettled, this.steerSettled]);
  }

  cancelSwapDrain(): void { this.swapDraining = false; }

  exportState(): CodexHandoffState["turnLoop"] {
    return {
      awaitingTurnEnd: this.awaitingTurnEnd,
      surfaced: [...this.surfaced],
      briefed: this.briefed,
      pendingPullHint: this.pendingPullHint,
      boundaryGen: this.boundaryGen,
      errorRetryMs: this.errorRetryMs,
      failedTurns: [...this.failedTurns.entries()],
      given: [...this.given],
    };
  }

  resumeAfterSwap(): void {
    if (this.surface.driver.busy || this.awaitingTurnEnd) void this.steerPending();
    else if (this.pendingPullHint) void this.drive(this.pendingPullHint);
    else if (this.agent.pendingWake(this.paused) > 0 || this.agent.queuedCommands > 0) void this.drive();
  }

  /** The app-server died. The turn it ran ends here, so its run turns yield `blocked`. */
  resetForCrash(activity = "restarting codex"): void {
    this.endTurnSignal();
    this.driving = false;
    this.awaitingTurnEnd = false;
    this.dropSurfaced();
    this.boundaryGen++;
    this.clearErrorRetry(true);
    void this.safeStatus("waiting", activity, false, reportedCondition("failed").message);
  }

  isBusy(): boolean {
    return this.driving || this.steering || this.awaitingTurnEnd || this.errorRetryTimer !== undefined || this.pendingPullHint !== undefined;
  }
}
