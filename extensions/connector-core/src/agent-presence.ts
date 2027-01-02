/** A mesh agent's own presence writes: status with its turn-boundary yield, activity, condition,
 *  model and cwd, each queued on one chain so overlapping calls land in call order. The mesh agent
 *  keeps the status it reports and one forwarder per member called from outside the family. */
import { AGENT_MODEL_SET_META_KEY, type PresenceCondition, type PresenceStatus } from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";
import type { LogicPort } from "./agent-port.js";
import { hasOpenPauseToken, type AgentTurns } from "./agent-turns.js";


/** The longest note the manager's `turn-yield` takes. */
const YIELD_NOTE_MAX = 4096;

/** What {@link AgentPresence} reads from the MeshAgent. Every entry is read at use, so a field the handler
 *  assigns after construction is always current, and a handler method a suite replaces is the one that runs. */
export interface AgentPresenceDeps {
  _status: () => MeshAgent["_status"];
  set_status: (value: MeshAgent["_status"]) => void;
  _stopping: () => MeshAgent["_stopping"];
  quiesced: () => boolean;
  activeTurns: () => MeshAgent["activeTurns"];
  config: () => MeshAgent["config"];
  /** The presence members of the agent logic's port. */
  presence: () => LogicPort["presence"];
  requireConnected: (...args: Parameters<MeshAgent["requireConnected"]>) => ReturnType<MeshAgent["requireConnected"]>;
  endTurn: (...args: Parameters<AgentTurns["endTurn"]>) => void;
  keepTurn: (...args: Parameters<AgentTurns["keepTurn"]>) => boolean;
}

/** The presence-write members of a mesh agent, over the agent's own inputs. */
export class AgentPresence {
  constructor(private readonly deps: AgentPresenceDeps) {}

  // The MeshAgent members these bodies read, under their agent names. Each reads through its dep at
  // use, so a field the agent assigns later is current and a method a suite replaces on the agent
  // is the one that runs.
  private get _status() { return this.deps._status(); }
  private set _status(value: MeshAgent["_status"]) { this.deps.set_status(value); }
  private get _stopping() { return this.deps._stopping(); }
  private get quiesced() { return this.deps.quiesced(); }
  private get activeTurns() { return this.deps.activeTurns(); }
  private get config() { return this.deps.config(); }
  private get ep() { return this.deps.presence(); }
  private requireConnected(...args: Parameters<MeshAgent["requireConnected"]>): ReturnType<MeshAgent["requireConnected"]> { return this.deps.requireConnected(...args); }
  /** Presence writes go out IN CALL ORDER (#636, #2055). setStatus is two awaited puts and every
   *  connector fires it without awaiting, so two overlapping calls interleave their puts and the
   *  record that lands last is whichever call's second put finished last, not the call made last;
   *  at a driven turn's end the measured order was working, idle, working, and the seat then read
   *  working forever. Every write below runs its whole body through this chain, so the later
   *  call's puts start only after the earlier call's have settled. A rejected write must not
   *  poison the chain: the tail is swallowed and the next write still runs. */
  private presenceChain: Promise<void> = Promise.resolve();
  /** Host lifecycle status is independent of presence-only updates such as cotal_status. */
  private turnStatus: PresenceStatus | undefined;
  private activity?: string;
  private activityNote?: string;
  /** The condition a reporter relayed last, so that it can take back its own and nobody else's. */
  private condition?: PresenceCondition;

  /** Run one presence write through the chain (#636): the write starts only after every earlier
   *  admitted write has settled, and a rejection is swallowed at the TAIL only, so it propagates
   *  to this write's own caller while the next admitted write still runs.
   *
   *  The straggler rule: departure is the last write, later writes are refused, not reordered.
   *  Once `stop()` has begun, any write admitted here rejects AT ONCE (no put queued, no wait on
   *  the chain) with a fixed error, instead of running after — or, for a write that calls
   *  `requireConnected` (e.g. `setStatus`), sitting out the ten-second connect grace before
   *  rejecting anyway. `stop()` itself submits departure's own put through this same method (the
   *  `forDeparture` escape) so departure keeps landing after every write already admitted, even
   *  though `_stopping` is already true by the time it does. */
  inOrder(write: () => Promise<void>, forDeparture = false): Promise<void> {
    if (this._stopping && !forDeparture) return Promise.reject(new Error("agent is stopping; presence writes are refused"));
    const next = this.presenceChain.then(write, write);
    this.presenceChain = next.catch(() => {});
    return next;
  }

  /** Detach the chain from writes the CALLER has abandoned, so the next write is ordered behind
   *  what has actually settled rather than behind work nobody is waiting for any more.
   *
   *  The chain above orders departure after every admitted write, which is right while those writes
   *  are still progressing and wrong once a teardown has given up on them. A host bounds its wait on
   *  admitted intake and then attempts departure; without this, that attempt queues behind the very
   *  write the bound just abandoned, so the bound buys nothing, offline never publishes, and the seat
   *  stays at its last status until its presence TTL expires. The host says in its own log that
   *  abandoned work is uncancelled and may land after departure, and the chain quietly contradicted
   *  it.
   *
   *  ABANDONED IS NOT CANCELLED here either. The detached writes keep running and may still publish,
   *  which is the same residual the caller already announces; what changes is only that departure
   *  stops waiting on them. Call it exactly where the give-up is decided, never as a general reset:
   *  a caller that invokes this while its writes are still progressing has reintroduced the race the
   *  chain exists to close. */
  abandonPresenceWrites(): void {
    this.presenceChain = Promise.resolve();
  }

