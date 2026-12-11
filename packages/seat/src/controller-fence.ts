import type { Socket } from "node:net";
import { peerCredentials } from "./peercred.js";
import { CLAIM_WINDOW_MS, PROTOCOL_VERSION, encodeFrame, type ClientRequest } from "./protocol.js";
import { processStartToken, processStatFields } from "./record.js";
import type { StartupConfirmGate, StartupOutcome } from "./startup-confirm.js";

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
  peerStart: string;
}

/** The custodian's collections a cut rewrites, shared by reference. */
export interface FenceState {
  clients: Set<Socket>;
  controllers: Set<Socket>;
  dataSubs: Map<number, Set<Socket>>;
  waiters: Map<Socket, Set<number>>;
  attended: () => void;
  unattended: () => void;
  /** The launch's startup watch, absent for a launch with no prompt. */
  startup?: StartupConfirmGate;
}

/**
 * One controller per custodian (protocol v2). A v2 socket says `hello` with the seat and its
 * assignment, then `claim {gen}` with the next generation. Only the holder of the current
 * generation may operate the seat. A claim is granted while nobody holds it, after the holder
 * released, or once the holder's process (pid plus start token) is gone, so an old Manager is
 * proven gone here as well. While the holder's process lives, only that same process may claim
 * again, and only after its old socket closed.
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
  ) {
    // An assigned seat tells only the holder of the current generation; a socket that said hello and
    // holds nothing learns nothing about the seat. A seat without one keeps protocol 1's broadcast.
    state.startup?.onSettled((outcome) => {
      const frame = encodeFrame({ event: "startup", outcome });
      for (const sock of state.controllers) if (sock.writable && (!this.assignment || this.holding(sock))) sock.write(frame);
    });
  }

  /** Why `req` on `sock` is refused, or undefined when it may proceed. A refused socket is closed. */
  admit(sock: Socket, req: ClientRequest, authed: boolean): string | undefined {
    if (req.op === "hello") return this.greeting(req);
    if (!authed) return "not authenticated";
    if (req.op === "health") return undefined;
    if (req.op === "claim") return this.v2.has(sock) && this.claimable(sock, req.gen) ? undefined : "superseded";
    if (req.op === "release") return this.holding(sock) && req.gen === this.gen ? undefined : "superseded";
    if (!this.v2.has(sock)) return this.gen === 0 ? undefined : "superseded";
    return this.holding(sock) ? undefined : "superseded";
  }

  /** Marks an authenticated v2 socket, bounds how long it may stay without claiming, and returns
   *  the fields its `hello` reply adds. */
  greeted(sock: Socket, req: Extract<ClientRequest, { op: "hello" }>): { gen?: number; protocol?: number; released?: boolean; startup?: StartupOutcome } {
    if (req.seat === undefined) return { startup: this.startup() };
    this.v2.add(sock);
    const timer = setTimeout(() => {
      if (this.holder?.sock !== sock) sock.destroy();
    }, CLAIM_WINDOW_MS);
    timer.unref();
    sock.once("close", () => clearTimeout(timer));
    return { gen: this.gen, protocol: PROTOCOL_VERSION, released: this.released };
  }

  /** Takes the seat for `sock` at `gen` and returns the startup outcome its claim reply carries. */
  claim(sock: Socket, gen: number): StartupOutcome {
    const peerPid = peerCredentials(sock).pid;
    const peerStart = processStartToken(peerPid);
    if (peerStart === undefined) throw new Error(`cannot read the start identity of controller ${peerPid}`);
    this.gen = gen;
    this.holder = { sock, peerPid, peerStart };
    this.released = false;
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
    return this.startup();
  }

  private startup(): StartupOutcome {
    return this.state.startup?.outcome ?? "pending";
  }

  /** The holder gives the seat up and the child keeps running. */
  release(sock: Socket): void {
    this.released = true;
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
    // Protocol 1 has no generation, so an assigned seat, which a successor must be able to claim, never serves it.
    if (req.seat === undefined) return this.assignment ? "this seat was launched with an assignment and refuses a protocol 1 hello" : undefined;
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
    if (!holder || this.released || !lives(holder)) return true;
    // The holder's own process may claim again once its old socket is closed: still one controller.
    if (!holder.sock.destroyed) return false;
    const peerPid = peerCredentials(sock).pid;
    return peerPid === holder.peerPid && processStartToken(peerPid) === holder.peerStart;
  }
}

function lives(holder: Holder): boolean {
  const fields = processStatFields(holder.peerPid);
  return fields !== undefined && fields[0] !== "Z" && fields[19] === holder.peerStart;
}
