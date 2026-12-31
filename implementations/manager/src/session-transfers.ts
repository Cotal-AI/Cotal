/**
 * A saved session's way to another computer (SPEC 13.22): this Manager as the target (`chat-receive`) and as the source
 * (`chat-send`). The bytes go through the space's `artifacts` endpoint as one shared file. Everything here lives in
 * memory. A Manager that restarts retires the names it finds written down and starts no transfer again.
 */
import { randomBytes } from "node:crypto";
import {
  EpEnvelopeError, fetchArtifactTo, giveArtifact, principalKey, rejectionText, sessionTransferActor, SESSION_TRANSFER_MAX_MS, ShareUnconfirmed, unshareArtifact,
  type EpCaller, type ReceivedSession, type SessionTransferReceiver,
} from "@cotal-ai/core";
import type { ExecutionConnector } from "./execution-connector.js";
import { sameCaller, type HarnessSessions, type SessionForTransfer } from "./harness-sessions.js";
import type { ChatReceiveInput, ChatReceiveOutput, ChatSendInput, ChatSendOutput, ChatSendState } from "./session-transfer-contract.js";
import { openSessionCopy, roomForSession, type SessionCopy } from "./session-transfer-file.js";
import { TransferName, type TransferNameHost } from "./session-transfer-name.js";

/** How long a transfer of `size` bytes may take: half an hour, and a minute for each 8 MiB. It ends well before the
 *  host's own end, so that a name can still give its share up. */
const lifetimeMs = (size: number): number => Math.min(30 * 60_000 + Math.ceil(size / (8 * 1024 * 1024)) * 60_000, SESSION_TRANSFER_MAX_MS - 15 * 60_000);
const MAX_SENDS = 4;
/** Transfers that ended, kept so that their person can still read how. */
const MAX_ENDED = 64;
const MEDIA_TYPE = "application/octet-stream";
/** The detail of a refusal that names the caller's own running transfer. */
const RUNNING_TRANSFER = "ai.cotal.manager.session-transfer";

/** The sentences a transfer ends with. None names a line, a title or a folder. */
const ENDED = {
  person: "It was ended before the chat was started.",
  time: "It took too long, so it was ended.",
  manager: "The Manager stopped, so the transfer was ended.",
  started: "The chat was started from the received copy.",
  size: "The file that arrived is not the size that was announced, so it was thrown away.",
  bytes: "The file that arrived is not the file that was sent, so it was thrown away.",
  session: "The file that arrived is not a whole chat of this agent, so it was thrown away.",
  fetch: "The chat could not be fetched from the space's file store.",
  copy: "The chat changed or could not be copied whole. List the chats again and retry.",
  room: "This computer has too little free space for a copy of the chat.",
  store: "The chat could not be put into the space's file store.",
} as const;

/** An end with a sentence of its own. */
class TransferEnd extends Error {}

interface Transfer {
  readonly id: string;
  readonly caller: EpCaller;
  readonly expiresAt: number;
  readonly stop: AbortController;
  reason?: string;
  name?: TransferName;
  copy?: SessionCopy;
  file?: { digest: string; ref: string };
  /** The share is known to be over. */
  givenUp?: boolean;
  /** What still uses the copy or the name. */
  work: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}
interface Receive extends Transfer {
  state: ChatReceiveOutput["state"];
  readonly connector: ExecutionConnector;
  readonly cwd: string;
  readonly size: number;
  readonly source: string;
  received: number;
  session?: ReceivedSession;
  handle?: string;
}
interface Send extends Transfer {
  state: ChatSendState["state"];
  readonly asked: string;
  readonly target: string;
  size?: number;
  sent: number;
}

const refuse = (code: "failed-precondition" | "resource-exhausted" | "permission-denied" | "not-found" | "unimplemented", message: string, details?: { kind: string; transfer: string }[]): EpEnvelopeError =>
  new EpEnvelopeError(code, message, details, "not-executed");
const who = (caller: EpCaller): string => principalKey(caller.owner, caller.actor).key;

export class SessionTransfers {
  private readonly receives = new Map<string, Receive>();
  private readonly sends = new Map<string, Send>();
  private opening = false;
  private stopped = false;

  constructor(private readonly host: {
    sessions: HarnessSessions;
    instanceId: () => string;
    /** What a transfer's names need, or undefined on a Manager that no signed-in person's host registered. */
    names: () => TransferNameHost | undefined;
  }) {}

