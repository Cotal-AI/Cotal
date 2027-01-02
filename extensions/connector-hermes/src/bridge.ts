/**
 * The Hermes adapter bridge, a local server the in-gateway Python plugin connects
 * to. It is the half of the integration that connector-core's one-shot control socket (used for
 * presence hooks, via the relay.ts pattern) can't do: a **persistent, bidirectional** channel so
 * the sidecar can *push* inbound mesh messages into a live gateway turn (wake / queue / interrupt)
 * and the plugin can route turn replies + cotal_* tool calls back out over the same {@link MeshAgent}.
 *
 * Wire format: newline-delimited JSON, both directions. The first frame on a connection must be a
 * subscribe. On Unix it carries a derived bridge token and the socket sits in a private directory.
 * On Windows the owner-only pipe runs the control exchange using the derived key before subscribe.
 *
 *   Python → sidecar
 *     {t:"subscribe", token, nativeTasks?, nativeCheckpoints?} adapter: start receiving inbound pushes
 *     {t:"delivered", recvKey}                 adapter: turn accepted delivery <recvKey> → ack it on the stream
 *     {t:"deferred", recvKey}                  adapter: the host would not take delivery <recvKey> →
 *                                              leave it unacked, offer it again after DEFER_MS
 *     {t:"reply", target, text, replyTo?, contextId?}
 *                                              adapter: route a turn's reply back to its origin,
 *                                              answering message <replyTo> in conversation <contextId>
 *     {t:"tool", id, name, args, contextId?, peerId?}
 *                                              tools: invoke a cotal_* tool (full shared surface);
 *                                              a question it asks carries <contextId>, this call
 *                                              only; a DM to <peerId>, whose session it runs in,
 *                                              answers that peer
 *     {t:"turn_taken", id} | {t:"turn_refused", id, error}
 *                                              adapter: the gateway took turn <id>, or did not
 *     {t:"turn_done", id, outcome, session?}   adapter: the gateway finished turn <id>, which called
 *                                              the model in Hermes session <session>, sent before
 *                                              the busy count without it
 *     {t:"busy", count}                        adapter: Cotal messages and turns in progress, sent on
 *                                              every subscribe and every change
 *     {t:"answer", id, ok, data?, error?}      adapter: the answer to request <id>
 *     {t:"approval", id, session, command, description, tool, toolCallId?, choices, note, timeoutMs}
 *                                              adapter: a command waits for the owner's approval
 *                                              (src/approvals.ts)
 *     {t:"approval_end", session, outcome}     adapter: the oldest approval waiting in <session>
 *                                              stopped waiting
 *     {t:"clarify", id, session, question, choices, multiple, timeoutMs}
 *                                              adapter: the model asks the owner a question
 *                                              (src/clarify.ts)
 *     {t:"clarify_end", id, resolved}          adapter: Hermes stopped waiting on question <id>,
 *                                              with the answer sent (resolved) or without it
 *     {t:"delta", key, text}                   adapter: text a reply added under stream <key> while
 *                                              the model wrote it (plugin/cotal/streams.py)
 *     {t:"delta_end", key}                     adapter: stream <key> ended with no saved response
 *
 *   sidecar → Python
 *     {t:"incoming", msg}                      push one buffered mesh message (for handle_message)
 *     {t:"turn", id, text, images?}            a turn in the user's own words, run in the
 *                                              adapter's operator chat (see submitTurn)
 *     {t:"interrupt"|"usage"|"commands", id}   a request the adapter answers (see ask)
 *     {t:"model", id, model?, variant?}        the owner's set-model (plugin/cotal/model_switch.py)
 *     {t:"room", id, msg}                      whether the gateway has room for a message, asked without
 *                                              its text before it is taken (src/chat-room.ts)
 *     {t:"native", id, kind, key?, offset?, limit?}
 *                                              a native read (plugin/cotal/native.py)
 *     {t:"native_act", id, action, key, title?, archived?}
 *                                              the owner's session write (plugin/cotal/native.py)
 *     {t:"tool_result", id, ok, text?, isError?, error?}   reply to a {t:"tool"} request
 *     {t:"approval_answer", id, choice, reason?}   the owner's answer to approval <id>
 *     {t:"clarify_answer", id, response}       the reply Hermes hands the model for question <id>
 *
 * Delivery is **serial + ack-on-surface**: the sidecar pushes the oldest buffered message, waits
 * for the adapter's `delivered`, then `drainInbox(1)` acks exactly that message before pushing the
 * next. A crash before `delivered` redelivers — nothing is lost, matching the stream-backed inbox
 * contract. (One adapter connection at a time; a fresh `subscribe` supersedes the previous.)
 *
 * Tool calls are dispatched generically over {@link cotalToolSpecs} (looked up by name), so this
 * bridge never has to enumerate the surface — full parity by construction.
 *
 * One gateway runs many sessions over this one seat, so correlation is per frame, never the seat's
 * single context id: the plugin stamps each question with its own `contextId`, and an incoming DM
 * carries `answersQuestion` when it copies one from the peer the question went to, so the adapter
 * can run it in the session that asked (see replies.py).
 */
