/**
 * One owner session over one seat: one observable state a UI subscribes
 * to, and typed methods for what the owner does. The session holds the frames of its transport's one
 * seat and refuses, and counts, any other seat's. The session reads what the seat serves from its
 * presence and never asks which harness it is. A control the seat does not serve is refused with a
 * reason a UI shows on the disabled control, and nothing falls back to another path. A `turn` or
 * `command` whose effect is `executed` or `unknown`, or whose reply names no usable id, is kept in
 * `sent` as `lost` and never sent again by the session. Every method reports a refusal by rejecting,
 * never by throwing before its Promise exists. Where the seat serves
 * `sent`, the session reads the seat's read-back list whenever presence shows it changed, and where
 * it serves `options`, its settings the same way. `steer` hands the owner's words to the run the
 * transcript shows as running, under a key the session keeps. Asking again with an item's key is a
 * lookup only for a key the agent answered for; a steer whose first request has no answer at all is
 * not sent again, since the agent may hold no key for it and would take it as a new steer.
 */
import {
  AGENT_CMD_COMMAND, AGENT_CMD_COMMAND_CANCEL, AGENT_CMD_COMMAND_STATE, AGENT_CMD_COMMANDS, AGENT_CMD_INTERRUPT, AGENT_CMD_MODEL_CHOICES, AGENT_CMD_OPTIONS, AGENT_CMD_PROMPT,
  AGENT_CMD_PROMPT_ANSWER, AGENT_CMD_PROMPTS, AGENT_CMD_SENT, AGENT_CMD_SENT_ITEM, AGENT_CMD_SET_MODEL, AGENT_CMD_SET_OPTION, AGENT_CMD_SESSION_STEER, AGENT_CMD_STEER, AGENT_CMD_TURN, AGENT_CMD_TURN_NOW, AGENT_CMD_USAGE,
  AGENT_CLUSTER_URN, AGENT_COMMAND_STATE_DETAIL, AGENT_PROMPT_STATE_DETAIL, sentItemDefect,
  type AgentPrompt, type CommandInput, type CommandState, type CommandsOutput, type InterruptOutput, type ModelChoicesInput, type ModelChoicesOutput,
  type NativeActionName, type NativeKind, type PresenceAgentEndpoint,
  type PromptState, type PromptsOutput, type QueueMoveOutput, type QueueMoveTarget, type SentItemOutput, type SentOutput, type SetModelInput, type SetModelOutput, type TurnImage, type TurnNowOutput, type UsageOutput,
} from "@cotal-ai/core/agent-contract";
import { FrameLog, joinHistory, type FrameGap, type SessionFrame } from "./frames.js";
import type { NativeActionRead, NativeCatalog, NativePanel, NativeState } from "./native.js";
import { NativeReads, type NativeActionArgs } from "./native-session.js";
import { OptionList, type OptionsOutput, type SessionOption, type SetOptionOutput, type UnlistedWrite } from "./options.js";
import { PromptList, promptRefusal, promptStateDefect, type ClosedPrompt, type UnreachablePrompt } from "./prompts.js";
import { conflictState, QueueSession, type QueueState } from "./queue-session.js";
import { SentTracker, type SentItem, type SentKind } from "./sent.js";
import { SentList, type SentDetail, type SentRow } from "./sent-list.js";
import { STEER_STATE_DETAIL, SteerKeys, steerKey, steerState, type SteerRun } from "./steer.js";
import { SESSION_STEER_CALL_MS, SessionSteerKeys, sendSessionSteer, type SessionSteerItem } from "./session-steer.js";
import { CallRefused, type ProcessPin, type SeatPresence, type SessionTransport } from "./transport.js";

/** What the seat serves now, from its presence. All false while it serves no `agent` endpoint. */
export type Serves = Required<Omit<PresenceAgentEndpoint, "steerReach" | "steerAs">> & {
  readonly prompts: boolean;
  readonly endpoint: boolean;
  /** Where a steer or a session steer can reach the turn on this seat, and how its words show in the
   *  harness's own record. Present only while the seat serves one of them and says so: a page draws
   *  its control from these. */
  readonly steerReach?: "next-request" | "tool-boundary";
  readonly steerAs?: "user" | "note";
};

const NOTHING: Serves = { endpoint: false, interrupt: false, turn: false, images: false, usage: false, setModel: false, sent: false, steer: false, sessionSteer: false, options: false, setOption: false, nativeControls: false, nativeActions: false,
  turnNow: false, prompts: false };

/** One open prompt as the list shows it. */
export interface OpenPrompt {
  readonly id: string;
  readonly digest: string;
  readonly title: string;
  readonly state: PromptState;
}

/** The state a UI draws. A new object on every change. */
export interface SessionState {
  readonly presence?: SeatPresence;
  readonly serves: Serves;
  /** The process the session pins its calls to: the one its presence shows now. */
  readonly process?: ProcessPin;
  readonly frames: readonly SessionFrame[];
  readonly gaps: readonly FrameGap[];
  /** How many payload frames wait for an event frame the session does not hold. Their tool calls
   *  show by name and status only. Absent at zero. */
  readonly payloadsWaiting?: number;
  /** How many frames of another seat the transport handed over and the session refused. Absent at
   *  zero. Any count means the host mixes seats, which a UI may report. */
  readonly framesRefused?: number;
  /** How many payload frames shared an event frame's epoch and seq but named another thread or run,
   *  and were left out of the transcript. Absent at zero. */
  readonly payloadsContradicted?: number;
  /** Why the retained event history was not read. The live frames still show. */
  readonly historyUnread?: string;
  /** Why the payload rail's history was not read; those tool calls show by name and status only. */
  readonly payloadsUnread?: string;
  readonly prompts: readonly OpenPrompt[];
  /** Prompts that were open or sent when the session lost the agent's prompts, with the words a
   *  reader shows for them: can't be reached, or Cotal's connection to the agent was replaced. Each
   *  state follows later replies about it. None is offered for an answer. Absent when there are none. */
  readonly promptsUnreachable?: readonly UnreachablePrompt[];
  /** Prompts whose outcome the session knows, with the outcome words, derived each time: first the
   *  closed prompts the current list names, in the list's order, then known outcomes for prompts it
   *  does not name (a replaced runtime's prompt, one a reply closed), newest closed first. Absent when there
   *  are none; at most 32. Re-reading an unchanged list gives the same rows. */
  readonly promptsClosed?: readonly ClosedPrompt[];
  /** Why the prompt list may be out of date. Never shown as an empty list. */
  readonly promptsStale?: string;
  readonly sent: readonly SentItem[];
  /** What the seat's read-back store keeps (SPEC 13.22), read from `sent` whenever presence shows
   *  it changed, with rows the store has evicted marked so. Empty while the seat serves no `sent`. */
  readonly readBack: readonly SentRow[];
  /** The kept rows match the current process, credential generation and advertised sent counter.
   *  Absent until a valid read catches up, including after a reconnect. */
  readonly readBackFresh?: true;
  /** Why the read-back list may be out of date. Never shown as an empty list. */
  readonly readBackStale?: string;
  readonly queue: QueueState;
  /** The seat's settings, read from `options` whenever presence shows they changed and taken from
   *  each `set-option` reply. Empty while the seat serves no `options` or its harness reads none. */
  readonly options: readonly SessionOption[];
  /** Writes the agent handed over for settings the list does not carry, or carries with a type that does not fit the value. */
  readonly optionsUnlisted: readonly UnlistedWrite[];
  /** Why the settings may be out of date. Never shown as an empty list. */
  readonly optionsStale?: string;
  readonly commands?: CommandsOutput;
  readonly usage?: UsageOutput;
  /** The seat's native controls (revision 11): the catalog and the views read so far, and the
   *  actions sent from this session. Read again when presence's `nativeControls.seq` moves, after an
   *  action settles and after a reconnect. Empty until a read, and while the seat serves none. */
  readonly native: NativeState;
}