  private names(caller: EpCaller): TransferNameHost {
    this.host.sessions.admit(caller);
    const names = this.host.names();
    if (!names || this.stopped) throw refuse("unimplemented", "this Manager takes part in no session transfer");
    return names;
  }

  private find<T extends Transfer>(transfers: Map<string, T>, id: string, caller: EpCaller): T {
    const found = transfers.get(id);
    if (!found || !sameCaller(found.caller, caller)) throw refuse("not-found", "this Manager knows no such session transfer of this caller");
    return found;
  }

  /** `chat-receive`: this Manager is the target. */
  async receive(input: ChatReceiveInput, caller: EpCaller, served: string): Promise<ChatReceiveOutput> {
    const names = this.names(caller);
    if ("agent" in input) return this.shown(await this.open(names, input, caller, served));
    const transfer = this.find(this.receives, input.transfer, caller);
    if (input.end) this.endReceive(transfer, ENDED.person);
    else if (input.file) this.take(transfer, input.file);
    return this.shown(transfer);
  }

  /** `chat-send`: this Manager is the source. */
  async send(input: ChatSendInput, caller: EpCaller, served: string): Promise<ChatSendOutput> {
    const names = this.names(caller);
    if ("measure" in input) return { size: await this.host.sessions.sizeForTransfer(input.handle, caller) };
    let transfer: Send;
    if ("handle" in input) transfer = await this.start(names, input, caller, served);
    else {
      transfer = this.find(this.sends, input.transfer, caller);
      if (input.end) this.endSend(transfer, ENDED.person);
    }
    const { id, state, size, sent, file, reason } = transfer;
    return { transfer: id, state, ...(size !== undefined && { size, sent }), ...(state === "sent" && file && { file }), ...(state === "ended" && { reason }) };
  }

  /** End every transfer: the Manager stops. */
  stop(): void {
    this.stopped = true;
    for (const transfer of this.receives.values()) this.endReceive(transfer, ENDED.manager);
    for (const transfer of this.sends.values()) this.endSend(transfer, ENDED.manager);
  }

  private shown(t: Receive): ChatReceiveOutput {
    if (t.state === "ready") t.handle = this.host.sessions.receivedHandle(t.handle, {
      caller: t.caller, connector: t.connector.name, cwd: t.cwd, transfer: t.id, session: t.session!, take: () => this.startReceived(t),
    });
    return {
      transfer: t.id, state: t.state, expiresAt: new Date(t.expiresAt).toISOString(),
      ...(t.state === "open" && { receiver: { actor: t.name!.actor, lifecycleUid: t.name!.lifecycleUid } }),
      ...(t.state === "receiving" && { received: t.received }),
      ...(t.state === "ready" && { handle: t.handle }),
      ...(t.state === "ended" && { reason: t.reason }),
    };
  }

  private async open(names: TransferNameHost, input: Extract<ChatReceiveInput, { agent: string }>, caller: EpCaller, served: string): Promise<Receive> {
    const running = [...this.receives.values()].find((t) => t.state !== "ended");
    if (running || this.opening)
      throw refuse("resource-exhausted", "this computer receives another chat already; end that transfer first or wait for it",
        running && sameCaller(running.caller, caller) ? [{ kind: RUNNING_TRANSFER, transfer: running.id }] : undefined);
    this.opening = true;
    try {
      const { connector, cwd } = await this.host.sessions.launchTarget(input.agent, input.cwd);
      if (!connector.sessions?.readReceived || !connector.supportsFileSnapshotFork)
        throw refuse("failed-precondition", `${connector.name} can't start from a chat of another computer on this host`);
      // The received file and the fork that a start makes of it stand side by side for a moment.
      if (!roomForSession(input.size, 2)) throw refuse("resource-exhausted", ENDED.room);
      const id = randomBytes(16).toString("hex"), expiresAt = Date.now() + lifetimeMs(input.size);
      const name = await TransferName.take(names, id, "in", served, expiresAt);
      try { await name.checkFiles(); } catch (e) { name.end(); throw e; }
      if (this.stopped) { name.end(); throw refuse("unimplemented", ENDED.manager); }
      const transfer: Receive = {
        id, caller, expiresAt, connector, cwd, name, size: input.size, source: input.source.instanceId, received: 0,
        state: "open", stop: new AbortController(), work: Promise.resolve(),
      };
      this.keep(this.receives, transfer, () => this.endReceive(transfer, ENDED.time));
      this.log(transfer, `receives a chat of ${input.size} bytes from Manager ${transfer.source}`);
      return transfer;
    } finally { this.opening = false; }
  }

