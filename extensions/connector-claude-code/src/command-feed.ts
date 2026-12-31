/**
 * The seat's command socket. The seat's MCP server serves it for its Claude Code process. The
 * command mod's reader (`command-reader.ts`), a child of the same process, connects and says hello,
 * and the server writes requests to it. Each answer comes back on a one-shot connection. The
 * frames are in `command-frames.ts`. Each server's own pid completes its socket's name, as in
 * `wake-feed.ts`, so a restarted or second server never takes another's.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";
import {
  MAX_LINE_BYTES, MAX_REQUEST_BYTES, parseModFrame, type CommandAsk, type CommandRequest, type ModAnswer, type ModCompaction, type ModDelta, type ModHello, type StreamRequest,
} from "./command-frames.js";
import { CLAUDE_FLOOR_TEXT as FLOOR_TEXT, claudeReleaseRefusal } from "./claude-release.js";
import { socketFolder, socketFolders } from "./socket-folder.js";

const NO_READER =
  `the command mod is not running in this Claude Code session; it needs Claude Code ${FLOOR_TEXT} or later with mods on ` +
  "(--bare, --safe-mode, disableAllHooks, and an organization's allowManagedHooksOnly or allowManagedModsOnly turn mods off)";

/** A Windows pipe lives in the machine-wide pipe namespace, where another account could create a
 *  pipe under a session's name and pose as its server. */
export const WINDOWS_UNSUPPORTED =
  "agent commands do not run on Windows yet, because another account on this machine could pose as the session's command pipe";

/** Only reached where the feed runs: Windows opens no socket (`openCommandFeed`), and its reader exits first. */
function refuseWindows(): void {
  if (process.platform === "win32") throw new Error(WINDOWS_UNSUPPORTED);
}

const ENTRY = /^(\d+)-(\d+)\.sock$/;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The command socket server `serverPid` opens for the Claude Code process `claudePid`. */
export function commandSocketPath(claudePid: number, serverPid: number = process.pid): string {
  refuseWindows();
  const name = `${claudePid}-${serverPid}.sock`;
  return join(socketFolder("cmd", name), name);
}

/** The command sockets of the Claude Code process `claudePid` whose server is running. */
export function commandSockets(claudePid: number): string[] {
  refuseWindows();
  return socketFolders("cmd").flatMap((dir) => readdirSync(dir).flatMap((name) => {
    const m = ENTRY.exec(name);
    return m?.[1] === String(claudePid) && alive(Number(m[2])) ? [join(dir, name)] : [];
  }));
}

/** Remove the sockets that servers which exited without closing left behind. */
function removeDeadSockets(): void {
  for (const dir of socketFolders("cmd")) for (const name of readdirSync(dir)) {
    const server = ENTRY.exec(name)?.[2];
    if (server && !alive(Number(server))) rmSync(join(dir, name), { force: true });
  }
}

/** Why a Claude Code that reports `claude` as its version runs no agent commands, or undefined when
 *  it runs them: the one exact-release parser and floor the plan card also reads. */
export function claudeFloorRefusal(claude: string): string | undefined {
  return claudeReleaseRefusal(claude);
}

/** Why the server refuses a reader's hello, or undefined when it accepts it. */
function helloRefusal({ mod, claude }: ModHello): Refusal | undefined {
  if (mod !== CONNECTOR_VERSION)
    return { state: "refused", versionMismatch: true, claude, reason: `the mod is ${mod} and the server is ${CONNECTOR_VERSION}; reload the plugin or restart the session` };
  const reason = claudeFloorRefusal(claude);
  return reason === undefined ? undefined : { state: "refused", versionMismatch: false, claude, reason };
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** 130 random bits: each byte's low five bits pick one character, uniformly. */
const requestId = (): string => Array.from(randomBytes(26), (b) => BASE32[b & 31]).join("");

/** Hand a connection's first line to `onLine`. A second line, or a first line over the frame
 *  limit, goes to `drop` instead. */
function firstLine(s: Socket, drop: (why: string) => void, onLine: (line: string) => void): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let read = false;
  s.on("data", (chunk: Buffer) => {
    if (read) return drop("a connection sent a second line");
    const end = chunk.indexOf(0x0a);
    size += end < 0 ? chunk.length : end;
    if (size > MAX_LINE_BYTES) return drop(`a line is over ${MAX_LINE_BYTES} bytes`);
    if (end < 0) return void chunks.push(chunk);
    if (end !== chunk.length - 1) return drop("a connection sent a second line");
    read = true;
    chunks.push(chunk.subarray(0, end));
    onLine(Buffer.concat(chunks).toString("utf8"));
  });
}