/** A control the seat does not serve now. */
export class NotServed extends Error {
  override readonly name = "NotServed";
}

// A row that claims both `steer` and `sessionSteer` is not one this reader trusts for either.
const steering = (e: PresenceAgentEndpoint): boolean => (e.steer === true) !== (e.sessionSteer === true);

export function servesOf(p: SeatPresence | undefined): Serves {
  const e = p?.agentEndpoint;
  if (!e || !p?.runtime) return NOTHING;
  return { endpoint: true, interrupt: e.interrupt, turn: e.turn, images: e.images, usage: e.usage, setModel: e.setModel === true, sent: e.sent === true, steer: e.steer === true && e.sessionSteer !== true, options: e.options === true, setOption: e.setOption === true, nativeControls: e.nativeControls === true, nativeActions: e.nativeActions === true,
    sessionSteer: e.sessionSteer === true && e.steer !== true,
    turnNow: e.turnNow === true, prompts: p.prompts !== undefined,
    ...(steering(e) && (e.steerReach === "next-request" || e.steerReach === "tool-boundary") ? { steerReach: e.steerReach } : {}),
    ...(steering(e) && (e.steerAs === "user" || e.steerAs === "note") ? { steerAs: e.steerAs } : {}) };
}

const pinOf = (p: SeatPresence | undefined): ProcessPin | undefined =>
  p?.runtime && p.lifecycleUid ? { uid: p.lifecycleUid, runtimeId: p.runtime.id } : undefined;

/** A presence counter as one comparable value: the runtime with its `seq`, so a move to another
 *  runtime at the same `seq` counts as a move. */
const cursorOf = (p: SeatPresence | undefined, c: { readonly seq: number } | undefined): string | undefined =>
  p?.runtime && c ? `${p.runtime.id}:${c.seq}` : undefined;

/** A failure's text as a stale note shows it: never empty, whatever was thrown. */
const messageOf = (e: unknown): string => {
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return text.trim() ? text : `the call failed with no message (${e instanceof Error ? e.name : typeof e})`;
};

/** How long the session waits for a read of its own (`prompts`, `sent`, `options`, history) before
 *  it gives up on it, so a host call that never settles does not stop every later read. Above the
 *  20 s a host waits for a reply (SPEC 13.22 asks at least 15 s), so a host that keeps its deadline
 *  always answers first. A late answer after it is dropped. */
export const SESSION_READ_DEADLINE_MS = 30_000;

/** At most this many reads of one list for one refresh: a list read again because presence moved,
 *  a reconnect overtook the read, or the agent answered a conflicting list, stops here and waits
 *  for the next event. */
export const LIST_READS_MAX = 4;

/** `p`, or a rejection once `ms` pass. The timer does not keep a process alive. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${Math.round(ms / 1000)} s`)), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Two states show the same thing. The transcript's arrays are the log's own, the same until it
 *  changes, so they compare by identity and a presence event costs no walk of the transcript; the
 *  rest is small and compares by content. */
function sameState(a: SessionState, b: SessionState): boolean {
  if (a.frames !== b.frames || a.gaps !== b.gaps) return false;
  const { frames: _af, gaps: _ag, ...ra } = a;
  const { frames: _bf, gaps: _bg, ...rb } = b;
  return JSON.stringify(ra) === JSON.stringify(rb);
}

/** What `answer` resolves with: a receipt for the process the answer went to. `state` is what that
 *  process answered. `current` is the prompt's state as the session holds it now, ranked with every
 *  other snapshot (SPEC 13.22), and is absent when presence has moved to another process since: an
 *  answer the old process took is not the agent's current state. */
export interface AnswerReceipt {
  readonly process: ProcessPin;
  readonly state: PromptState;
  readonly current?: PromptState;
}

/** The extra fields of an answer: a note, or form values. */
export type AnswerExtra = { note?: string; values?: Record<string, string | number | boolean | string[]> };

/** A detached copy of what `answer` checks and sends: the prompt's id, digest and content, the
 *  option, and from `extra` only `note` and `values`. JSON values only, as the wire carries. */
function answerSnapshot(prompt: AgentPrompt, option: string, extra: AnswerExtra): { prompt: AgentPrompt; option: string; extra: AnswerExtra } {
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const picked: AnswerExtra = {};
  if (extra.note !== undefined) picked.note = extra.note;
  if (extra.values !== undefined) picked.values = copy(extra.values);
  return { prompt: copy(prompt), option, extra: picked };
}

/** One session. Build it with {@link openSession}. */
export class OwnerSession {
  private readonly log: FrameLog;
  private historyRefused = 0;
  private historyContradicted = 0;
  private readingHistory = false;
  private historyAgain = false;
  private readonly promptList = new PromptList();
  private readonly tracker = new SentTracker(undefined, (id) => { this.pins.delete(id); this.adopted.delete(id); });
  private readonly steerKeys: SteerKeys;
  private readonly sessionSteerKeys = new SessionSteerKeys();
  private readonly sentList = new SentList();
  private sentSource?: { pin: ProcessPin; generation: number };
  private readonly optionList = new OptionList();
  private readingOptions = false;
  private readingSent = false;
  /** Lists asked for again while their read was out; the read in progress reads once more. */
  private readonly again = new Set<string>();
  private readonly pins = new Map<string, ProcessPin>();
  /** A send can claim a row first seen during that call, once. Keep the cancel pin check even
   *  after the reply arrives. The tracker drops this entry with the item. */
  private readonly adopted = new Map<string, { order: number; claimed: boolean }>();
  private adoptionOrder = 0;
  private readonly native: NativeReads;
  private readonly queue: QueueSession;
  private readonly listeners = new Set<(s: SessionState) => void>();
  private extra: Pick<SessionState, "historyUnread" | "payloadsUnread" | "commands" | "usage"> = {};
  private current: SessionState;
  private reading = false;
  private closed = false;
  private readonly stops: (() => void)[];