import { createServer, type Socket } from "node:net";
import { existsSync, unlinkSync } from "node:fs";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { CONTROL_SERVER_AUTH_DEADLINE_MS, MAX_CONTROL_REQUEST_BYTES, assertControlSocketDir, serverExchange, type ControlEndpoint } from "@cotal-ai/core";
import type { TurnImage } from "@cotal-ai/core";
import { bridgeSleep, createTurnDesk, type GatewaySleep } from "./bridge-turns.js";
import { chatRoom } from "./chat-room.js";
import {
  CommandRefused,
  cotalToolSpecs,
  fmtReplyExcerpt,
  parseToolArgs,
  type MeshAgent,
  type AgentConfig,
  type Correlation,
  type InboxItem,
  type CotalToolSpec,
} from "@cotal-ai/connector-core";

export type ListenBridgePipe = (path: string, accept: (socket: Socket) => void, failed: (error: Error) => void) => () => Promise<void>;

/** Reply routing target the adapter derives from a turn's session/chat id. */
interface ReplyTarget {
  channel?: string;
  /** Peer instance id (or name) for a DM/anycast reply. */
  peerId?: string;
}

/** How long a delivery the host would not take waits before it is offered again. */
const DEFER_MS = 30_000;

/** An optional string field of a frame; anything else is absent. */
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function log(msg: string): void {
  process.stderr.write(`[cotal-hermes/bridge] ${msg}\n`);
}

/** The inbox item, flattened for the Python side (handle_message builds a MessageEvent from it). */
function wireItem(agent: MeshAgent, i: InboxItem): Record<string, unknown> {
  return {
    id: i.id,
    // #624: the opaque per-delivery receive key. The sidecar echoes this back on `delivered`, so
    // the bridge can ack THIS delivery. For an id-less message the wire id is "", which the
    // delivered guard below would treat as falsy and never match: the bridge would wedge forever
    // after surfacing one empty-id message. The receive key is never "" and never a dedup key.
    recvKey: i.recvKey,
    ts: i.ts,
    kind: i.kind,
    channel: i.channel,
    service: i.service,
    fromId: i.fromId,
    fromName: i.fromName,
    fromRole: i.fromRole,
    mentions: i.mentions,
    mentionsMe: i.mentionsMe,
    // Backfilled on join: the sidecar frames it as history, as connector-core's fmtItem does.
    // Without it a restart replays every retained mention as a live turn (#2205).
    historical: i.historical,
    text: i.text,
    replyTo: i.replyTo,
    replyExcerpt: fmtReplyExcerpt(i),
    contextId: i.contextId,
    // The delivery daemon's notice about a role request or a mention this seat sent: the sidecar
    // labels it as the mesh's own word and gives it no chat to answer in.
    notice: i.notice,
    // The DM answers a question this seat asked, from the peer it asked: only then may the adapter
    // route it by its contextId (see MeshAgent.answersQuestion).
    answersQuestion: agent.answersQuestion(i),
  };
}

