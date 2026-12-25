import { connect, type Socket } from "node:net";
import {
  FrameReader,
  RELEASE_REPLY_MS,
  encodeFrame,
  type ClientRequest,
  type SeatExit,
  type ServerEvent,
  type ServerReply,
  type StopMode,
} from "./protocol.js";
import type { SeatRecord } from "./record.js";

export interface HelloInfo {
  name: string;
  pid: number;
  cols: number;
  rows: number;
  status: "running" | "exited";
  exit?: SeatExit;
}

interface Pending {
  op: ClientRequest["op"];
  resolve: (reply: ServerReply) => void;
  reject: (err: Error) => void;
}

/** What a confirmed release learned. Only `held` says the seat waits for the next claim; anything the
 *  custodian did not say, including an answer in the shape that predates the hold, is not held. */
export type ReleaseOutcome =
  | { state: "held"; gen: number }
  | { state: "not-held"; gen?: number; reason: string }
  | { state: "no-reply"; reason: string };

export class SeatClient {
  private sock: Socket | undefined;
  private connecting: Socket | undefined;
  private reader = new FrameReader();
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private output = new Map<number, (data: Buffer) => void>();
  private pendingSubscribe: ((data: Buffer) => void) | undefined;
  private exits = new Set<() => void>();
  /** Subscriptions to an exited child whose replay the custodian has not ended yet. */
  private replays = new Map<number, { request: number; ended: Promise<void>; end: () => void }>();
  private helloInfo: HelloInfo | undefined;
  private pendingExit = false;
  private pendingExitInfo: SeatExit | undefined;
  private closed = false;
  /** The generation this client claimed. Undefined while it speaks protocol 1. */
  private gen: number | undefined;
  /** Set once another controller holds the seat. Every later operation rejects with it. */
  private lost: Error | undefined;
  private supersededFns = new Set<() => void>();

  constructor(private readonly record: SeatRecord) {}

  async connect(): Promise<HelloInfo> {
    if (this.helloInfo) return this.helloInfo;
    if (this.closed) throw new Error("seat client is closed");
    const sock = await new Promise<Socket>((resolve, reject) => {
      const s = connect(this.record.socket);
      this.connecting = s;
      s.once("connect", () => {
        this.connecting = undefined;
        resolve(s);
      });
      s.once("error", (err) => {
        this.connecting = undefined;
        reject(err);
      });
    });
    if (this.closed) {
      sock.destroy();
      throw new Error("seat client is closed");
    }
    this.sock = sock;
    sock.on("data", (chunk) => {
      for (const raw of this.reader.push(chunk)) this.dispatch(raw);
    });
    sock.on("close", () => this.failAll(new Error("custodian socket closed")));
    sock.on("error", (err) => {
      if (this.closed && (err as NodeJS.ErrnoException).code === "ECONNRESET") return;
      this.failAll(err);
    });
    const { space, managerInstanceId } = this.record;
    const assigned = space !== undefined && managerInstanceId !== undefined;
    const reply = await this.request(
      assigned ? { op: "hello", token: this.record.token, seat: this.record.id, space, managerInstanceId } : { op: "hello", token: this.record.token },
    );
    if (!reply.ok || reply.op !== "hello") throw new Error(reply.ok ? "unexpected hello reply" : reply.error);
    // A hello reply without a generation comes from a protocol 1 custodian, which has nothing to claim.
    if (assigned && reply.gen !== undefined) await this.claim(reply.gen + 1);
    this.helloInfo = {
      name: reply.name,
      pid: reply.pid,
      cols: reply.cols,
      rows: reply.rows,
      status: this.pendingExit ? "exited" : reply.status,
      ...((reply.exit ?? this.pendingExitInfo) ? { exit: reply.exit ?? this.pendingExitInfo } : {}),
    };
    return this.helloInfo;
  }

  /** Which protocol this client holds the seat under, and its generation under protocol 2. A seat held
   *  under protocol 1 has no fence against a second controller, so it is not proven survivable. */
  custody(): { protocol: number; gen?: number } {
    if (!this.helloInfo) throw new Error("seat client is not connected");
    return this.gen === undefined ? { protocol: 1 } : { protocol: 2, gen: this.gen };
  }

  /** Called once if another controller takes the seat, or this client's claim is refused. The client
   *  then refuses every operation and never claims again. */
  onSuperseded(fn: () => void): () => void {
    if (this.lost) {
      queueMicrotask(fn);
      return () => {};
    }
    this.supersededFns.add(fn);
    return () => {
      this.supersededFns.delete(fn);
    };
  }