type Refusal = { state: "refused"; reason: string; versionMismatch: boolean; claude: string };
type Reader =
  | { state: "absent" }
  | Refusal
  | { state: "ready"; socket: Socket; claude: string };

interface Pending { op: CommandAsk["op"]; resolve(answer: ModAnswer): void; reject(error: Error): void }

interface StreamSink {
  deltas?: (deltas: ModDelta[]) => void;
  compaction?: (edge: ModCompaction) => void;
  lost?: () => void;
  binding?: { session: string; id: string };
}

export interface CommandFeed {
  /** Why no command mod serves this session now; undefined while one does. */
  unsupported(): string | undefined;
  /** Only a reader refused for running another connector version establishes a mismatch. */
  readonly versionMismatch?: boolean;
  /** The Claude Code version the accepted reader reported, or undefined while none is accepted. */
  claudeVersion?(): string | undefined;
  /** Non-secret command-reader capability facts, including a refused reader's reported version. */
  readerStatus(): { attached: boolean; awaiting: boolean; claudeVersion?: string; reason?: string };
  /** True from the feed's opening until a reader says hello, accepted or refused, or the feed closes. A
   *  reader that leaves later does not make it true again. */
  awaiting(): boolean;
  /** Send one request to the mod; resolves with its answer. Rejects when unsupported, on disconnect,
   *  or when the caller stops waiting. A request already handed to the mod may still run. */
  request(ask: CommandAsk, signal?: AbortSignal): Promise<ModAnswer>;
  /** Call `listener` each time {@link unsupported} may answer differently: a reader said hello, its
   *  hello was refused, it disconnected, or the feed closed. Returns what stops the calls. */
  watch(listener: () => void): () => void;
  /** Ask each reader this feed accepts, now and later, to relay the reply text the session streams,
   *  and hand each batch to `sink`. Only a `deltas` answer under the id sent to the current reader
   *  reaches it. `compaction` gets the compaction edges the mod answers under the same id. `lost` is told
   *  each time the reader the stream was asked of is replaced or goes away: what that reader had still to
   *  say is not heard. */
  stream(sink: (deltas: ModDelta[]) => void, compaction?: (edge: ModCompaction) => void, lost?: () => void): void;
  /** Stream reply text, compaction edges and loss notices for the bound conversation. The returned
   *  function detaches only this subscription, even if another conversation has since replaced it. */
  streamBound(session: string, deltas: (deltas: ModDelta[]) => void, compaction: (edge: ModCompaction) => void, lost: () => void): () => void;
  /** Close every connection and remove the socket file. */
  close(): void;
}

/** The server side of one command socket. Its methods are bound, so a caller may pass them on. */
class CommandSocket implements CommandFeed {
  readonly server = createServer((s) => this.accept(s));
  private reader: Reader = { state: "absent" };
  private waiting = true;
  private readonly pending = new Map<string, Pending>();
  private readonly connections = new Set<Socket>();
  private readonly listeners = new Set<() => void>();
  private sink?: StreamSink;
  /** The id of the stream request the current reader was sent. */
  private streamId?: string;

  constructor(private readonly warn: (msg: string) => void) {}

  readonly claudeVersion = (): string | undefined => (this.reader.state === "ready" ? this.reader.claude : undefined);