/** A request the adapter answers. */
export type BridgeRequest = "interrupt" | "usage" | "commands" | "model" | "model_choices" | "native" | "native_act" | "fork_source" | "session_command" | "busy_mode" | "skills_apply" | "skills_list" | "sleep_check" | "room";

/** The refusal codes an adapter answer may carry. */
const REFUSALS = new Set(["bad-request", "not-found", "failed-precondition"]);
export type GatewayRefusal = "bad-request" | "not-found" | "failed-precondition";

/** The adapter ran a request and the gateway refused it with nothing changed, for the reason `code`. */
export class GatewayRefused extends Error {
  override readonly name = "GatewayRefused";
  constructor(readonly code: GatewayRefusal, message: string) {
    super(message);
  }
}

/** How the gateway finished a turn: its own `success`, `failure` or `cancelled`, and the Hermes session
 *  the turn called the model in, absent when it called none. */
export interface TurnEnd {
  outcome: string;
  session?: string;
}

export interface BridgeServer {
  /** Stop accepting, end every accepted connection, and resolve once the server has closed. */
  close(): Promise<void>;
  shutdownGateway(): void;
  /** Hand the gateway a turn in the user's own words, once: it waits for an adapter to subscribe,
   *  and resolves when the gateway took it. It rejects with {@link CommandRefused} when the gateway
   *  refused it. A turn handed to an adapter that disconnects before it answers is not handed again,
   *  because whether the gateway started it cannot be known. `ended` runs once when a turn that was
   *  not refused is over, without an end when the gateway went idle and told none. */
  submitTurn(text: string, images?: readonly TurnImage[], ended?: (end?: TurnEnd) => void): Promise<void>;
  /** What the next turn waits for before it is taken, or undefined. */
  beforeTurn(): Promise<void> | undefined;
  /** Ask the subscribed adapter to run a request on the gateway, with `args` beside its id,
   *  resolving with its answer's data. Rejects when no adapter is subscribed, or it fails or
   *  disconnects before it answers. A failure whose cause the adapter names comes as a
   *  {@link GatewayRefused}. A read may abandon its pending reply on abort; this does not cancel
   *  work already handed to the adapter. */
  ask(request: BridgeRequest, args?: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  /** An adapter is subscribed, the gateway has no Cotal message or turn in progress, and no turn
   *  waits for its answer. */
  idle(): boolean;
  /** No delivery has been sent to the adapter but not yet reflected in its busy count. */
  skillIdle(): boolean;
  connected(): boolean;
  sleepRefusal(): string | undefined;
  /** Ask the gateway whether it could sleep now. It goes on taking turns. */
  askSleep(): Promise<GatewaySleep>;
  checkSleep(): Promise<string | undefined>;
  /** The gateway confirmed it is idle and takes nothing new until {@link releaseSleep}. */
  readonly quiet?: boolean;
  releaseSleep(): void;
  /** The subscribed adapter confirmed it can read native Tasks. */
  readonly nativeTasks?: boolean;
  /** The subscribed adapter confirmed it can read native Checkpoints. */
  readonly nativeCheckpoints?: boolean;
  readonly nativeMcpWrites?: boolean;
  /** Watch the subscribed adapter for a completed operator turn once Checkpoints can be read. */
  watchCheckpoints(changed: () => void): void;
  /** Send the owner's answer to an approval or a question to the subscribed adapter. False when
   *  none is. */
  answerPrompt(answer: { t: "approval_answer"; id: string; choice: string; reason?: string } | { t: "clarify_answer"; id: string; response: string }): boolean;
}

/** What the bridge tells its owner. */
interface BridgeEvents {
  skillsPending?(): boolean;
  beforeTurn?(): Promise<void> | undefined;
  /** An authenticated adapter subscribed. */
  onSubscribe?(): void;
  /** The bridge may have become {@link BridgeServer.idle}. */
  onIdle?(): void;
  /** The subscribed adapter sent an `approval` or `approval_end` frame. */
  onApproval?(frame: Record<string, unknown>): void;
  /** The subscribed adapter sent a `clarify` or `clarify_end` frame. */
  onClarify?(frame: Record<string, unknown>): void;
  /** The subscribed adapter sent a `delta` frame (text set) or a `delta_end` frame (text absent). */
  onDelta?(key: string, text?: string): void;
}

/** The token the adapter presents in its first frame: HMAC-SHA256 keyed with the UTF-8 bytes of the
 *  launch's control key over `cotal-hermes-bridge/<version>`, base64url without padding. Derived so
 *  the control key never crosses the bridge socket, and versioned so an adapter of another release
 *  is refused rather than accepted. The Python adapter computes the same value (control_exchange.py). */
export function bridgeToken(control: Pick<ControlEndpoint, "token" | "version">): string {
  return createHmac("sha256", Buffer.from(control.token, "utf8")).update(`cotal-hermes-bridge/${control.version}`, "utf8").digest("base64url");
}

/** Constant-time match of a presented token against the expected one's SHA-256, so a non-string or
 *  wrong-length value can never throw `timingSafeEqual` or leak its length through timing. */
function tokenMatches(presented: unknown, digest: Buffer): boolean {
  if (typeof presented !== "string") return false;
  return timingSafeEqual(createHash("sha256").update(presented).digest(), digest);
}

/** Read newline-delimited JSON frames off one accepted connection and hand each to `onFrame`, once
 *  the first frame has authenticated the connection as the subscribe carrying the bridge token. A
 *  connection that sends anything else first, an oversized or malformed frame before it, or nothing
 *  before the deadline, is destroyed. */
function readFrames(sock: Socket, digest: Buffer | undefined, onFrame: (frame: Record<string, unknown>) => void): void {
  let buf = "";
  let authenticated = digest === undefined;
  sock.setEncoding("utf8");
  // ABSOLUTE deadline (not an idle timeout) on an unauthenticated connection — a slow-loris
  // dribbling one byte at a time must not camp on the socket forever. Cleared the instant the
  // first frame is in hand (successful or not: either way the connection is decided).
  const deadline = digest ? setTimeout(() => sock.destroy(), CONTROL_SERVER_AUTH_DEADLINE_MS) : undefined;
  deadline?.unref?.();
  const dropUnauthenticated = (): void => {
    clearTimeout(deadline);
    log("bridge: dropped an unauthenticated connection");
    sock.destroy();
  };
  sock.on("data", (d) => {
    buf += d;
    if (!authenticated && buf.length > MAX_CONTROL_REQUEST_BYTES) {
      // oversized pre-auth frame — drop hard, never half-close (it keeps spewing)
      dropUnauthenticated();
      return;
    }
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let frame: Record<string, unknown> = {};
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        if (!authenticated) {
          dropUnauthenticated();
          return;
        }
        log(`malformed frame dropped`);
        continue;
      }
      if (!authenticated) {
        // The first frame off an unauthenticated connection must be the subscribe carrying the
        // bridge token — anything else (a wrong/missing token, or any other frame type) is
        // dropped before `adapter` can be assigned or `onTool` reached.
        if (frame.t !== "subscribe" || !tokenMatches(frame.token, digest!)) {
          dropUnauthenticated();
          return;
        }
        clearTimeout(deadline);
        authenticated = true;
        // This same subscribe frame is also the subscribe — handleFrame's "subscribe" case
        // assigns `adapter` and pumps the queue.
        onFrame(frame);
        continue;
      }
      onFrame(frame);
    }
  });
  sock.on("close", () => clearTimeout(deadline));
}

