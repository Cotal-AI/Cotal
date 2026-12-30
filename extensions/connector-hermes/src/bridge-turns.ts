/**
 * The bridge's turn and request bookkeeping: turns handed to the gateway in the user's own words, and
 * requests the adapter answers, each tracked by frame id until the adapter answers it or the
 * connection it went to closes. See bridge.ts for the frames.
 */
import type { Socket } from "node:net";
import type { TurnImage } from "@cotal-ai/core";
import { CommandRefused } from "@cotal-ai/connector-core";
import type { BridgeServer, TurnEnd } from "./bridge.js";

type Answer = { data?: Record<string, unknown>; error?: Error };

interface TurnDesk extends Pick<BridgeServer, "submitTurn" | "ask"> {
  /** Send every turn not yet sent to the subscribed adapter. */
  pushTurns(): void;
  settleTurn(id: unknown, error?: Error): void;
  /** The gateway finished a turn it took. */
  endTurn(id: unknown, end?: TurnEnd): void;
  /** The gateway has nothing in progress, so every turn it took is over, told or not. */
  endTurns(): void;
  settleRequest(from: Socket, id: unknown, answer: Answer): void;
  /** Settle every turn and request that went to `sock`, which closed before it answered. */
  connectionClosed(sock: Socket): void;
  /** Turns not yet answered by the gateway. */
  pending(): number;
  pendingRequests(): number;
}

/** `adapter` returns the subscribed adapter connection, if any; `onIdle` runs after a turn settles. */
export function createTurnDesk(
  adapter: () => Socket | undefined,
  sendFrame: (sock: Socket, frame: Record<string, unknown>) => void,
  onIdle: () => void,
): TurnDesk {
  /** Turns not yet answered by the gateway, by id; `to` is the adapter connection a turn went to. */
  const turns = new Map<string, { text: string; images: readonly TurnImage[]; to?: Socket; settle: (error?: Error) => void }>();
  /** Who to tell when a turn is over, by the turn's id. It outlives the adapter connection: a gateway
   *  that reconnects can still finish the turn. */
  const ends = new Map<string, (end?: TurnEnd) => void>();
  /** Requests not yet answered, by id, each sent to the adapter connection `to`. */
  const requests = new Map<string, { to: Socket; settle: (answer: Answer) => void }>();
  let frameIds = 0;

  const pushTurns = (): void => {
    const to = adapter();
    if (!to) return;
    for (const [id, turn] of turns) {
      if (turn.to) continue;
      turn.to = to;
      sendFrame(to, { t: "turn", id, text: turn.text, ...(turn.images.length ? { images: turn.images } : {}) });
    }
  };
  const settleTurn = (id: unknown, error?: Error): void => {
    const turn = typeof id === "string" ? turns.get(id) : undefined;
    if (!turn) return;
    turns.delete(id as string);
    if (error instanceof CommandRefused) ends.delete(id as string);
    turn.settle(error);
    onIdle();
  };
  const endTurn = (id: unknown, end?: TurnEnd): void => {
    const ended = typeof id === "string" ? ends.get(id) : undefined;
    if (!ended) return;
    ends.delete(id as string);
    ended(end);
  };
  const settleRequest = (from: Socket, id: unknown, answer: Answer): void => {
    const request = typeof id === "string" ? requests.get(id) : undefined;
    if (request?.to !== from) return;
    requests.delete(id as string);
    request.settle(answer);
  };

  return {
    pushTurns,
    settleTurn,
    settleRequest,
    endTurn,
    endTurns() {
      for (const id of [...ends.keys()]) endTurn(id);
    },
    submitTurn(text, images = [], ended) {
      return new Promise<void>((resolve, reject) => {
        const id = `turn-${++frameIds}`;
        turns.set(id, { text, images, settle: (error) => (error ? reject(error) : resolve()) });
        if (ended) ends.set(id, ended);
        pushTurns();
      });
    },
    ask(request, args, signal) {
      return new Promise((resolve, reject) => {
        const to = adapter();
        if (!to) return reject(new Error("the gateway's cotal adapter is not connected"));
        signal?.throwIfAborted();
        const id = `${request}-${++frameIds}`;
        const abort = () => settleRequest(to, id, { error: new Error("the gateway read expired") });
        const settle = ({ data, error }: Answer) => {
          signal?.removeEventListener("abort", abort);
          if (error) reject(error);
          else if (signal && adapter() !== to) reject(new Error("the gateway adapter changed during the read"));
          else resolve(data!);
        };
        requests.set(id, { to, settle });
        signal?.addEventListener("abort", abort, { once: true });
        sendFrame(to, { ...args, t: request, id });
      });
    },
    connectionClosed(sock) {
      for (const [id, turn] of turns)
        if (turn.to === sock) settleTurn(id, new Error("the gateway disconnected before it answered the turn, so whether it started is unknown"));
      for (const [id, request] of requests)
        if (request.to === sock) settleRequest(sock, id, { error: new Error("the gateway disconnected before it answered") });
    },
    pending() {
      return turns.size;
    },
    pendingRequests: () => requests.size,
  };
}

/** What the gateway says about a sleep now. `background`: whether it knows of all work that goes on outside a turn. */
export type GatewaySleep = { refusal: string; background?: undefined } | { refusal?: undefined; background: "none" | "unknown" };

export function bridgeSleep(adapter: () => Socket | undefined, state: () => {
  busy?: number; awaitingId?: string; desk: TurnDesk; pendingOutbound: number;
}, resume: () => void) {
  let held = false;
  let confirmed = false;
  const connected = () => {
    const socket = adapter();
    return socket !== undefined && !socket.destroyed;
  };
  const sleepRefusal = () => {
    if (!connected()) return "the Hermes bridge is not connected";
    const { busy, awaitingId, desk, pendingOutbound } = state();
    if (busy === undefined) return "the Hermes bridge has not reported its turn state";
    if (busy !== 0) return "a Hermes chat has a turn running or waiting";
    if (awaitingId || desk.pending()) return "Hermes has a message waiting";
    if (desk.pendingRequests()) return "a Hermes gateway request is in flight";
    if (pendingOutbound) return "a Hermes reply or tool call is in flight";
    return undefined;
  };
  const askSleep = async (): Promise<GatewaySleep> => {
    const to = adapter();
    const result = await state().desk.ask("sleep_check", undefined, AbortSignal.timeout(2_000));
    if (to !== adapter()) return { refusal: "the Hermes bridge changed during the sleep check" };
    if (result.idle === true) return { background: result.background === "none" ? "none" : "unknown" };
    return { refusal: typeof result.reason === "string" && result.reason ? result.reason : "Hermes did not confirm the gateway is idle" };
  };
  return {
    get held() { return held; },
    get confirmed() { return confirmed; },
    bridge: {
      connected,
      sleepRefusal,
      askSleep,
      async checkSleep() {
        held = true;
        const { refusal } = await askSleep();
        if (!refusal) confirmed = held;
        return refusal;
      },
      releaseSleep() { held = confirmed = false; resume(); },
    },
  };
}