  private take(t: Receive, file: { digest: string; ref: string }): void {
    if (t.file?.digest === file.digest && t.file.ref === file.ref) return;
    if (t.state !== "open") throw refuse("failed-precondition", t.state === "ended" ? `this transfer has ended: ${t.reason}` : "this transfer has its file already");
    Object.assign(t, { file, state: "receiving" });
    t.work = this.fetch(t, file).then(() => { if (t.state === "receiving") { t.state = "ready"; this.log(t, "is ready to start"); } },
      (e: unknown) => {
        if (!(e instanceof TransferEnd)) this.log(t, `failed: ${rejectionText(e)}`);
        this.endReceive(t, e instanceof TransferEnd ? e.message : ENDED.fetch);
      });
  }

  /** Fetch the file named, check it whole, and give the share up. */
  private async fetch(t: Receive, file: { digest: string; ref: string }): Promise<void> {
    const { signal } = t.stop, copy = t.copy = openSessionCopy();
    await t.name!.use(async (files) => {
      await fetchArtifactTo(files, file.digest, { ref: file.ref }, ({ name, size }) => {
        if (size !== t.size) throw new TransferEnd(ENDED.size);
        if (name !== t.id) throw new TransferEnd(ENDED.bytes);
        return (piece) => { signal.throwIfAborted(); copy.write(piece); t.received += piece.byteLength; };
      }, { signal });
      await this.giveUp(t, files);
    });
    t.session = await t.connector.sessions!.readReceived!({ fd: copy.fd, size: t.size, signal }).catch((e: unknown) => {
      signal.throwIfAborted();
      this.log(t, `was refused by the connector: ${rejectionText(e)}`);
      throw new TransferEnd(ENDED.session);
    });
    signal.throwIfAborted();
  }

  /** The one start of a received session: its open copy, or undefined when the transfer is over. */
  private startReceived(t: Receive) {
    if (t.state !== "ready") return undefined;
    const file = t.copy!.release(t.size);
    this.endReceive(t, ENDED.started);
    return file;
  }

  private async start(names: TransferNameHost, input: Extract<ChatSendInput, { receiver: unknown }>, caller: EpCaller, served: string): Promise<Send> {
    const asked = JSON.stringify([input.handle, input.target.instanceId, input.receiver.actor, input.receiver.lifecycleUid]);
    const known = this.sends.get(input.transfer);
    if (known) {
      if (sameCaller(known.caller, caller) && known.asked === asked) return known;
      throw refuse("failed-precondition", "this Manager has another session under this transfer's ID");
    }
    if ([...this.sends.values()].filter((t) => t.state === "sending").length >= MAX_SENDS)
      throw refuse("resource-exhausted", `this computer sends ${MAX_SENDS} chats already; wait for one to end`);
    const t: Send = {
      id: input.transfer, caller, expiresAt: Date.now() + lifetimeMs(Number.MAX_SAFE_INTEGER), asked, target: input.target.instanceId,
      state: "sending", sent: 0, stop: new AbortController(), work: Promise.resolve(),
    };
    this.keep(this.sends, t, () => this.endSend(t, ENDED.time));
    try {
      const session = await this.host.sessions.forTransfer(input.handle, { caller, requestId: served });
      const name = t.name = await TransferName.take(names, t.id, "out", served, t.expiresAt);
      // The receiver is what the host recorded, never what the request says or the roster shows.
      const r = name.receiver, want: SessionTransferReceiver = { transfer: t.id, owner: caller.owner, instanceId: input.target.instanceId, lifecycleUid: input.receiver.lifecycleUid };
      if (!r || r.transfer !== want.transfer || r.owner !== want.owner || r.instanceId !== want.instanceId || r.lifecycleUid !== want.lifecycleUid ||
          input.receiver.actor !== sessionTransferActor(t.id, "in"))
        throw refuse("permission-denied", "the receiver named is not the one that the space's host has for this transfer");
      t.stop.signal.throwIfAborted();
      t.work = this.upload(t, session, r).then(() => { if (t.state === "sending") { t.state = "sent"; this.log(t, "is sent"); } },
        (e: unknown) => {
          if (!(e instanceof TransferEnd)) this.log(t, `failed: ${rejectionText(e)}`);
          this.endSend(t, e instanceof TransferEnd ? e.message : ENDED.store);
        });
      this.log(t, `sends a chat to Manager ${t.target}`);
      return t;
    } catch (e) {
      // Nothing was stored, so the same transfer can be asked for again with another handle.
      clearTimeout(t.timer);
      this.sends.delete(t.id);
      t.name?.end();
      throw e;
    }
  }