  constructor(private readonly transport: SessionTransport, private readonly now: () => number, private readonly readDeadlineMs = SESSION_READ_DEADLINE_MS, elapsed?: () => number) {
    this.steerKeys = new SteerKeys(now, undefined, elapsed);
    this.native = new NativeReads({
      presence: () => this.transport.presence(),
      need: (flag, what) => this.need(flag, what),
      call: (command, args, pin, bounded) => (bounded ? within(this.call(command, args, pin), this.readDeadlineMs, `the agent's ${command} read`) : this.call(command, args, pin)),
      changed: () => this.changed(),
    }, now, elapsed ?? (() => globalThis.performance.now()));
    this.log = new FrameLog(transport.seat);
    this.queue = new QueueSession({
      presence: () => {
        const p = transport.presence();
        const serves = servesOf(p);
        const pin = serves.sent ? pinOf(p) : undefined;
        return { turn: serves.turn, ...(pin ? { pin } : {}), ...(p?.sent ? { seq: p.sent.seq } : {}) };
      },
      generation: () => transport.credentialGeneration?.() ?? 0,
      call: (name, args, pin) => within(transport.call(name, args, pin), this.readDeadlineMs, `the agent's ${name} call`),
      sent: () => this.sentList.snapshot(),
      takeSent: (out, pin) => this.takeSent(out, pin),
      failedSent: (why) => this.sentList.failed(why),
      changed: () => this.changed(),
      notServed: (why) => new NotServed(why),
    }, LIST_READS_MAX);
    this.current = this.build();
    this.stops = [transport.watchPresence(() => this.presenceChanged()), transport.frames((f) => { const before = this.log.refused; if (this.log.add(f) || this.log.refused !== before) this.changed(); })];
    if (transport.watchReconnect) this.stops.push(transport.watchReconnect(() => this.reconnected()));
    if (transport.watchCredential) this.stops.push(transport.watchCredential((generation) => {
      this.sentList.invalidate();
      this.queue.credential(generation);
      this.changed();
      void this.refreshSent();
    }));
  }

  private presenceChanged(): void {
    this.queue.presence(true);
    this.changed();
    void this.refreshPrompts();
    void this.refreshSent();
    void this.refreshOptions();
    void this.native.refresh();
  }

  state(): SessionState {
    return this.current;
  }

  /** Call `onChange` with each new state. Returns a function that stops. */
  subscribe(onChange: (state: SessionState) => void): () => void {
    this.listeners.add(onChange);
    return () => void this.listeners.delete(onChange);
  }

  /** Read the retained history of both rails, each on its own. Its order of epochs is the writer's,
   *  so an epoch seen live first still follows the older ones. A read that works clears an earlier
   *  failure's note; one that fails leaves the live frames and says why, and is read again on the
   *  next reconnect. */
  async loadHistory(): Promise<void> {
    if (this.readingHistory) {
      // A reconnect while a read is out: that read may predate what was missed, so read once more.
      this.historyAgain = true;
      return;
    }
    this.readingHistory = true;
    // The epochs on hand when the read starts are older than anything live shows meanwhile.
    const heldBefore = new Set(this.log.epochOrder());
    try {
      const { events, payloads } = await within(this.transport.history(), this.readDeadlineMs, "the space's history read");
      const joined = joinHistory(this.transport.seat, events, payloads);
      this.log.addHistory(joined.frames, heldBefore);
      this.log.addAll(joined.waiting);
      this.historyRefused += joined.refused ?? 0;
      this.historyContradicted += joined.contradicted ?? 0;
      const { historyUnread: _h, payloadsUnread: _p, ...rest } = this.extra;
      this.extra = { ...rest, ...(joined.payloadsUnread !== undefined ? { payloadsUnread: joined.payloadsUnread.trim() ? joined.payloadsUnread : "the payload history read failed with no reason given" } : {}) };
    } catch (e) {
      this.extra = { ...this.extra, historyUnread: messageOf(e) };
    } finally {
      this.readingHistory = false;
    }
    this.changed();
    if (this.historyAgain) {
      this.historyAgain = false;
      await this.loadHistory();
    }
  }

  /** Hand the presence the transport shows now to the three lists, so each judges every reply against
   *  the newest runtime and counter the reader has seen: on each presence event, whether or not a
   *  read is out, again when any reply lands, and before the state is built. */
  private observePresence(): SeatPresence | undefined {
    const p = this.transport.presence();
    const serves = servesOf(p);
    this.promptList.presence(p?.prompts && p.runtime ? { runtime: p.runtime.id, seq: p.prompts.seq } : undefined, p?.runtime?.id);
    this.sentList.presence(serves.sent && p?.sent && p.runtime ? { runtime: p.runtime.id, seq: p.sent.seq } : undefined);
    this.optionList.presence(serves.options && p?.options && p.runtime ? { runtime: p.runtime.id, seq: p.options.seq } : undefined);
    this.native?.presence(p);
    return p;
  }

  /** Read the prompt list when presence shows it changed. A failed read leaves it stale. A read is
   *  taken again while the list is still dirty and something moved while it was out (presence, a
   *  reconnect), at most {@link LIST_READS_MAX} reads for one call, so no change is left unread for
   *  want of a later event. `unavailable` means the session can't reach the prompts now; it retires
   *  the list ticket, and says nothing about whether a process exited. */
  async refreshPrompts(): Promise<void> {
    const list = this.promptList;
    await this.readList({
      name: "prompts",
      busy: () => this.reading, setBusy: (b) => (this.reading = b),
      prepare: () => {
        const p = this.observePresence();
        return { dirty: list.dirty, cursor: cursorOf(p, p?.prompts) };
      },
      ticket: () => list.ticket,
      read: async (pin, ticket) => {
        const out = await this.read<PromptsOutput>(AGENT_CMD_PROMPTS, pin);
        // Presence as it is now decides: a reply that lands after the seat stopped showing prompts,
        // or showed another runtime, is dropped by the list.
        this.observePresence();
        list.take(out, ticket);
      },
      failed: (e, pin) => (e instanceof CallRefused && e.code === "unavailable" ? list.gone(e.process?.runtimeId ?? pin.runtimeId, messageOf(e)) : list.failed(messageOf(e))),
      conflict: () => false,
    });
  }

  /** One list's bounded read loop: read while it is dirty and either the presence counter or the
   *  list's generation moved during the last read, or the reply conflicted with the one held. */
  private async readList(l: {
    name: string;
    busy(): boolean; setBusy(b: boolean): void;
    prepare(): { dirty: boolean; cursor: string | undefined };
    ticket(): number;
    read(pin: ProcessPin, ticket: number): Promise<void>;
    failed(e: unknown, pin: ProcessPin): void;
    conflict(): boolean;
  }): Promise<void> {
    if (l.busy()) return void (this.again.add(l.name), this.changed());
    l.setBusy(true);
    try {
      for (let n = 0; n < LIST_READS_MAX; n++) {
        this.again.delete(l.name);
        const { dirty, cursor } = l.prepare();
        const pin = pinOf(this.transport.presence());
        if (!dirty || !pin) break;
        const ticket = l.ticket();
        try {
          await l.read(pin, ticket);
        } catch (e) {
          l.failed(e, pin);
        }
        this.changed();
        const moved = l.prepare().cursor !== cursor || l.ticket() !== ticket || this.again.has(l.name);
        if (!l.prepare().dirty || !(moved || l.conflict())) break;
      }
    } finally {
      l.setBusy(false);
      this.again.delete(l.name);
      this.changed();
    }
  }

  /** The host's connection came back (SPEC 13.22 "after it reconnects"): what it may have missed is
   *  read again, the retained frames, the prompt list, the read-back list and the settings whatever
   *  presence shows. */
  reconnected(): void {
    this.promptList.invalidate();
    this.sentList.invalidate();
    this.queue.invalidate("the host reconnected");
    this.optionList.invalidate();
    this.native.readAgain();
    this.changed();
    void this.loadHistory();
    void this.refreshPrompts();
    void this.refreshSent();
    void this.refreshOptions();
  }