  info(): HelloInfo {
    if (!this.helloInfo) throw new Error("seat client is not connected");
    return this.helloInfo;
  }

  async snapshot(): Promise<{ data: string; cols: number; rows: number }> {
    const reply = await this.request({ op: "snapshot" });
    if (!reply.ok || reply.op !== "snapshot") throw new Error(reply.ok ? "unexpected snapshot reply" : reply.error);
    return { data: reply.data, cols: reply.cols, rows: reply.rows };
  }

  /** Resolves to the function that gives the subscription up. Its `replayed` settles once the output an already exited
   *  child left has arrived. The custodian ends that replay with an exit event of the subscription. It settles as well
   *  when the replay can no longer end: the custodian reported an error, the connection closed, or the subscription was
   *  given up. */
  async subscribeOutput(fn: (data: Buffer) => void): Promise<(() => void) & { readonly replayed: Promise<void> }> {
    this.pendingSubscribe = fn;
    try {
      const reply = await this.request({ op: "subscribe-output" });
      if (!reply.ok || reply.op !== "subscribe-output") throw new Error(reply.ok ? "unexpected subscribe reply" : reply.error);
      this.output.set(reply.sub, fn);
      const sub = reply.sub;
      const unsubscribe = (): void => {
        this.output.delete(sub);
        this.endReplay(sub);
        void this.request({ op: "unsubscribe-output", sub }).catch(() => undefined);
      };
      return Object.assign(unsubscribe, { replayed: this.replays.get(sub)?.ended ?? Promise.resolve() });
    } finally {
      if (this.pendingSubscribe === fn) this.pendingSubscribe = undefined;
    }
  }

  /** How the child ended, once the custodian has said so (hello, exit event, or wait-exit). */
  exitInfo(): SeatExit | undefined {
    return this.helloInfo?.exit ?? this.pendingExitInfo;
  }

  onExit(fn: () => void): () => void {
    if (this.helloInfo?.status === "exited" || this.pendingExit) {
      queueMicrotask(fn);
      return () => {};
    }
    this.exits.add(fn);
    return () => {
      this.exits.delete(fn);
    };
  }

  async write(data: string): Promise<number> {
    const reply = await this.request({ op: "write", data });
    if (!reply.ok || reply.op !== "write") throw new Error(reply.ok ? "unexpected write reply" : reply.error);
    return reply.bytes;
  }

  async resize(cols: number, rows: number): Promise<void> {
    const reply = await this.request({ op: "resize", cols, rows });
    if (!reply.ok) throw new Error(reply.error);
    if (this.helloInfo && cols > 0 && rows > 0) {
      this.helloInfo.cols = cols;
      this.helloInfo.rows = rows;
    }
  }

  async interrupt(): Promise<void> {
    const reply = await this.request({ op: "interrupt" });
    if (!reply.ok) throw new Error(reply.error);
  }

  async stop(mode: StopMode): Promise<void> {
    const reply = await this.request({ op: "stop", mode });
    if (!reply.ok) throw new Error(reply.error);
  }

  async waitExit(): Promise<SeatExit | undefined> {
    const reply = await this.request({ op: "wait-exit" });
    if (!reply.ok || reply.op !== "wait-exit") throw new Error(reply.ok ? "unexpected wait-exit reply" : reply.error);
    if (this.helloInfo) this.helloInfo.status = "exited";
    return reply.exit;
  }

  async health(): Promise<{ pid: number; status: "running" | "exited"; protocol: number }> {
    const reply = await this.request({ op: "health" });
    if (!reply.ok || reply.op !== "health") throw new Error(reply.ok ? "unexpected health reply" : reply.error);
    return { pid: reply.pid, status: reply.status, protocol: reply.protocol };
  }

  /** Gives the seat up on a clean stop: the custodian keeps the child running for the next claim. */
  release(): void {
    const sock = this.sock;
    if (sock && !this.closed && !this.lost && this.gen !== undefined) {
      this.sock = undefined;
      sock.end(encodeFrame({ id: this.nextId++, op: "release", gen: this.gen }));
    }
    this.close();
  }

