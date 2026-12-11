import { connect, type Socket } from "node:net";
import {
  FrameReader,
  encodeFrame,
  type ClientRequest,
  type SeatExit,
  type ServerEvent,
  type ServerReply,
  type StopMode,
} from "./protocol.js";
import type { SeatRecord } from "./record.js";
import type { StartupOutcome } from "./startup-confirm.js";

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

export class SeatClient {
  private sock: Socket | undefined;
  private connecting: Socket | undefined;
  private reader = new FrameReader();
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private output = new Map<number, (data: Buffer) => void>();
  private pendingSubscribe: ((data: Buffer) => void) | undefined;
  private exits = new Set<() => void>();
  private helloInfo: HelloInfo | undefined;
  private pendingExit = false;
  private pendingExitInfo: SeatExit | undefined;
  private closed = false;
  /** The generation this client claimed. Undefined while it speaks protocol 1. */
  private gen: number | undefined;
  /** Set once another controller holds the seat. Every later operation rejects with it. */
  private lost: Error | undefined;
  private supersededFns = new Set<() => void>();
  /** Only what the custodian said: a custodian that never sends an outcome stays `pending`. */
  private startup: StartupOutcome = "pending";

  constructor(private readonly record: SeatRecord) {}

  async connect(): Promise<HelloInfo> {
    if (this.helloInfo) return this.helloInfo;
    await this.open();
    const { space, managerInstanceId } = this.record;
    const assigned = space !== undefined && managerInstanceId !== undefined;
    const reply = await this.request(
      assigned ? { op: "hello", token: this.record.token, seat: this.record.id, space, managerInstanceId } : { op: "hello", token: this.record.token },
    );
    if (!reply.ok || reply.op !== "hello") throw new Error(reply.ok ? "unexpected hello reply" : reply.error);
    if (reply.startup !== undefined && this.startup === "pending") this.startup = reply.startup;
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

  /** Says `hello` and nothing else, so the seat's controller is unchanged. */
  private async greet(hello: Omit<Extract<ClientRequest, { op: "hello" }>, "id">): Promise<Extract<ServerReply, { op: "hello" }>> {
    await this.open();
    const reply = await this.request(hello);
    if (!reply.ok || reply.op !== "hello") throw new Error(reply.ok ? "unexpected hello reply" : reply.error);
    return reply;
  }

  private async open(): Promise<void> {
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

  /** How the custodian's startup watch ended, as the custodian reported it. */
  startupOutcome(): StartupOutcome {
    return this.startup;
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

  async subscribeOutput(fn: (data: Buffer) => void): Promise<() => void> {
    this.pendingSubscribe = fn;
    try {
      const reply = await this.request({ op: "subscribe-output" });
      if (!reply.ok || reply.op !== "subscribe-output") throw new Error(reply.ok ? "unexpected subscribe reply" : reply.error);
      this.output.set(reply.sub, fn);
      const sub = reply.sub;
      return () => {
        this.output.delete(sub);
        void this.request({ op: "unsubscribe-output", sub }).catch(() => undefined);
      };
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

  /**
   * Hands the seat over: releases the generation this client holds and resolves with it only after the
   * custodian acknowledged. The client is marked lost first, so every later request rejects with an
   * error starting `superseded` and no frame sent after this call reaches the custodian. A refusal
   * rejects. A lost reply is not a release: one fresh read-only hello learns whether the custodian
   * recorded the release at that generation, and anything else rejects as not released or unknown.
   */
  async handOver(): Promise<number> {
    const sock = this.sock, gen = this.gen;
    if (!sock || this.closed || this.lost || gen === undefined) throw new Error("this seat client holds no generation to hand over");
    const id = this.nextId++;
    const reply = new Promise<ServerReply | undefined>((resolve) => {
      this.pending.set(id, { op: "release", resolve, reject: () => resolve(undefined) });
      sock.write(encodeFrame({ id, op: "release", gen }));
    });
    this.lost = new Error(`superseded: generation ${gen} was handed over`);
    const answer = await reply;
    this.closed = true;
    this.sock = undefined;
    sock.destroy();
    if (answer?.ok && answer.op === "release" && answer.gen === gen) return gen;
    if (answer && !answer.ok) throw new Error(`the custodian refused the handover of generation ${gen}: ${answer.error}`);
    return this.releasedAt(gen);
  }

  /** Whether the custodian recorded generation `gen` as released, read over a fresh connection that
   *  claims nothing. Only a report of that same generation answers: `released: true`, or an explicit
   *  `released: false` for still held. A missing field (a custodian that does not report it), a later
   *  generation (another holder claimed since, which happens after a release too), or a read that
   *  fails all leave the outcome unknown. */
  private async releasedAt(gen: number): Promise<number> {
    const { space, managerInstanceId } = this.record;
    const probe = new SeatClient(this.record);
    let greeting: Extract<ServerReply, { op: "hello" }>;
    try {
      greeting = await probe.greet({ op: "hello", token: this.record.token, seat: this.record.id, space, managerInstanceId });
    } catch (e) {
      throw new Error(`the handover of generation ${gen} has an unknown outcome: ${(e as Error).message}`);
    } finally {
      probe.close();
    }
    if (greeting.gen === gen && greeting.released === true) return gen;
    if (greeting.gen === gen && greeting.released === false) throw new Error(`generation ${gen} was not released: the custodian reports generation ${gen} held`);
    const seen = greeting.gen !== gen ? `the custodian now reports generation ${greeting.gen ?? "none"}` : `the custodian reports generation ${gen} without saying whether it was released`;
    throw new Error(`the handover of generation ${gen} has an unknown outcome: ${seen}`);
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
      if (reply.startup !== undefined && this.startup === "pending") this.startup = reply.startup;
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
      if (msg.event === "startup") {
        if (this.startup === "pending") this.startup = msg.outcome;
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
        for (const fn of this.exits) fn();
        this.exits.clear();
      }
      return;
    }
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    pending.resolve(msg);
  }

  private failAll(err: Error): void {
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