  /** Read the read-back list when presence shows the seat's store changed (SPEC 13.22). A failed or
   *  refused read changes no row and leaves the list stale. A list at a `seq` already taken with other
   *  content keeps the first and is read again, within the same bound as a moved presence. */
  async refreshSent(): Promise<void> {
    if (this.queue.active) return this.queue.refresh();
    const list = this.sentList;
    await this.readList({
      name: "sent",
      busy: () => this.readingSent, setBusy: (b) => (this.readingSent = b),
      prepare: () => {
        const p = this.observePresence();
        return { dirty: servesOf(p).sent && list.dirty, cursor: cursorOf(p, p?.sent) };
      },
      ticket: () => list.ticket,
      read: async (pin, ticket) => {
        const generation = this.transport.credentialGeneration?.() ?? 0;
        const answer = await within(this.transport.call(AGENT_CMD_SENT, {}, pin), this.readDeadlineMs, "the agent's sent read");
        if (this.queue.active) return;
        if (answer.process.uid !== pin.uid || answer.process.runtimeId !== pin.runtimeId ||
            (answer.generation ?? generation) !== generation || generation !== (this.transport.credentialGeneration?.() ?? 0))
          throw new Error("the sent reply came from another process or credential");
        if (!servesOf(this.observePresence()).sent) throw new Error("the agent answered once presence showed it serves no read-back list");
        this.takeSent(answer.data as SentOutput, pin, ticket, generation);
      },
      failed: (e) => { if (!this.queue.active) list.failed(messageOf(e)); },
      conflict: () => list.conflict,
    });
  }

  private takeSent(out: SentOutput, pin: ProcessPin, ticket = this.sentList.ticket, generation = this.transport.credentialGeneration?.() ?? 0): string | undefined {
    const why = this.sentList.take(out, ticket);
    if (why !== undefined) return why;
    this.sentSource = { pin, generation };
    this.queue.noteSent(out);
    this.adoptQueued(pin);
    this.reconcileSent(out.items);
    return undefined;
  }

  private reconcileSent(rows: SentOutput["items"]): void {
    const pin = this.sentSource?.pin;
    const matching = rows.filter(row => {
      const held = this.tracker.get(row.id);
      if (held?.kind !== row.kind) return false;
      if (row.kind !== "steer") return true;
      const steer = held.steer;
      return pin && steer?.pin?.uid === pin.uid && steer.pin.runtimeId === pin.runtimeId &&
        row.key === steer.key && row.run?.threadId === steer.run.threadId && row.run.runId === steer.run.runId;
    });
    const ended = this.tracker.reconcile(matching);
    if (ended.length !== 0) this.changed();
    for (const id of ended) void this.readReason(id);
  }

  /** Read the queue and its read-back list together. Subsequent refreshes keep the pair current. */
  async queueOrder(): Promise<QueueState> {
    await this.queue.open();
    return this.state().queue;
  }

  /** Send one move to the current process. An unknown outcome is reconciled by reading the queue. */
  queueMove(id: string, target: QueueMoveTarget): Promise<QueueMoveOutput> {
    return this.queue.send(id, target);
  }

  /** Take on each `queued` turn or command the list just taken shows and this session does not hold,
   *  as after a reload, pinned to the process that answered that list, so it can be cancelled there.
   *  Only `queued` is taken on, since only a queued item can be cancelled; nothing is sent again. A
   *  list answered by a process presence has since replaced adopts nothing. */
  private adoptQueued(pin: ProcessPin): void {
    const now = pinOf(this.observePresence());
    if (!now || now.uid !== pin.uid || now.runtimeId !== pin.runtimeId) return;
    for (const { item: row, kept } of this.sentList.rows()) {
      if (!kept || row.status !== "queued" || row.kind === "steer") continue;
      if (!this.tracker.adopt(row.id, row.kind, row.kind === "turn" ? row.preview ?? "" : row.name, this.now())) continue;
      this.pins.set(row.id, pin);
      this.adopted.set(row.id, { order: ++this.adoptionOrder, claimed: false });
    }
  }

  /** The one read of the seat's own reason for an item the list ended (`detail: "pending"`). It is
   *  bounded by the session's read deadline, made once for the item and never repeated: a failure, a
   *  deadline, an answer from a process that has stopped being the agent's or one that is not well
   *  formed all end it as `unavailable`, and an answer after that changes nothing. It never changes the
   *  item's id, kind, code or outcome. */
  private async readReason(id: string): Promise<void> {
    let seen: CommandState | undefined;
    try {
      const pin = this.pins.get(id) ?? pinOf(this.observePresence());
      if (!pin) throw new Error("no process to ask");
      const out = await within(this.call<SentItemOutput>(AGENT_CMD_SENT_ITEM, { id }, pin), this.readDeadlineMs, `the agent's reason for ${id}`);
      this.observePresence();
      if (!this.sentList.holds(pin.runtimeId)) throw new Error("the reply came from a process that is no longer the agent's");
      const row = this.sentList.row(id);
      const preview = row && row.kind !== "command" ? row.preview : undefined;
      if (sentItemDefect(out, id, preview) === undefined) seen = out.state;
    } catch {
      seen = undefined;
    }
    if (this.closed) return;
    this.tracker.settleDetail(id, seen);
    this.changed();
  }

  /** Read one item's words, answer and state message (SPEC 13.22). A detail that disagrees with the
   *  list on hand comes back with `agrees: false`, and the list is read again. */
  async sentDetail(id: string): Promise<SentDetail> {
    const pin = this.need("sent", "a read-back copy");
    const out = await this.call<SentItemOutput>(AGENT_CMD_SENT_ITEM, { id }, pin);
    // A detail is checked against the list of the process it came from: once presence shows another
    // process, the list on hand is not that one, and the detail is not used.
    this.observePresence();
    if (!this.sentList.holds(pin.runtimeId)) throw new Error(`the read-back copy of ${id} came from a process that is no longer the agent's`);
    const detail = this.sentList.detail(id, out);
    if (!detail.agrees) {
      // A paired read may already have taken the list and still be waiting for the order.
      this.queue.invalidate("the item detail disagrees with the read-back list");
      this.changed();
      void this.refreshSent();
    }
    return detail;
  }

  /** Read the seat's settings when presence shows they changed (SPEC 13.22). A failed or refused
   *  read keeps the settings on hand and leaves them stale. */
  async refreshOptions(): Promise<void> {
    const list = this.optionList;
    await this.readList({
      name: "options",
      busy: () => this.readingOptions, setBusy: (b) => (this.readingOptions = b),
      prepare: () => {
        const p = this.observePresence();
        return { dirty: servesOf(p).options && list.dirty, cursor: cursorOf(p, p?.options) };
      },
      ticket: () => list.ticket,
      read: async (pin, ticket) => {
        const out = await this.read<OptionsOutput>(AGENT_CMD_OPTIONS, pin);
        if (!servesOf(this.observePresence()).options) throw new Error("the agent answered once presence showed it serves no settings");
        list.take(out, ticket);
      },
      failed: (e) => list.failed(messageOf(e)),
      conflict: () => list.conflict,
    });
  }