  /** `failure` says the turn ending here failed, and why, so its run turns yield `blocked` with it
   *  rather than `done`. Such an end may read `waiting`, for a seat that holds its messages for
   *  another try. `turns` names the run turns that end here, for a status that is written later than
   *  it was reached: the seat may have been shown others since. `"kept"` says that work the agent
   *  started goes on and that its harness begins another host turn when it ends: the run turns shown
   *  stay open for it, unless the turn failed ({@link AgentTurns.keepTurn}).
   *
   *  Without a connection this rejects after the wait, but the status counts: the endpoint publishes
   *  it when it binds, and the run turns that end here are yielded then. */
  async setStatus(status: PresenceStatus, activity?: string, failure?: string, turns: readonly string[] | "kept" = this.shownTurns()): Promise<void> {
    if (this.quiesced) return;
    const ends = turns === "kept" ? this.shownTurns() : turns;
    await this.inOrder(async () => {
    if (this.quiesced) return;
    const away = await this.requireConnected().then(() => undefined, (e: Error) => e);
    if (this.quiesced) return;
    const prev = this.turnStatus;
    try {
      if (prev !== "working" && status === "working") await this.ep.setCondition(null);
      await this.publishStatus(status, activity);
    } finally {
      // The transition is a fact about the SEAT, not about whether its presence row was written:
      // assigning before the writes meant one failed publish (which every adapter swallows) left
      // `_status` idle with no boundary run, and the next real turn end saw no transition at all.
      this._status = status;
      this.turnStatus = status;
      // The turn relay's boundary: an adapter funnels its turn-end through this transition (Stop
      // hooks set idle), so the automatic `done` yield and the immediate re-poll live here once
      // instead of per connector. `waiting` is not a boundary — a seat blocked on a permission has
      // not finished, and its deadline is what bounds a stuck one.
      if (prev === "working" && (status === "idle" || failure !== undefined))
        this.endRunTurns(failure === undefined ? ends.filter((id) => !this.deps.keepTurn(id, turns === "kept")) : ends, failure);
    }
    if (away) throw away;
    });
  }

  /**
   * Publish presence for something that is NOT a turn ending.
   *
   * The boundary above reads working→idle as "the seat finished its turn", and that reading holds
   * only at a real turn terminal. A session (re)start writes idle too: Claude Code fires
   * `SessionStart` on compact, clear and resume, and an auto-compaction lands in the MIDDLE of a
   * long turn. Routed through `setStatus` it yielded `done` for work the model had not finished,
   * and the run moved on. An adapter uses this for every idle that is a lifecycle event rather
   * than an ending.
   */
  async resetStatus(status: PresenceStatus, activity?: string): Promise<void> {
    if (this.quiesced) return;
    await this.inOrder(async () => {
    if (this.quiesced) return;
    await this.requireConnected();
    if (this.quiesced) return;
    try {
      await this.publishStatus(status, activity);
    } finally {
      this._status = status;
    }
    });
  }

  private async publishStatus(status: PresenceStatus, activity?: string): Promise<void> {
    const result = this.ep.setStatus(status, activity === undefined ? undefined : this.withActivityNote(activity));
    if (activity !== undefined) this.activity = activity;
    await result;
  }

  private withActivityNote(activity = this.activity): string {
    return activity && this.activityNote ? `${this.activityNote} · ${activity}` : this.activityNote ?? activity ?? "";
  }

  /** Refresh the queue advisory in the same order as ordinary activity writes. */
  async refreshActivity(agent: MeshAgent): Promise<void> {
    if (this.quiesced) return;
    const currentNote = (): string | undefined => {
      if (agent.connectionState !== "stalled") return undefined;
      const oldest = agent.oldestAutomaticReceivedAt();
      const count = agent.inboxCount("automatic");
      if (oldest === undefined || !count) return undefined;
      return `inbound: ${count} automatic queued, oldest since ${new Date(oldest).toISOString()}`;
    };
    if (currentNote() === this.activityNote) return;
    await this.inOrder(async () => {
      if (this.quiesced) return;
      const note = currentNote();
      if (note === this.activityNote) return;
      this.activityNote = note;
      await this.ep.setActivity(this.withActivityNote());
    });
  }

  /** Change only the activity line. Routing it through `setStatus` with the current status read the
   *  status before queued writes settled, then wrote that stale value back over them. */
  async setActivity(activity: string): Promise<void> {
    if (this.quiesced) return;
    await this.inOrder(async () => {
      if (this.quiesced) return;
      await this.requireConnected();
      if (this.quiesced) return;
      const result = this.ep.setActivity(this.withActivityNote(activity));
      this.activity = activity;
      await result;
    });
  }

