/** The acknowledgement of a final result. A request that asked for one stays unsettled from acceptance until the
 *  same connection names it after its final frame was written. If the connection closes first, or the window
 *  ends, it is counted unacknowledged, and an unknown outcome is never settled work even when acknowledged.
 *  Nothing here replays a request: an uncertain outcome is only counted. */
import { DAEMON_ACK_WINDOW_MS, type DaemonResponse, type DaemonStatus } from "./protocol.js";

/** The one refusal for an ack that names nothing this connection may acknowledge, whatever it named. */
export const NO_PENDING_ACK = "of names no request awaiting an acknowledgement on this connection";
/** The refusal for a request that asks for an acknowledgement under an id this connection is still awaiting one for. */
export const DUPLICATE_PENDING_ID = "id names a request already awaiting an acknowledgement on this connection";

interface Pending {
  /** Set once the request's final frame is written; until then an ack for it is refused. */
  final?: { readonly unknown: boolean; readonly timer: ReturnType<typeof setTimeout> };
}

export interface AckLedger {
  /** A status with the acknowledgement advertised and the counts it carries: counts only, never an id or an op value. */
  status(status: DaemonStatus): DaemonStatus;
  /** One connection's view: what it asked to acknowledge, and the acks it sends. */
  connection(): AckConnection;
  /** Stop every window timer; the daemon is closing. */
  close(): void;
}

export interface AckConnection {
  /** Record a request that asked for an acknowledgement and return the write for that request alone: only a final
   *  frame written through it opens the request's window. Or the refusal, when its id is already awaiting one here. */
  accepted(id: string, write: (frame: DaemonResponse) => Promise<void>): { readonly write: (frame: DaemonResponse) => Promise<void> } | { readonly refusal: string };
  /** Settle `of` if it is this connection's request awaiting its ack; otherwise the refusal message. */
  ack(of: string): string | undefined;
  /** The connection closed: everything still awaiting its ack is unacknowledged. */
  closed(): void;
}

const isFinal = (frame: DaemonResponse) => !("event" in frame) || frame.event === "login-result";

export function createAckLedger(windowMs = DAEMON_ACK_WINDOW_MS): AckLedger {
  let unsettled = 0;
  let unacknowledged = 0;
  const open = new Set<Map<string, Pending>>();
  const end = (pending: Map<string, Pending>, id: string, settledWork: boolean) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.final) clearTimeout(entry.final.timer);
    unsettled--;
    if (!settledWork) unacknowledged++;
  };
  return {
    status: status => ({ ...status, acknowledgement: 1, handoff: { unsettled, unacknowledged } }),
    close() {
      for (const pending of open) for (const entry of pending.values()) if (entry.final) clearTimeout(entry.final.timer);
    },
    connection() {
      const pending = new Map<string, Pending>();
      open.add(pending);
      return {
        accepted(id, write) {
          if (pending.has(id)) return { refusal: DUPLICATE_PENDING_ID };
          const entry: Pending = {};
          pending.set(id, entry);
          unsettled++;
          // Bound to this entry: a frame for another request, or after this one has ended, cannot open a window.
          return { write: frame => {
            if (!entry.final && pending.get(id) === entry && isFinal(frame)) {
              const unknown = frame.ok === false && frame.error.code === "OPERATION_UNKNOWN";
              entry.final = { unknown, timer: setTimeout(() => end(pending, id, false), windowMs) };
              entry.final.timer.unref?.();
            }
            return write(frame);
          } };
        },
        ack(of) {
          const entry = pending.get(of);
          if (!entry?.final) return NO_PENDING_ACK;
          end(pending, of, !entry.final.unknown);
          return undefined;
        },
        closed() {
          for (const id of [...pending.keys()]) end(pending, id, false);
          open.delete(pending);
        },
      };
    },
  };
}