  /** Read the seat's settings now, whatever presence shows, and resolve with them. */
  async options(): Promise<readonly SessionOption[]> {
    const pin = this.need("options", "its settings");
    const out = await this.call<OptionsOutput>(AGENT_CMD_OPTIONS, {}, pin);
    // Judged against the newest presence: a reply from the process presence shows now is taken even
    // while a background read of an older one is still out, and one from a replaced process is not.
    // Once presence shows no process serving settings, the reply has no current source: it is neither
    // installed nor returned.
    if (!servesOf(this.observePresence()).options) throw new Error("the agent answered once presence showed it serves no settings");
    const why = this.optionList.take(out);
    this.changed();
    if (why) throw new Error(why);
    return this.optionList.options();
  }

  /** Change one setting, and resolve with the settings after the write. A refusal rejects as the
   *  seat sent it: `not-executed` changed nothing, and `unknown` may change the setting later, which
   *  the read after the next counter move shows as `unsettled`. A reply whose `written` names another
   *  setting confirms nothing: it rejects, its settings are not taken, and the settings are read
   *  again. */
  async setOption(id: string, value: string | boolean): Promise<readonly SessionOption[]> {
    const pin = this.need("setOption", "changes to its settings");
    const out = await this.call<SetOptionOutput>(AGENT_CMD_SET_OPTION, { id, value }, pin);
    const written = (out as { written?: unknown } | null)?.written;
    if (written !== id) {
      this.optionList.failed(`the agent's reply to a change of ${id} names ${JSON.stringify(written)}, so the change is not confirmed`);
      this.optionList.invalidate();
      this.changed();
      void this.refreshOptions();
      throw new Error(`the change to ${id} is not confirmed: the agent's reply names ${JSON.stringify(written)}`);
    }
    // A write's reply that lands once presence shows no process serving settings is not installed: the
    // write may have happened, but these settings are not the agent's current ones.
    if (!servesOf(this.observePresence()).options) {
      this.changed();
      throw new Error(`the change to ${id} may have been made, but the agent's settings are not shown: presence shows no process serving them now`);
    }
    const why = this.optionList.take(out);
    this.changed();
    if (why) throw new Error(`the setting was written, but the settings in the reply were refused: ${why}`);
    return this.optionList.options();
  }

  /** Hand the owner's words to the turn the seat is running, for `run` as the transcript shows it
   *  (SPEC 13.22). It never starts or queues a turn. Resolves with the steer's item, `started` once
   *  the harness enqueued the words into that turn.
   *
   *  `key` is made here for a new steer. Pass an earlier steer item's `steer.key`, with its text and
   *  run, to ask what became of it: the agent hands nothing over again and answers what it answered
   *  first. A refusal that carries the steer's own state records that state on the item and rejects.
   *  One the seat may have taken with no state given stays in `sent` as `lost`, under its key.
   *
   *  Passing a key is a lookup, never a new steer. The agent binds a key only when it hands the words
   *  over (SPEC 13.22), so a lookup is sent only for a key it answered for: a reply naming the
   *  steer's item or a refusal carrying the steer's own state. A steer whose first request got
   *  neither (no reply, or a refusal with no state) is `lost` and is not sent again under its key:
   *  that first request may never have reached the agent, and then the same key would start a new
   *  steer. The read-back list (`sent`) shows whether its words arrived. Sending the words again is a
   *  new steer, which may hand them over twice. A lookup is also sent only for a key this session
   *  made and still holds, with the same text and run, to the process the steer first went to,
   *  within {@link STEER_KEY_HELD_MS} of when it was first sent, and while no other request under
   *  that key is out. The session keeps its keys apart from the rows it shows ({@link STEER_KEYS_MAX} at
   *  most), so a row dropped from the list does not drop the key. A key it does not hold, a later run
   *  of the agent, or a key past its time is refused before anything is sent: there the agent may have
   *  let the key go, and the same request would hand the words over a second time. A session
   *  that restarted holds no keys, so it cannot ask about a steer an earlier one sent. */
  async steer(text: string, run: SteerRun, key?: string): Promise<SentItem> {
    const current = this.need("steer", "steering its turn");
    // The key and where it went live in `steerKeys`, apart from the rows shown, so a row dropped from
    // the display never turns a lookup into a new steer. A new steer reserves its key before it is
    // sent; asking again needs a key the session still holds, idle, on the same process and in time.
    const generation = this.transport.credentialGeneration?.() ?? 0;
    const fresh = key === undefined;
    const k = key ?? steerKey();
    const record = fresh ? this.steerKeys.reserve(k, current, text, run) : this.steerKeys.again(k, current, text, run);
    const pin: ProcessPin = { uid: record.pin.uid, runtimeId: record.pin.runtimeId };
    const steer = { key: k, run: { threadId: run.threadId, runId: run.runId }, pin: { uid: pin.uid, runtimeId: pin.runtimeId }, sentAt: record.sentAt };
    let data: unknown;
    try {
      data = await this.call<unknown>(AGENT_CMD_STEER, { text, run: steer.run, key: k }, pin);
    } catch (e) {
      const refused = e instanceof CallRefused ? e : undefined;
      const own = steerState(refused?.details?.find((d) => d.kind === STEER_STATE_DETAIL));
      // The agent answered for the key when the refusal carries the steer's own state. A refusal
      // before the hand-over (not executed, no detail) binds none (SPEC 13.22). Anything else says
      // nothing about the hand-over: the key is kept but is no lookup.
      this.steerKeys.settle(k, own ? "bound" : refused?.outcome === "not-executed" && refused.details === undefined ? "free" : "unknown");
      if (own) this.steered(own.id, text, own.state, steer, pin, generation);
      else if ((refused?.outcome ?? "unknown") !== "not-executed" && !this.tracker.byKey(k)) this.unconfirmedSteer(text, steer, e as Error);
      throw e;
    }
    this.steerKeys.settle(k, "bound");
    const id = typeof data === "object" && data !== null && typeof (data as { id?: unknown }).id === "string" && (data as { id: string }).id.length > 0 ? (data as { id: string }).id : undefined;
    if (id === undefined) {
      if (!this.tracker.byKey(k)) this.unconfirmedSteer(text, steer, new Error("its reply named no item id"));
      throw new Error("the steer cannot be followed: the agent took it but its reply named no item id");
    }
    return this.steered(id, text, { kind: "started" }, steer, pin, generation);
  }

  /** Hand the owner's words once to the seat's harness session (SPEC 13.22 `session-steer`). Resolves
   *  with what a page shows: sent, handed over, not known, or not sent and why. Pass the `key` of an
   *  earlier send whose outcome is not known, with its text, to repeat it: the repeat is a lookup to
   *  the process the key first went to, within 15 minutes, and never sends the words. A new send is
   *  never made on its own. */
  async sessionSteer(text: string, key?: string): Promise<SessionSteerItem> {
    return sendSessionSteer(this.sessionSteerKeys, (args, pin) => this.transport.call(AGENT_CMD_SESSION_STEER, args, pin, SESSION_STEER_CALL_MS).then((a) => a.data),
      text, () => this.need("sessionSteer", "a session steer"), key);
  }

  /** Whether a page may offer to repeat the send under `key`: its outcome is not known, no request
   *  under it is out, and it is within its repeat window. */
  sessionSteerRepeatable(key: string): boolean {
    return this.sessionSteerKeys.repeatable(key);
  }