  /** Relay a harness-reported condition into presence, or clear it. */
  async setCondition(condition: PresenceCondition | null): Promise<void> {
    if (this.quiesced) return;
    await this.inOrder(async () => {
      if (this.quiesced) return;
      this.condition = condition ?? undefined;
      await this.ep.setCondition(condition);
    });
  }

  /** Clear the condition that `source` reported, unless another one has taken its place. */
  async clearCondition(source: string): Promise<void> {
    if (this.quiesced) return;
    await this.inOrder(async () => {
      if (this.quiesced || this.condition?.source !== source) return;
      this.condition = undefined;
      await this.ep.setCondition(null);
    });
  }

  /** Publish connector-specific non-secret advisory card metadata. */
  async setCardMeta(changes: Readonly<Record<string, string | Readonly<Record<string, string>> | undefined>>): Promise<void> {
    if (this.quiesced) return;
    await this.inOrder(async () => {
      if (this.quiesced) return;
      await this.ep.setCardMeta(changes);
    });
  }

  /** Relay harness-reported work progress (a turn event) as presence `activeAt`. The next heartbeat
   *  carries it, so an observer can tell a turn that stopped advancing from one that is progressing. */
  noteActivity(at?: number): void {
    if (this.quiesced) return;
    this.ep.noteActivity(at);
  }

  /** The run turns shown to the seat as a whole in a host turn that is not over. The working→idle boundary ends them. */
  shownTurns(): string[] {
    return [...this.activeTurns.values()].filter((t) => t.surfaced && !t.endsApart && !t.over).map((t) => t.goalId);
  }

  /** The host turn that `goalIds` were shown in is over: yield every SURFACED one of them (its
   *  payload was in the context of the turn that just ended; ending without an explicit yield IS the
   *  signal), `done`, or `blocked` with the failure as its note when the turn failed. Turns carrying
   *  an open `ask` or `checkpoint` pause token are skipped on `done` so ending a host turn does not
   *  withdraw the seat's pending-relay answer authorization on the Manager. The manager's notice for
   *  each settled yield brings the next queued turn. Fire-and-forget from the presence path — a yield
   *  must never block a status write. */
  endRunTurns(goalIds: readonly string[], failure?: string): void {
    const status = failure === undefined ? "done" : "blocked";
    const note = failure?.slice(0, YIELD_NOTE_MAX);
    const now = Date.now();
    for (const id of goalIds) {
      const t = this.activeTurns.get(id);
      if (t !== undefined && status === "done" && hasOpenPauseToken(t, now)) continue;
      this.deps.endTurn(id, { status, ...(note !== undefined ? { note } : {}) });
    }
  }

  /** The model and variant an owner's `set-model` switched the harness to. They outrank the launch
   *  pin from then on. */
  private switched?: { model: string; variant?: string };

  /** Record the host's actual model and optional variant learned after launch, so peers see the
   *  selection in `cotal_roster` and the web roster even when the operator never pinned one. Explicit
   *  `model:` / `variant:` config wins, and a `set-model` switch wins over both; this only fills the
   *  gap. `provider` is best-effort and
   *  reported independently of the model pin: a pinned seat can still report which provider is
   *  serving it, so the early return only short-circuits when no provider was given either. Best-
   *  effort presence mirror (no `requireConnected` — safe pre-connect; it rides the first publish). */
  async setModel(model: string, variant?: string, provider?: string): Promise<void> {
    if (this.quiesced) return;
    const pin = this.switched ?? { model: this.config.model, variant: this.config.variant };
    if (pin.model && provider === undefined) return; // operator pin is authoritative for the model
    const shown = this.switched ?? { model: this.config.model ?? model, variant: this.config.variant ?? variant };
    await this.inOrder(async () => {
      if (this.quiesced) return;
      await this.ep.setCardModel(shown.model, shown.variant, provider);
    });
  }

  /** Show the model and variant an owner's `set-model` switched the harness to, with the
   *  `ai.cotal.model-set` mark a launcher relaunches it on, in one record. */
  async switchModel(model: string, variant?: string): Promise<void> {
    this.switched = { model, variant };
    if (this.quiesced) return;
    const set = { model, ...(variant !== undefined ? { variant } : {}) };
    await this.inOrder(async () => {
      if (this.quiesced) return;
      await this.ep.setCardMeta({ model, variant, [AGENT_MODEL_SET_META_KEY]: set });
    });
  }

  exportSwitchedModel(): { model: string; variant?: string } | undefined { return this.switched ? { ...this.switched } : undefined; }
  restoreSwitchedModel(switched: { model: string; variant?: string } | undefined): void { this.switched = switched ? { ...switched } : undefined; }

  /** Report the session's working directory as its harness supplied it. Advisory display data. */
  async setCwd(cwd: string): Promise<void> {
    if (this.quiesced) return;
    await this.inOrder(async () => {
      if (this.quiesced) return;
      await this.ep.setCardCwd(cwd);
    });
  }
}