  /** {@link release}, waiting at most `timeoutMs` for the custodian to say whether the seat is held, then
   *  closing. A seat this client never claimed is not held; an answer that does not come in time is no
   *  reply. Neither is ever read as held. */
  async releaseConfirmed(timeoutMs = RELEASE_REPLY_MS): Promise<ReleaseOutcome> {
    if (this.lost || this.closed || !this.sock || this.gen === undefined) {
      this.close();
      return { state: "not-held", reason: this.lost ? this.lost.message : "this client holds no generation of the seat" };
    }
    const gen = this.gen;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
    try {
      const reply = await Promise.race([this.request({ op: "release", gen }), late]);
      if (reply === undefined) return { state: "no-reply", reason: `the custodian did not answer within ${timeoutMs} ms` };
      if (!reply.ok) return { state: "not-held", gen, reason: reply.error };
      if (reply.op !== "release") return { state: "not-held", gen, reason: "unexpected release reply" };
      return reply.held === true ? { state: "held", gen: reply.gen } : { state: "not-held", gen: reply.gen, reason: "the custodian did not say the seat is held" };
    } catch (e) {
      return { state: "no-reply", reason: (e as Error).message };
    } finally {
      clearTimeout(timer);
      this.close();
    }
  }

  close(): void {
    this.closed = true;
    this.connecting?.destroy();
    this.connecting = undefined;
    this.sock?.destroy();
    this.sock = undefined;
    this.failAll(new Error("seat client is closed"));
  }

  private async claim(gen: number): Promise<void> {
    const reply = await this.request({ op: "claim", gen });
    if (reply.ok && reply.op === "claim") {
      this.gen = reply.gen;
      return;
    }
    const err = new Error(reply.ok ? "unexpected claim reply" : reply.error);
    this.lose(err);
    throw err;
  }

  /** Stops using the seat at once. The child belongs to another controller now, so no exit is reported. */
  private lose(err: Error): void {
    if (this.lost) return;
    this.lost = err;
    this.closed = true;
    this.sock?.destroy();
    this.sock = undefined;
    this.failAll(err);
    for (const fn of this.supersededFns) fn();
    this.supersededFns.clear();
  }

  private request<T extends Omit<ClientRequest, "id">>(body: T): Promise<ServerReply> {
    if (this.lost) return Promise.reject(this.lost);
    if (!this.sock || this.closed) return Promise.reject(new Error("seat client is closed"));
    const id = this.nextId++;
    const req = { ...body, id } as ClientRequest;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { op: body.op, resolve, reject });
      try {
        this.sock!.write(encodeFrame(req));
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  private dispatch(raw: unknown): void {
    const msg = raw as ServerReply | ServerEvent;
    if ("event" in msg) {
      if (msg.event === "output") {
        const fn = this.output.get(msg.sub) ?? this.pendingSubscribe;
        if (fn) fn(Buffer.from(msg.data, "base64"));
        return;
      }
      if (msg.event === "superseded") {
        this.lose(new Error(`superseded: another controller claimed generation ${msg.gen}`));
        return;
      }
      if (msg.event === "exit") {
        if (this.helloInfo) {
          this.helloInfo.status = "exited";
          if (msg.exit) this.helloInfo.exit = msg.exit;
        } else {
          this.pendingExit = true;
          if (msg.exit) this.pendingExitInfo = msg.exit;
        }
        if (msg.sub !== undefined) this.endReplay(msg.sub);
        for (const fn of this.exits) fn();
        this.exits.clear();
      }
      return;
    }
    const pending = this.pending.get(msg.id);
    if (!pending) {
      // A replay the custodian could not send is an error for the subscription it had already granted.
      if (!msg.ok) for (const [sub, replay] of this.replays) if (replay.request === msg.id) this.endReplay(sub);
      return;
    }
    this.pending.delete(msg.id);
    // Opened here, because the replay and its end can arrive in the same read as this reply.
    if (msg.ok && msg.op === "subscribe-output" && this.helloInfo?.status === "exited") {
      let end = (): void => {};
      const ended = new Promise<void>((resolve) => { end = resolve; });
      this.replays.set(msg.sub, { request: msg.id, ended, end });
    }
    pending.resolve(msg);
  }

  private endReplay(sub: number): void {
    this.replays.get(sub)?.end();
    this.replays.delete(sub);
  }

  private failAll(err: Error): void {
    for (const sub of this.replays.keys()) this.endReplay(sub);
    for (const [id, pending] of this.pending) {
      if (pending.op === "wait-exit" && (this.helloInfo?.status === "exited" || this.pendingExit)) {
        pending.resolve({ id, ok: true, op: "wait-exit", exit: this.helloInfo?.exit });
      } else {
        pending.reject(err);
      }
    }
    this.pending.clear();
    if (this.helloInfo?.status !== "exited" && !this.lost) {
      for (const fn of this.exits) fn();
      this.exits.clear();
    }
  }
}