  /** Queue the owner's words and images as a turn. Resolves with the item the seat queued. A turn
   *  the seat may have taken without naming its id stays in `sent` as `lost`, and the call rejects. */
  async turn(text: string, images: readonly TurnImage[] = []): Promise<SentItem> {
    const pin = this.need("turn", "a turn");
    if (images.length) this.need("images", "images with a turn");
    return this.send("turn", text, AGENT_CMD_TURN, { text, ...(images.length ? { images: [...images] } : {}) }, pin);
  }

  /** Promote a queued turn on its own process. Reuse its request key to retrieve the first receipt. */
  async turnNow(id: string, key: string): Promise<TurnNowOutput> {
    if (this.closed) throw new Error("the owner session is closed");
    const pin = this.need("turnNow", "turn-now");
    const original = this.pins.get(id);
    if (original && (original.uid !== pin.uid || original.runtimeId !== pin.runtimeId))
      throw new NotServed(`turn ${id} belongs to another process`);
    const description = await this.read<{ descriptor: { clusters: { document?: { urn?: string; revision?: number } }[] } }>("describe", pin);
    this.stillCurrent(pin, "its agent endpoint description");
    if (!description?.descriptor?.clusters?.some(({ document }) =>
      document?.urn === AGENT_CLUSTER_URN && typeof document.revision === "number" && Number.isSafeInteger(document.revision) && document.revision >= 14))
      throw new NotServed("the agent does not serve turning now by queued id");
    const out = await this.call<TurnNowOutput>(AGENT_CMD_TURN_NOW, { id, key }, pin);
    if (out?.id !== id) throw new Error(`turn-now for ${id} answered with another item`);
    return out;
  }

  async interrupt(): Promise<InterruptOutput> {
    return this.call<InterruptOutput>(AGENT_CMD_INTERRUPT, {}, this.need("interrupt", "interrupt"));
  }

  /** The full prompt, refused when the reply names another prompt, its options repeat an id, its
   *  digest does not match, or its state is not a prompt state. A refused reply changes no state. A
   *  refusal that carries the prompt's state (a `failed-precondition` for a closed prompt) moves the
   *  state on, and `unavailable` drops the prompts of the runtime asked and retires its list ticket; it is no evidence of an exit.
   *
   *  The prompt's `state` is the most advanced one the session holds for it, whichever reply carried
   *  it (SPEC 13.22): a full read that answers an older snapshot than a list already showed comes
   *  back with the newer state, as `state().prompts` shows it. */
  async prompt(id: string): Promise<AgentPrompt> {
    const pin = this.need("prompts", "prompts");
    const ticket = this.promptList.ticket;
    const read = this.promptList.beginRead(id);
    try {
      let out: { prompt: AgentPrompt };
      try {
        out = await this.call<{ prompt: AgentPrompt }>(AGENT_CMD_PROMPT, { id }, pin);
      } catch (e) {
        this.observePresence();
        this.promptRefused(id, e, pin, ticket, read);
        this.changed();
        throw e;
      }
      const got = (out as { prompt?: { id?: unknown } } | null)?.prompt;
      if (got?.id !== id) throw new Error(`prompt ${id} is not shown: the agent answered with prompt ${String(got?.id)}`);
      const why = (await promptRefusal(out.prompt)) ?? promptStateDefect(out.prompt.state);
      if (why) throw new Error(`prompt ${id} is not shown: ${why}`);
      // Judged against the newest presence the reader has seen, whether or not a list read is out.
      this.observePresence();
      // A valid reply is evidence about its own runtime's prompt: a kept row of that runtime follows
      // it, even when the reply is not shown as the agent's current prompt below.
      this.promptList.record(id, out.prompt.state, pin.runtimeId);
      // A full read from a runtime presence has replaced, or one a call could not reach, is not shown.
      if (!this.promptList.holds(pin.runtimeId, ticket)) {
        this.changed();
        throw new Error(`prompt ${id} is not shown: it came from a runtime that is no longer the agent's`);
      }
      const ranked = this.promptList.observe(id, out.prompt.state, pin.runtimeId, ticket, read);
      this.changed();
      return { ...out.prompt, state: ranked ?? out.prompt.state };
    } finally {
      this.promptList.endRead(read);
    }
  }

  /** Answer a prompt with the digest of the content the caller rendered. The prompt is checked again
   *  before anything is sent: its content must hash to its digest and its options must not repeat an
   *  id, so the answer never names a digest the caller's content does not have (SPEC 13.22), and the
   *  option must be one of its options. A refusal that carries the prompt's state still moves the
   *  state on; a detail that is not a prompt state is dropped.
   *
   *  Resolves with a receipt for the process the answer went to: the state that process answered,
   *  and `current`, the prompt's state as the session holds it now, absent when presence has moved
   *  to another process since (that process's answer is not the agent's current state). */
  async answer(prompt: AgentPrompt, option: string, extra: AnswerExtra = {}): Promise<AnswerReceipt> {
    const pin = this.need("prompts", "prompts");
    // What is checked is what is sent: a copy taken before the first await, so a caller that changes
    // its prompt or its extra while the digest is computed cannot change the request. Only `note` and
    // `values` are taken from `extra`, whatever else the object carries.
    const held = answerSnapshot(prompt, option, extra);
    const why = await promptRefusal(held.prompt);
    if (why) throw new Error(`prompt ${held.prompt.id} is not answered: ${why}`);
    if (!held.prompt.content.options.some((o) => o.id === held.option)) throw new Error(`prompt ${held.prompt.id} is not answered: it has no option ${held.option}`);
    const id = held.prompt.id;
    const ticket = this.promptList.ticket;
    const read = this.promptList.beginRead(id);
    try {
      const out = await this.call<{ state: unknown }>(AGENT_CMD_PROMPT_ANSWER, { ...held.extra, id, digest: held.prompt.digest, option: held.option }, pin);
      const bad = promptStateDefect((out as { state?: unknown } | null)?.state);
      if (bad) throw new Error(`the answer to prompt ${id} was sent, but its reply is not used: ${bad}`);
      this.observePresence();
      // Two steps: the kept row of the answering runtime always follows the reply, and `current` is
      // filled only while that runtime still holds the agent's prompts.
      this.promptList.record(id, out.state, pin.runtimeId);
      const current = this.promptList.observe(id, out.state, pin.runtimeId, ticket, read);
      return { process: { uid: pin.uid, runtimeId: pin.runtimeId }, state: out.state as PromptState, ...(current ? { current } : {}) };
    } catch (e) {
      this.observePresence();
      this.promptRefused(id, e, pin, ticket, read);
      throw e;
    } finally {
      this.promptList.endRead(read);
      this.changed();
    }
  }

  /** What a refused `prompt` or `prompt-answer` says about the prompt list: a `prompt-state` detail is
   *  a snapshot to rank (SPEC 13.22), and `unavailable` means the session can't reach that runtime's
   *  prompts now, which retires the list ticket and says nothing about a process exit. Both apply to
   *  the runtime the call went to, never to one that replaced it. */
  private promptRefused(id: string, e: unknown, pin: ProcessPin, ticket: number, read: number): void {
    if (!(e instanceof CallRefused)) return;
    const runtime = e.process?.runtimeId ?? pin.runtimeId;
    if (e.code === "unavailable") return this.promptList.gone(runtime, messageOf(e));
    const detail = e.details?.find((d) => d.kind === AGENT_PROMPT_STATE_DETAIL);
    if (!detail) return;
    this.promptList.record(id, detail.state, runtime);
    this.promptList.observe(id, detail.state, runtime, ticket, read);
  }

