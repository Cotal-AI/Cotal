import type { Socket } from "node:net";
import { peerCredentials } from "./peercred.js";
import { CLAIM_WINDOW_MS, PROTOCOL_VERSION, encodeFrame, type ClientRequest } from "./protocol.js";
import type { SeatHold } from "./hold.js";
import { observeProcessStart, processIdentity, type ProcessStart } from "./record.js";

/** The Manager a custodian was launched for. Written once by the launcher and never changed. */
export interface SeatAssignment {
  space: string;
  managerInstanceId: string;
}

/** Both fields or neither: a half assignment names no Manager and is refused. */
export function assignmentOf(input: { space?: unknown; managerInstanceId?: unknown }): SeatAssignment | undefined {
  const { space, managerInstanceId } = input;
  if (space === undefined && managerInstanceId === undefined) return undefined;
  if (typeof space !== "string" || space.length === 0 || typeof managerInstanceId !== "string" || managerInstanceId.length === 0)
    throw new Error("a seat assignment needs both a space and a manager instance id");
  return { space, managerInstanceId };
}

interface Holder {
  sock: Socket;
  peerPid: number;
  peerStart: ProcessStart;
}

/** The custodian's collections a cut rewrites, shared by reference. */
export interface FenceState {
  clients: Set<Socket>;
  controllers: Set<Socket>;
  dataSubs: Map<number, Set<Socket>>;
  waiters: Map<Socket, Set<number>>;
  attended: () => void;
  unattended: () => void;
}

/**
 * One controller per custodian (protocol v2). A v2 socket says `hello` with the seat and its
 * assignment, then `claim {gen}` with the next generation. Only the holder of the current
 * generation may operate the seat. A claim is granted while nobody holds it, after the holder
 * released, or once the holder's process (pid plus start token) is proved gone, so an old Manager is
 * proven gone here as well. While the holder's process is shown to be the same living process, only that
 * process may claim again, and only after its old socket closed. Both answers come from one reading
 * (processIdentity): start tokens are compared only when each was read with `/proc/self` naming this
 * process before and after the read, and a holder whose state cannot be told keeps the seat.
 *
 * A seat launched with a hold is held when its holder releases it: the unattended clock is not armed,
 * and only the next claim, from a socket whose `hello` named this seat's assignment, ends the hold.
 * A holder that goes away without a release leaves the clock running, as for any other seat.
 *
 * A v1 socket (a `hello` with no `seat`) keeps every operation until the first claim, so seats
 * adopted by a Manager that speaks v1 keep working. After any claim a v1 socket is refused.
 *
 * Every check runs synchronously before the custodian's request switch, and the custodian is
 * single-threaded, so a frame that was already buffered on a cut socket meets the same check.
 */
export class ControllerFence {
  private gen = 0;
  private holder: Holder | undefined;
  private released = false;
  private readonly v2 = new WeakSet<Socket>();

  constructor(
    private readonly seat: string,
    private readonly token: string,
    private readonly assignment: SeatAssignment | undefined,
    private readonly state: FenceState,
    private readonly hold?: SeatHold,
  ) {}

  /** Whether the seat is held for the next claim, so nothing may arm the unattended clock. */
  get held(): boolean {
    return this.hold?.held === true;
  }

  /** Why `req` on `sock` is refused, or undefined when it may proceed. A refused socket is closed. */
  admit(sock: Socket, req: ClientRequest, authed: boolean): string | undefined {
    if (req.op === "hello") return this.greeting(req);
    if (!authed) return "not authenticated";
    if (req.op === "health") return undefined;
    if (req.op === "claim") return this.v2.has(sock) && this.claimable(sock, req.gen) ? undefined : "superseded";
    if (req.op === "release") return this.holding(sock) && req.gen === this.gen ? undefined : "superseded";
    if (req.op === "stop-held") return this.v2.has(sock) && this.held ? undefined : "the seat is not held";
    if (!this.v2.has(sock)) return this.gen === 0 ? undefined : "superseded";
    return this.holding(sock) ? undefined : "superseded";
  }

  /** Marks an authenticated v2 socket, bounds how long it may stay without claiming, and returns
   *  the fields its `hello` reply adds. */
  greeted(sock: Socket, req: Extract<ClientRequest, { op: "hello" }>): { gen?: number; protocol?: number } {
    if (req.seat === undefined) return {};
    this.v2.add(sock);
    const timer = setTimeout(() => {
      if (this.holder?.sock !== sock) sock.destroy();
    }, CLAIM_WINDOW_MS);
    timer.unref();
    sock.once("close", () => clearTimeout(timer));
    return { gen: this.gen, protocol: PROTOCOL_VERSION };
  }

  claim(sock: Socket, gen: number): void {
    const peerPid = peerCredentials(sock).pid;
    const peerStart = observeProcessStart(peerPid);
    if (peerStart === undefined) throw new Error(`cannot read the start identity of controller ${peerPid}`);
    this.gen = gen;
    this.holder = { sock, peerPid, peerStart };
    this.released = false;
    this.hold?.end();
    const { clients, controllers, dataSubs, waiters } = this.state;
    const cut = encodeFrame({ event: "superseded", gen });
    // Ended rather than destroyed, so the final event is flushed; a frame it still sends meets `admit`.
    for (const other of clients) {
      if (other === sock) continue;
      if (other.writable) other.end(cut, () => other.destroy());
      else other.destroy();
    }
    dataSubs.clear();
    waiters.clear();
    controllers.clear();
    controllers.add(sock);
    this.state.attended();
  }

  /** The holder gives the seat up and the child keeps running: held for the next claim when the seat
   *  was launched with a hold, otherwise until the unattended clock runs out. */
  release(sock: Socket): void {
    this.released = true;
    this.hold?.enter(this.gen);
    const { controllers, dataSubs, waiters } = this.state;
    controllers.delete(sock);
    for (const [sub, socks] of dataSubs) {
      socks.delete(sock);
      if (socks.size === 0) dataSubs.delete(sub);
    }
    waiters.delete(sock);
    this.state.unattended();
  }

  private greeting(req: Extract<ClientRequest, { op: "hello" }>): string | undefined {
    if (req.token !== this.token) return "capability token mismatch";
    if (req.seat === undefined) return this.gen === 0 ? undefined : "superseded";
    if (!this.assignment) return "this seat was launched without an assignment and refuses a v2 hello";
    const { space, managerInstanceId } = this.assignment;
    if (req.seat !== this.seat || req.space !== space || req.managerInstanceId !== managerInstanceId) return "seat assignment mismatch";
    return undefined;
  }

  private holding(sock: Socket): boolean {
    return this.holder?.sock === sock && !this.released;
  }

  private claimable(sock: Socket, gen: number): boolean {
    if (gen !== this.gen + 1) return false;
    const holder = this.holder;
    if (!holder || this.released) return true;
    const verdict = processIdentity(holder.peerPid, holder.peerStart);
    if (verdict === "gone") return true;
    // The holder's own process may claim again once its old socket is closed: still one controller.
    return verdict === "same" && holder.sock.destroyed && peerCredentials(sock).pid === holder.peerPid;
  }
}