function readWindowsFrames(sock: Socket, control: ControlEndpoint, subscribe: (frame: Record<string, unknown>) => void, onFrame: (frame: Record<string, unknown>) => void): void {
  serverExchange(sock, { ...control, token: bridgeToken(control) }, ({ request, seal }) => {
    let frame: Record<string, unknown> | undefined;
    try { frame = JSON.parse(request); } catch { /* A malformed request cannot subscribe. */ }
    if (frame?.t !== "subscribe") { sock.destroy(); return; }
    sock.write(seal("{}").line);
    readFrames(sock, undefined, (next) => { if (next.t !== "subscribe") onFrame(next); });
    subscribe(frame);
  });
}

/** Hand one of the subscribed adapter's approval, question or stream frames to its handler. */
function adapterEvent(frame: Record<string, unknown>, events: BridgeEvents): void {
  if (frame.t === "approval" || frame.t === "approval_end") events.onApproval?.(frame);
  else if (frame.t === "clarify" || frame.t === "clarify_end") events.onClarify?.(frame);
  else if (typeof frame.key === "string" && frame.key) {
    if (frame.t === "delta_end") events.onDelta?.(frame.key);
    else if (typeof frame.text === "string") events.onDelta?.(frame.key, frame.text);
  }
}

/** Settle the request or turn the desk holds from the adapter's answer to it. */
function deskFrame(sock: Socket, frame: Record<string, unknown>, desk: ReturnType<typeof createTurnDesk>): void {
  if (frame.t === "answer") {
    if (frame.ok === true) desk.settleRequest(sock, frame.id, { data: (frame.data ?? {}) as Record<string, unknown> });
    else {
      const message = String(frame.error ?? "the gateway did not say why");
      const code = frame.code;
      desk.settleRequest(sock, frame.id, { error: typeof code === "string" && REFUSALS.has(code) ? new GatewayRefused(code as GatewayRefusal, message) : new Error(message) });
    }
  } else if (frame.t === "turn_done") {
    const session = str(frame.session);
    desk.endTurn(frame.id, { outcome: String(frame.outcome), ...(session !== undefined ? { session } : {}) });
  } else if (frame.t === "turn_taken") desk.settleTurn(frame.id);
  else desk.settleTurn(frame.id, new CommandRefused("failed-precondition", `the gateway did not take the turn: ${String(frame.error)}`));
}