  /** The seat's commands and skills. A reply from a process presence has replaced since the call
   *  was sent is not kept as the seat's, and rejects. */
  async commands(): Promise<CommandsOutput> {
    const pin = this.need("endpoint", "commands");
    const out = await this.call<CommandsOutput>(AGENT_CMD_COMMANDS, {}, pin);
    this.stillCurrent(pin, "its commands");
    this.extra = { ...this.extra, commands: out };
    this.changed();
    return out;
  }

  /** Throw when presence shows another process than `pin` now: a reply from the replaced one is not
   *  the seat's current state. */
  private stillCurrent(pin: ProcessPin, what: string): void {
    const now = pinOf(this.observePresence());
    if (!now || now.runtimeId !== pin.runtimeId || now.uid !== pin.uid)
      throw new Error(`${what} came from a process that is no longer the agent's, so they are not shown`);
  }

  async run(input: CommandInput): Promise<SentItem> {
    const pin = this.need("endpoint", "commands");
    return this.send("command", input.name, AGENT_CMD_COMMAND, { ...input }, pin);
  }

  /** Take a queued item out of the seat's queue, at the process that queued it. */
  cancel(id: string): Promise<SentItem | undefined> {
    return this.readItem(id, AGENT_CMD_COMMAND_CANCEL);
  }

  /** Read how far a sent item got, at the process that queued it. */
  follow(id: string): Promise<SentItem | undefined> {
    return this.readItem(id, AGENT_CMD_COMMAND_STATE);
  }

  /** Read the live harness's model choices without changing it or caching the answer across processes. */
  async modelChoices(input: ModelChoicesInput = {}): Promise<ModelChoicesOutput> {
    if (this.closed) throw new Error("the owner session is closed");
    const pin = this.need("setModel", "model choices");
    const out = await within(this.call<ModelChoicesOutput>(AGENT_CMD_MODEL_CHOICES, { ...input }, pin),
      this.readDeadlineMs, "the agent's model choices read");
    this.stillCurrent(pin, "its model choices");
    if (this.closed || out.runtime?.id !== pin.runtimeId) throw new Error("the model choices no longer match the session");
    return out;
  }

  async setModel(input: SetModelInput): Promise<SetModelOutput> {
    return this.call<SetModelOutput>(AGENT_CMD_SET_MODEL, { ...input }, this.need("setModel", "a model switch"));
  }

  async usage(): Promise<UsageOutput> {
    const pin = this.need("usage", "usage");
    const out = await this.call<UsageOutput>(AGENT_CMD_USAGE, {}, pin);
    this.stillCurrent(pin, "its usage");
    this.extra = { ...this.extra, usage: out };
    this.changed();
    return out;
  }

  /** Read the seat's native controls (SPEC 13.22 `native-controls`, revision 11), pinned to the
   *  process presence shows. `"catalog"` lists the kinds it serves. Any other kind reads the first page
   *  of its view, or with `next` the page after the last one held under the same revision. A `history`
   *  read names its session with `resourceId`, a row of the latest `sessions` view. A failed read
   *  rejects and leaves the view held as it was, marked stale; a refused or expired cursor leaves it
   *  to be read again from its first page. Resolves with the view as `state().native` shows it. */
  readNativeControls(kind: "catalog"): Promise<NativeCatalog>;
  readNativeControls(kind: NativeKind, opts?: { resourceId?: string; limit?: number; next?: boolean }): Promise<NativePanel>;
  async readNativeControls(kind: NativeKind | "catalog", opts: { resourceId?: string; limit?: number; next?: boolean } = {}): Promise<NativeCatalog | NativePanel> {
    return kind === "catalog" ? this.native.catalog() : this.native.page(kind, opts);
  }

  /** Carry out one native action on a row of the latest view of its kind (SPEC 13.22
   *  `native-action`), pinned to the process that view came from. Nothing is sent unless that row
   *  offers the action enabled. The session makes the key and never sends it twice. Rejects when the
   *  agent refused before anything ran. Otherwise resolves with the action's state: what the agent
   *  answered, or `unknown` when the reply was lost or failed after the hand-over. A sign-in's link is
   *  in the resolved state only, never in `state()`. */
  async runNativeAction<A extends NativeActionName>(action: A, resourceId: string, ...args: A extends keyof NativeActionArgs ? [NonNullable<NativeActionArgs[A]>] : []): Promise<NativeActionRead> {
    return this.native.act(action, resourceId, (args[0] ?? {}) as never);
  }

  /** Read how far an action this session sent got (SPEC 13.22 `native-action-state`), at the process
   *  that took it. An action whose process was replaced is answered from what the session holds,
   *  marked `gone`, and nothing is sent. */
  async readNativeActionState(key: string): Promise<NativeActionRead> {
    return this.native.actionState(key);
  }

  close(): void {
    this.closed = true;
    this.native.close();
    this.queue.close();
    for (const stop of this.stops) stop();
    this.listeners.clear();
  }

  private build(): SessionState {
    const presence = this.observePresence();
    this.queue.presence();
    const process = pinOf(presence);
    const stale = this.promptList.stale;
    const unreachable = this.promptList.unreachable();
    const closed = this.promptList.closed();
    const refused = this.log.refused + this.historyRefused;
    const waiting = this.log.waitingPayloads;
    const contradicted = this.log.contradicted + this.historyContradicted;
    return {
      ...(presence ? { presence } : {}), serves: servesOf(presence), ...(process ? { process } : {}),
      frames: this.log.frames(), gaps: this.log.gaps(), ...(waiting ? { payloadsWaiting: waiting } : {}), ...(refused ? { framesRefused: refused } : {}), ...(contradicted ? { payloadsContradicted: contradicted } : {}), prompts: this.promptList.open(), ...(unreachable.length ? { promptsUnreachable: unreachable } : {}), ...(closed.length ? { promptsClosed: closed } : {}), ...(stale ? { promptsStale: stale } : {}),
      sent: this.tracker.list(), readBack: this.sentList.rows(), ...(this.sentFresh(process) ? { readBackFresh: true } : {}),
      ...(this.sentList.stale ? { readBackStale: this.sentList.stale } : {}),
      options: this.optionList.options(), optionsUnlisted: this.optionList.unlisted(), ...(this.optionList.stale ? { optionsStale: this.optionList.stale } : {}), ...this.extra,
      native: this.native.state(),
      queue: this.queue.state(),
    };
  }

  private changed(): void {
    if (this.closed) return;
    const next = this.build();
    if (sameState(this.current, next)) return;
    this.current = next;
    for (const l of this.listeners) l(this.current);
  }

  /** A read of the session's own, bounded by its deadline. */
  private read<T>(command: string, pin: ProcessPin): Promise<T> {
    return within(this.call<T>(command, {}, pin), this.readDeadlineMs, `the agent's ${command} read`);
  }

  private need(flag: keyof Serves, what: string): ProcessPin {
    const p = this.transport.presence();
    const pin = pinOf(p);
    if (!servesOf(p)[flag] || !pin) throw new NotServed(`the agent does not serve ${what} now`);
    return pin;
  }

  private async call<T>(command: string, args: Record<string, unknown>, pin: ProcessPin): Promise<T> {
    return (await this.transport.call(command, args, pin)).data as T;
  }