  /** Copy the session, put the copy into the file store and share it with the receiver. */
  private async upload(t: Send, session: SessionForTransfer, to: SessionTransferReceiver): Promise<void> {
    const { signal } = t.stop, copy = t.copy = openSessionCopy();
    const { size, sha256 } = await session.copyTo(copy, { signal, begin: (bytes) => {
      if (!roomForSession(bytes, 1)) throw new TransferEnd(ENDED.room);
      t.size = bytes;
    } }).catch((e: unknown) => {
      signal.throwIfAborted();
      if (e instanceof TransferEnd) throw e;
      this.log(t, `could not copy the chat: ${rejectionText(e)}`);
      throw new TransferEnd(ENDED.copy);
    });
    t.size = size;
    let read = 0;
    const source = { size, read: async (offset: number, length: number) => {
      signal.throwIfAborted();
      const bytes = copy.read(offset, length);
      // A put reads the bytes once for the digest before it sends them.
      t.sent = Math.min(size, Math.max(0, (read += bytes.byteLength) - size));
      return bytes;
    } };
    await t.name!.use(async (files) => {
      try {
        const { part } = await giveArtifact(files, source, { name: t.id, mediaType: MEDIA_TYPE }, { owner: to.owner, actor: sessionTransferActor(t.id, "in"), lifecycleUid: to.lifecycleUid });
        t.file = { digest: part.digest, ref: part.ref };
      } catch (e) {
        const cause = e instanceof ShareUnconfirmed ? e : (e as Error).cause;
        if (cause instanceof ShareUnconfirmed) t.file = { digest: cause.share.digest, ref: cause.share.ref };
        if (t.file) await this.giveUp(t, files);
        if (e instanceof EpEnvelopeError && e.code === "resource-exhausted") throw new TransferEnd(`The space's file store has no room for the ${size} bytes of this chat: ${e.message}`.slice(0, 300));
        throw e;
      }
      if (t.file.digest !== `sha256:${sha256}`) { await this.giveUp(t, files); throw new TransferEnd(ENDED.copy); }
      if (signal.aborted) await this.giveUp(t, files);
    });
    t.sent = size;
    copy.close();
  }

  /** End the share. `not-found` says that the other side did it already. */
  private async giveUp(t: Transfer, files: Parameters<typeof unshareArtifact>[0]): Promise<void> {
    if (!t.file || t.givenUp) return;
    try { await unshareArtifact(files, t.file); }
    catch (e) { if (!(e instanceof EpEnvelopeError && e.code === "not-found")) { this.log(t, `could not end the share: ${rejectionText(e)}`); return; } }
    t.givenUp = true;
  }

  private keep<T extends Transfer>(transfers: Map<string, T>, t: T, atEnd: () => void): void {
    for (const [id, old] of transfers) if (transfers.size >= MAX_ENDED && old.reason !== undefined) transfers.delete(id);
    transfers.set(t.id, t);
    t.timer = setTimeout(atEnd, t.expiresAt - Date.now());
    t.timer.unref();
  }

  private endReceive(t: Receive, reason: string): void {
    if (t.state === "ended") return;
    if (t.handle) this.host.sessions.forget(t.handle);
    t.state = "ended";
    this.finish(t, reason);
  }

  private endSend(t: Send, reason: string): void {
    if (t.state === "ended") return;
    t.state = "ended";
    this.finish(t, reason);
  }

  /** Stop what runs, throw the copy away, end the share and retire the name, in that order. */
  private finish(t: Transfer, reason: string): void {
    t.reason = reason;
    clearTimeout(t.timer);
    t.stop.abort(new TransferEnd(reason));
    this.log(t, `ended: ${reason}`);
    const name = t.name;
    void t.work.catch(() => {}).then(async () => {
      t.copy?.close();
      if (t.file && !t.givenUp) await name?.use((files) => this.giveUp(t, files));
    }).catch((e: unknown) => this.log(t, `could not end the share: ${rejectionText(e)}`)).finally(() => name?.end());
  }

  /** Who asked, from where to where, how much and what came of it. Never what the session holds. */
  private log(t: Transfer, what: string): void {
    console.error(`• session transfer ${t.id} of ${who(t.caller)} on Manager ${this.host.instanceId()} ${what}`);
  }
}