/** Bind the bridge's shared tool surface. The frame arguments have not been validated against
 *  the published descriptor yet. Refuse unmodelled keys here before entering its correlation.
 *
 *  `cotal_inbox` takes the caller's arguments, and the bridge adds `scope: "pull-only"`: a pull of quiet
 *  traffic cannot race the connector's automatic per-turn delivery ack, and a peek clears nothing. */
function bridgeTools(agent: MeshAgent, config: AgentConfig) {
  const specs = new Map<string, CotalToolSpec>(cotalToolSpecs(config, "hermes", undefined, undefined, undefined, undefined, true).map((s) => [s.name, s]));
  return async (name: string, args: Record<string, unknown>, correlation: Correlation): Promise<{ text: string; isError: boolean }> => {
    const spec = specs.get(name);
    if (!spec) throw new Error(`unknown cotal tool: ${name}`);
    const caller = parseToolArgs(spec, args);
    const a = name === "cotal_inbox" ? { ...caller, scope: "pull-only" } : caller;
    const r = await agent.withCorrelation(correlation, () => spec.run(agent, config, a));
    return { text: r.text, isError: !!r.isError };
  };
}

function sendAtTurnBoundary(events: BridgeEvents, send: () => void): void {
  const settling = events.beforeTurn?.();
  if (settling) void settling.then(send);
  else send();
}

function sendFrame(sock: Socket, frame: Record<string, unknown>): void {
  try {
    sock.write(JSON.stringify(frame) + "\n");
  } catch (e) {
    log(`write failed: ${(e as Error).message}`);
  }
}