  private sentFresh(current: ProcessPin | undefined): boolean {
    const source = this.sentSource;
    return !this.closed && current !== undefined && source?.pin.uid === current.uid &&
      source.pin.runtimeId === current.runtimeId && source.generation === (this.transport.credentialGeneration?.() ?? 0) &&
      this.sentList.holds(current.runtimeId) && !this.sentList.dirty;
  }

  /** Only a fresh list from the same process and credential can advance a late reply. */
  private currentSentRow(id: string, pin: ProcessPin, generation: number) {
    if (this.closed) return;
    const current = pinOf(this.observePresence());
    if (current?.uid === pin.uid && current.runtimeId === pin.runtimeId &&
        this.sentSource?.generation === generation && this.sentFresh(current)) return this.sentList.row(id);
  }

  /** Send a `turn` or `command` and track the id its reply names. A refusal whose effect is
   *  `executed` or `unknown`, a rejection that is not a {@link CallRefused} (whose effect is not
   *  known), and a reply that names no id or repeats an earlier send each leave the item in `sent`
   *  as `lost` and reject. Only a refusal that did not execute leaves no item. */
  private async send(kind: SentKind, label: string, command: string, args: Record<string, unknown>, pin: ProcessPin): Promise<SentItem> {
    const before = this.adoptionOrder;
    const previous = this.sentList.snapshot();
    const generation = this.transport.credentialGeneration?.();
    let answer;
    try {
      answer = await this.transport.call(command, args, pin);
    } catch (e) {
      const outcome = e instanceof CallRefused ? e.outcome : "unknown";
      if (outcome !== "not-executed") this.unconfirmed(kind, label, `${outcome === "executed" ? "the agent took it but its reply failed" : "it may have been queued"}: ${(e as Error).message}`);
      throw e;
    }
    const { data } = answer;
    const id = typeof data === "object" && data !== null && typeof (data as { id?: unknown }).id === "string" && (data as { id: string }).id.length > 0 ? (data as { id: string }).id : undefined;
    if (id !== undefined && !(previous?.runtime.id === pin.runtimeId && previous.items.some((i) => i.id === id))) {
      const held = this.tracker.get(id);
      const matches = answer.process.uid === pin.uid && answer.process.runtimeId === pin.runtimeId &&
        generation === this.transport.credentialGeneration?.() && (answer.generation === undefined || answer.generation === generation);
      if (!held) {
        // The first list may have skipped queued, so there was nothing to adopt.
        const listed = matches && this.currentSentRow(id, pin, generation ?? 0);
        this.pins.set(id, pin);
        const item = this.tracker.sent(id, kind, label, this.now());
        if (listed && listed.kind === kind) this.reconcileSent([listed]);
        this.changed();
        return this.tracker.get(id) ?? item;
      }
      const row = this.adopted.get(id);
      const source = this.pins.get(id);
      if (matches && row && row.order > before && !row.claimed && held.kind === kind &&
          source?.uid === pin.uid && source.runtimeId === pin.runtimeId) {
        row.claimed = true;
        return held;
      }
    }
    const why = id === undefined ? "the agent took it but its reply named no item id" : `the agent took it but its reply named ${id}, which an earlier item already has`;
    this.unconfirmed(kind, label, why);
    throw new Error(`the ${kind} cannot be followed: ${why}`);
  }

  private unconfirmed(kind: SentKind, label: string, message: string): void {
    this.tracker.unconfirmed(kind, label, this.now(), message);
    this.changed();
  }

  private unconfirmedSteer(text: string, steer: NonNullable<SentItem["steer"]>, e: Error): void {
    this.tracker.unconfirmed("steer", text, this.now(), `the words may have reached the turn, and the agent did not say whether it took them. Its read-back list shows whether they arrived. Sending them again is a new steer, which may hand them over twice: ${e.message}`, steer);
    this.changed();
  }

  private steered(id: string, text: string, state: CommandState, steer: NonNullable<SentItem["steer"]>, pin: ProcessPin, generation: number): SentItem {
    this.pins.set(id, pin);
    const item = this.tracker.steered(id, text, this.now(), state, steer);
    // The list may already have settled this steer while its pending reply was in flight.
    // Reconcile before notifying listeners, without asking the agent to steer again.
    if (item.state.kind === "taken" && item.steer?.key === steer.key) {
      const row = this.currentSentRow(id, pin, generation);
      if (row) this.reconcileSent([row]);
    }
    this.changed();
    return this.tracker.get(id) ?? item;
  }

  /** Read or cancel a sent item at the process that queued it. No process answering, for an item
   *  never seen to end, makes it `lost`; a cancel the seat already took reads its state. */
  private async readItem(id: string, command: string): Promise<SentItem | undefined> {
    const pin = this.pins.get(id);
    if (!pin) return this.tracker.get(id);
    if (command === AGENT_CMD_COMMAND_CANCEL && this.adopted.has(id)) {
      const now = pinOf(this.observePresence());
      if (!now || now.uid !== pin.uid || now.runtimeId !== pin.runtimeId)
        throw new NotServed("another process now serves the agent, not the one that queued this item, so it was not cancelled");
    }
    const generation = this.transport.credentialGeneration?.() ?? 0;
    try {
      const out = await this.call<{ state: CommandState }>(command, { id }, pin);
      return this.tracker.update(id, out.state);
    } catch (e) {
      // An aborted observation also reports unavailable, but its outcome is unknown.
      if (e instanceof CallRefused && e.code === "unavailable" && e.outcome === "not-executed") return this.tracker.unanswered(id, e.message);
      if (e instanceof CallRefused && e.code === "conflict" && command === AGENT_CMD_COMMAND_CANCEL) {
        // The conflict can be the last reply from the process. A cancelled item would have answered ok.
        const details = e.details?.filter((d) => d.kind === AGENT_COMMAND_STATE_DETAIL);
        const detail = details?.length === 1 ? details[0] : undefined;
        if (e.outcome === "not-executed" && e.process?.uid === pin.uid && e.process.runtimeId === pin.runtimeId &&
            (e.generation ?? generation) === generation && (this.transport.credentialGeneration?.() ?? 0) === generation &&
            detail && Object.keys(detail).length === 2) {
          const state = conflictState(detail.state);
          if (state && state.kind !== "taken" && state.kind !== "cancelled") return this.tracker.update(id, state);
        }
        return this.readItem(id, AGENT_CMD_COMMAND_STATE);
      }
      throw e;
    } finally {
      this.changed();
    }
  }
}

/** Open a session over `transport`: it follows both rails live, reads the retained history once,
 *  and reads the prompt list whenever presence shows it changed. `now` is the wall clock items show;
 *  `elapsed` is the monotonic clock a steer key's age is measured on, `performance.now()` unless a
 *  host passes one. A wall clock set back never makes an expired key young. */
export function openSession(transport: SessionTransport, opts: { now?: () => number; readDeadlineMs?: number; elapsed?: () => number } = {}): OwnerSession {
  // A steer key's age is measured on `elapsed`, never on `now`: a wall clock can be set back.
  const session = new OwnerSession(transport, opts.now ?? Date.now, opts.readDeadlineMs, opts.elapsed);
  void session.loadHistory();
  void session.refreshPrompts();
  void session.refreshSent();
  void session.refreshOptions();
  return session;
}