  readonly readerStatus = (): { attached: boolean; awaiting: boolean; claudeVersion?: string; reason?: string } => {
    const reader = this.reader;
    return {
      attached: reader.state === "ready",
      awaiting: this.waiting,
      ...(reader.state === "ready" || reader.state === "refused" ? { claudeVersion: reader.claude } : {}),
      ...(reader.state === "refused" ? { reason: reader.reason } : {}),
    };
  };

  readonly unsupported = (): string | undefined =>
    this.reader.state === "ready" ? undefined : this.reader.state === "refused" ? this.reader.reason : NO_READER;

  get versionMismatch(): boolean {
    return this.reader.state === "refused" && this.reader.versionMismatch;
  }

  readonly awaiting = (): boolean => this.waiting;

  readonly request = (ask: CommandAsk, signal?: AbortSignal): Promise<ModAnswer> => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const reader = this.reader;
    if (reader.state !== "ready") return Promise.reject(new Error(this.unsupported()));
    const frame: CommandRequest = { id: requestId(), ...ask };
    const line = JSON.stringify(frame);
    // The reader drops a longer line, and its connection with it.
    if (Buffer.byteLength(line, "utf8") > MAX_REQUEST_BYTES) return Promise.reject(new Error(`the ${ask.op} request is over ${MAX_REQUEST_BYTES} bytes`));
    let cancel: () => void;
    return new Promise<ModAnswer>((resolve, reject) => {
      cancel = () => { this.pending.delete(frame.id); reject(new Error("Claude Code did not answer in time.")); };
      signal?.addEventListener("abort", cancel, { once: true });
      this.pending.set(frame.id, { op: ask.op, resolve, reject });
      reader.socket.write(`${line}\n`);
    }).finally(() => signal?.removeEventListener("abort", cancel));
  };

  readonly watch = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  readonly stream = (sink: (deltas: ModDelta[]) => void, compaction?: (edge: ModCompaction) => void, lost?: () => void): void => {
    this.detachBound();
    this.sink = { deltas: sink, compaction, lost };
    this.askStream();
  };

  readonly streamBound = (session: string, deltas: (deltas: ModDelta[]) => void, compaction: (edge: ModCompaction) => void, lost: () => void): (() => void) => {
    const sink = { binding: { session, id: requestId() }, deltas, compaction, lost };
    this.detachBound();
    this.sink = sink;
    this.askStream();
    return () => { if (this.sink === sink) this.detachBound(); };
  };

  private detachBound(): void {
    if (this.sink?.binding === undefined) return;
    this.heardNoMore();
    const id = this.streamId;
    this.sink = undefined;
    this.streamId = undefined;
    if (id !== undefined && this.reader.state === "ready") {
      const request: StreamRequest = { id, op: "unstream" };
      this.reader.socket.write(`${JSON.stringify(request)}\n`);
    }
  }

  readonly close = (): void => {
    this.waiting = false;
    this.detachBound();
    this.setReader({ state: "absent" });
    this.rejectAll("the command feed closed");
    for (const s of this.connections) s.destroy();
    this.server.close();
  };

  private accept(s: Socket): void {
    this.connections.add(s);
    s.on("close", () => this.disconnected(s));
    s.on("error", () => s.destroy());
    firstLine(s, (why) => this.drop(s, why), (line) => {
      try {
        const frame = parseModFrame(line);
        if (frame.op === "hello") this.hello(s, frame);
        else this.answer(s, frame);
      } catch (e) {
        this.drop(s, (e as Error).message);
      }
    });
  }

  private disconnected(s: Socket): void {
    this.connections.delete(s);
    if (this.reader.state !== "ready" || this.reader.socket !== s) return;
    this.heardNoMore();
    this.setReader({ state: "absent" });
    this.rejectAll("the command mod's reader disconnected before it answered");
  }

  /** The latest hello decides: it replaces the reader before it, accepted or not. */
  private hello(s: Socket, frame: ModHello): void {
    this.waiting = false;
    if (this.reader.state === "ready") {
      this.heardNoMore();
      this.reader.socket.destroy();
      this.rejectAll("a new command reader replaced the one this request was sent to");
    }
    const refusal = helloRefusal(frame);
    if (refusal !== undefined) {
      this.setReader(refusal);
      s.end(`${JSON.stringify({ op: "refused", reason: refusal.reason })}\n`);
      return;
    }
    this.setReader({ state: "ready", socket: s, claude: frame.claude });
    s.write('{"op":"ready"}\n');
    this.askStream();
  }

  private heardNoMore(): void {
    if (this.streamId === undefined) return;
    try {
      this.sink?.lost?.();
    } catch (e) {
      this.warn(`command socket: the loss of a reader was not recorded: ${(e as Error).message}`);
    }
  }

  private askStream(): void {
    if (!this.sink || this.reader.state !== "ready") return;
    const frame: StreamRequest = { id: requestId(), op: "stream", ...(this.sink.binding && { binding: this.sink.binding }) };
    this.streamId = frame.id;
    this.reader.socket.write(`${JSON.stringify(frame)}\n`);
  }

  /** An answer connection carries one answer; the server resolves its request and says `ok`. */
  private answer(s: Socket, frame: ModAnswer): void {
    if (frame.op === "deltas" || frame.op === "compaction") {
      if (frame.id !== this.streamId) return this.drop(s, `${frame.op === "deltas" ? "reply text" : "a compaction edge"} under a stream this server did not ask the current reader for`);
      try {
        if (frame.op === "deltas") this.sink?.deltas?.(frame.deltas);
        else this.sink?.compaction?.({ attemptId: frame.attemptId, phase: frame.phase, ...(frame.reason ? { reason: frame.reason } : {}) });
      } catch (e) {
        this.warn(`command socket: ${frame.op === "deltas" ? "streamed reply text" : "a compaction edge"} was not journaled: ${(e as Error).message}`);
      }
      return void s.end("ok\n");
    }
    if (frame.op === "lost") {
      if (frame.id !== this.streamId) return this.drop(s, "a lost-feed notice under a stream this server did not ask the current reader for");
      this.heardNoMore();
      return void s.end("ok\n");
    }
    const waiting = this.pending.get(frame.id);
    if (!waiting) return this.drop(s, `an answer to unknown request ${frame.id}`);
    if (frame.op !== waiting.op && frame.op !== "error") return this.drop(s, `a ${frame.op} answer to a ${waiting.op} request`);
    this.pending.delete(frame.id);
    waiting.resolve(frame);
    s.end("ok\n");
  }

  private setReader(reader: Reader): void {
    this.reader = reader;
    this.streamId = undefined;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (e) {
        this.warn(`command socket: a watcher failed: ${(e as Error).message}`);
      }
    }
  }

  private drop(s: Socket, why: string): void {
    this.warn(`command socket: ${why}; closing the connection`);
    s.destroy();
  }

  private rejectAll(why: string): void {
    for (const waiting of this.pending.values()) waiting.reject(new Error(why));
    this.pending.clear();
  }
}

/** Serve this process's command socket for the Claude Code process `claudePid`. */
export async function openCommandFeed(claudePid: number, opts: { warn(msg: string): void }): Promise<CommandFeed> {
  if (process.platform === "win32") {
    return { unsupported: () => WINDOWS_UNSUPPORTED, awaiting: () => false, readerStatus: () => ({ attached: false, awaiting: false, reason: WINDOWS_UNSUPPORTED }), request: () => Promise.reject(new Error(WINDOWS_UNSUPPORTED)), watch: () => () => {}, stream: () => {}, streamBound: () => () => {}, close: () => {} };
  }
  removeDeadSockets();
  const feed = new CommandSocket(opts.warn);
  const path = commandSocketPath(claudePid);
  await new Promise<void>((resolve, reject) => {
    feed.server.once("error", reject);
    feed.server.listen(path, () => resolve());
  });
  try {
    chmodSync(path, 0o600);
  } catch (e) {
    feed.close();
    throw e;
  }
  return feed;
}