function listenBridge(socketPath: string, control: ControlEndpoint, listenPipe: ListenBridgePipe | undefined,
  handle: (sock: Socket, frame: Record<string, unknown>) => void, disconnected: (sock: Socket) => void,
  subscribed: (sock: Socket) => boolean,
): () => Promise<void> {
  const digest = createHash("sha256").update(bridgeToken(control)).digest();
  const accepted = new Set<Socket>();
  const accept = (sock: Socket): void => {
    accepted.add(sock);
    const onFrame = (frame: Record<string, unknown>): void => handle(sock, frame);
    if (listenPipe) readWindowsFrames(sock, control, onFrame, (frame) => { if (subscribed(sock)) onFrame(frame); });
    else readFrames(sock, digest, onFrame);
    sock.on("close", () => { accepted.delete(sock); disconnected(sock); });
    sock.on("error", () => {});
  };
  const closeListener = listenPipe
    ? listenPipe(socketPath, accept, (error) => { log(`bridge pipe failed: ${error.message}`); process.exit(1); })
    : listenUnixBridge(socketPath, accept);
  if (listenPipe) log(`listening: ${socketPath}`);
  return () => {
    // Subscriptions stay connected until the gateway exits.
    const closed = closeListener();
    for (const sock of accepted) sock.destroy();
    return closed;
  };
}

/** Start the adapter bridge. Returns a handle whose `close()` stops the server. `control` is the
 *  launch's control endpoint; the first frame must carry {@link bridgeToken} of its key. */
export function startBridgeServer(agent: MeshAgent, config: AgentConfig, socketPath: string, control: ControlEndpoint, events: BridgeEvents = {}, listenPipe?: ListenBridgePipe): BridgeServer {
  assertControlSocketDir(socketPath);

  if (process.platform !== "win32" && existsSync(socketPath)) {
    try {
      unlinkSync(socketPath); // clear a stale socket from a dead predecessor
    } catch {
      /* ignore */
    }
  }

  const onTool = bridgeTools(agent, config);

  /** The single subscribed adapter connection, and the id we're currently awaiting an ack for. */
  let adapter: Socket | undefined;
  let adapterNativeTasks = false;
  let adapterNativeCheckpoints = false;
  let adapterNativeMcpWrites = false;
  let awaitingId: string | undefined;
  let awaitingDelivery = false;
  /** Counts pushes, so a take that answers after a fresh `subscribe` sends nothing. */
  let pushes = 0;
  /** Receive keys of deliveries the host would not take, each held back until its timer frees it. */
  const deferred = new Set<string>();
  /** Cotal messages and turns the subscribed adapter has in progress, as it last reported. Unset from
   *  its subscribe until its first report: a turn may be running then, so the bridge is not idle. */
  let busy: number | undefined;
  let pendingOutbound = 0;
  const sleep = bridgeSleep(() => adapter, () => ({ busy, awaitingId, desk, pendingOutbound }), () => { pump(); maybeIdle(); });

  /** Push the oldest buffered message to the adapter, one at a time. Acks happen only on the
   *  adapter's `delivered` (see below), so a turn that never surfaces a message redelivers it. A
   *  deferred one waits out its delay, and one that its chat has no room for waits for the chat, while
   *  the messages behind them go first. A role request is pushed only once its take is recorded (SPEC
   *  §8.1); one whose take is refused gives way to the next. */
  const pump = (): void => {
    if (sleep.held || !adapter || awaitingId || ((busy ?? 0) !== 0 && events.skillsPending?.())) return;
    const inbox = agent.inboxPreview("automatic");
    const next = room.next(inbox, (i) => deferred.has(i.recvKey));
    if (!next) return;
    const to = adapter;
    const push = ++pushes;
    awaitingId = next.recvKey;
    void room.has(next, inbox, { ...wireItem(agent, next), text: "" }).then((has) => {
      if (push !== pushes || adapter !== to || !has) return [];
      return agent.takeChosen("automatic", (preview) => preview.filter((i) => i.recvKey === next.recvKey));
    }).then(([shown]) => {
      if (push !== pushes || adapter !== to) return;
      if (!shown) {
        awaitingId = undefined;
        pump();
        return;
      }
      sendAtTurnBoundary(events, () => {
        if (push !== pushes || adapter !== to) return;
        awaitingDelivery = true;
        sendFrame(to, { t: "incoming", msg: wireItem(agent, shown) });
      });
    }, (e: Error) => {
      if (push !== pushes || adapter !== to) return;
      log(`a message was not pushed: ${e.message}`);
      defer();
    });
  };

  /** Hold the delivery in flight back for a while: it stays buffered and unacked. */
  const defer = (): void => {
    const key = awaitingId!;
    deferred.add(key);
    awaitingId = undefined;
    awaitingDelivery = false;
    setTimeout(() => {
      deferred.delete(key);
      pump();
    }, DEFER_MS).unref();
    pump();
  };

  let checkpointChanged: (() => void) | undefined, checkpointPending = false;
  const idle = (): boolean => !sleep.held && adapter !== undefined && busy === 0 && desk.pending() === 0;
  const skillIdle = (): boolean => idle() && !awaitingDelivery;
  const maybeIdle = (): void => {
    if (idle()) desk.endTurns();
    if (checkpointPending && idle()) {
      checkpointPending = false;
      checkpointChanged?.();
    }
    events.onIdle?.();
    if (busy === 0) pump();
  };
  const desk = createTurnDesk(() => adapter, sendFrame, maybeIdle);
  const room = chatRoom((msg) => desk.ask("room", { msg }), () => pump());

  agent.on("incoming", () => pump());
  // The Stop→idle batch flush (see the hook handle): an idle gateway has nothing in flight, so a
  // wake is just another reason to drain whatever is buffered.
  agent.on("wake", () => pump());

  const onReply = async (target: ReplyTarget, text: string): Promise<void> => {
    if (!text.trim()) return;
    if (target.channel) await agent.send(text, target.channel);
    else if (target.peerId) await agent.dm(target.peerId, text);
  };

  const handleFrame = async (sock: Socket, frame: Record<string, unknown>): Promise<void> => {
    if (frame.t !== "subscribe" && sock !== adapter) return;
    switch (frame.t) {
      case "subscribe":
        if (adapter && adapter !== sock) adapter.destroy();
        adapter = sock;
        adapterNativeTasks = frame.nativeTasks === true;
        adapterNativeCheckpoints = frame.nativeCheckpoints === true;
        adapterNativeMcpWrites = frame.nativeMcpWrites === true;
        checkpointPending = false;
        awaitingId = undefined;
        awaitingDelivery = false;
        busy = undefined;
        pushes++;
        log("adapter subscribed");
        events.onSubscribe?.();
        if (!sleep.held) desk.pushTurns();
        pump();
        return;
      case "approval":
      case "approval_end":
      case "clarify":
      case "clarify_end":
      case "delta":
      case "delta_end":
        adapterEvent(frame, events);
        return;
      case "busy":
        if (typeof frame.count !== "number") return;
        busy = frame.count;
        if (adapterNativeCheckpoints && frame.checkpointsChanged === true) checkpointPending = true;
        if (busy === 0) maybeIdle();
        return;
      case "answer":
      case "turn_taken":
      case "turn_refused":
      case "turn_done":
        deskFrame(sock, frame, desk);
        return;
      case "delivered":
        // Address by the receive key the sidecar echoes (NOT the wire id: an id-less message's
        // id is "", which the old truthiness guard silently never matched).
        if (typeof frame.recvKey === "string" && frame.recvKey !== "" && frame.recvKey === awaitingId) {
          // Ack exactly the surfaced message — but ONLY if it's still the front. MeshAgent
          // force-evicts (and acks) from the FRONT at MAX_INBOX, so a large ambient burst during a
          // long turn can already have evicted our in-flight item; draining the front then would
          // mis-ack a newer, unsurfaced message (losing it). If the front is no longer ours, the
          // overflow already acked it — just resync and let pump() surface the new front.
          agent.drainInboxDeliveries([awaitingId]);
          awaitingId = undefined;
          awaitingDelivery = false;
          if (busy === 0 && events.skillsPending?.()) maybeIdle();
          pump();
        }
        return;
      case "deferred":
        // The host would not run it where it belongs (see adapter.py).
        if (typeof frame.recvKey === "string" && frame.recvKey !== "" && frame.recvKey === awaitingId) defer();
        return;
      case "reply":
        pendingOutbound++;
        try {
          await agent.withCorrelation({ replyTo: str(frame.replyTo), contextId: str(frame.contextId) }, () =>
            onReply((frame.target ?? {}) as ReplyTarget, String(frame.text ?? "")),
          );
        } catch (e) {
          log(`reply failed: ${(e as Error).message}`);
        } finally {
          pendingOutbound--;
        }
        return;
      case "tool": {
        const id = frame.id;
        pendingOutbound++;
        try {
          const { text, isError } = await onTool(String(frame.name), (frame.args ?? {}) as Record<string, unknown>, {
            contextId: str(frame.contextId),
            peerId: str(frame.peerId),
          });
          sendFrame(sock, { t: "tool_result", id, ok: true, text, isError });
        } catch (e) {
          sendFrame(sock, { t: "tool_result", id, ok: false, error: (e as Error).message });
        } finally {
          pendingOutbound--;
        }
        return;
      }
      default:
        log(`unknown frame: ${JSON.stringify(frame).slice(0, 120)}`);
    }
  };

  const close = listenBridge(socketPath, control, listenPipe, (sock, frame) => { void handleFrame(sock, frame); }, (sock) => {
    if (sock === adapter) {
      adapter = undefined;
      awaitingId = undefined;
      awaitingDelivery = false;
      log("adapter disconnected");
    }
    desk.connectionClosed(sock);
  }, (sock) => sock === adapter);

  return {
    ...sleep.bridge,
    beforeTurn: () => events.beforeTurn?.(),
    submitTurn: (text, images, ended) => sleep.held ? Promise.reject(new CommandRefused("failed-precondition", "Hermes is quiescing")) : desk.submitTurn(text, images, ended),
    // Nothing is sent while the gateway prepares to sleep, except the owner's stop.
    ask: (request, args, signal) => sleep.held && request !== "interrupt"
      ? Promise.reject(new GatewayRefused("failed-precondition", "Hermes is quiescing")) : desk.ask(request, args, signal),
    get quiet() { return sleep.confirmed; },
    get nativeTasks() { return adapter !== undefined && adapterNativeTasks; },
    get nativeCheckpoints() { return adapter !== undefined && adapterNativeCheckpoints; },
    get nativeMcpWrites() { return adapter !== undefined && adapterNativeMcpWrites; },
    shutdownGateway() {
      if (adapter) sendFrame(adapter, { t: "shutdown" });
    },
    idle: () => events.skillsPending?.() ? skillIdle() : idle(),
    skillIdle,
    watchCheckpoints(changed) { checkpointChanged = changed; },
    answerPrompt(answer) {
      if (!adapter) return false;
      sendFrame(adapter, answer);
      return true;
    },
    close,
  };
}

function listenUnixBridge(path: string, accept: (socket: Socket) => void): () => Promise<void> {
  const server = createServer(accept);
  let bound = false;
  server.on("error", (error) => {
    log(`server error: ${error.message}`);
    if (!bound) process.exit(1);
  });
  server.listen(path, () => { bound = true; log(`listening: ${path}`); });
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
}
