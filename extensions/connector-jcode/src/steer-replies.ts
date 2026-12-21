import { HarnessError, JcodeClient, unixSocketTransport, type ServerFrame } from "@1jehuang/jcode-sdk";
import { recordMcpReadyEvents } from "./native-mcp.js";

interface AttachMark {
  id?: number;
  /** The read so far after its last newline, while the reply is awaited. */
  tail: string;
  reply(frame: ServerFrame): void;
}
interface SteerReplies {
  capture?: (id: number) => void;
  late: Map<number, (reply: ServerFrame) => void>;
  attach?: AttachMark;
}
const replies = new WeakMap<JcodeClient, SteerReplies>();

/** Observe SDK-assigned request ids without changing frames or its request timeout. */
export async function connectSteerClient(socketPath: string, requestTimeoutMs?: number): Promise<JcodeClient> {
  const socket = await unixSocketTransport(socketPath);
  const state = steerRepliesState();
  let client: JcodeClient;
  try {
    client = await JcodeClient.connect({
      socketPath,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
      transport: {
        write(data) {
          // SDK Transport.write receives one encoded request frame. The SDK remains the sole
          // allocator of ids and the sole reader/correlator of replies, including partial chunks.
          const frame = JSON.parse(data) as { id: number; req: string };
          if (frame.req === "soft_interrupt" || frame.req === "cancel_soft_interrupts") state.capture?.(frame.id);
          if (frame.req === "attach_session" && state.attach && state.attach.id === undefined) state.attach.id = frame.id;
          socket.write(data);
        },
        onData: (listener) => socket.onData((chunk) => splitAtAttachReply(state, chunk, listener)),
        onClose: (listener) => socket.onClose(listener),
        close: () => socket.close(),
      },
    });
  } catch (error) {
    socket.close();
    throw error;
  }
  registerSteerReplies(client, state);
  recordMcpReadyEvents(client);
  return client;
}

/** Hand `chunk` to the SDK's reader, cut right after the armed attach's reply line. The SDK hands a
 *  reply with a waiter to the waiter, never to listeners, so the cut is where `reply` runs: after the
 *  listeners saw every frame read before the reply and before any frame after it. */
function splitAtAttachReply(state: SteerReplies, chunk: Buffer | string, read: (chunk: Buffer | string) => void): void {
  const attach = state.attach;
  if (attach?.id === undefined) return read(chunk);
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const lines = attach.tail + text;
  let start = 0;
  for (let end = lines.indexOf("\n"); end !== -1; start = end + 1, end = lines.indexOf("\n", start)) {
    const frame = replyTo(lines.slice(start, end), attach.id);
    if (!frame) continue;
    const cut = end + 1 - attach.tail.length;
    state.attach = undefined;
    read(text.slice(0, cut));
    attach.reply(frame);
    if (cut < text.length) read(text.slice(cut));
    return;
  }
  attach.tail = lines.slice(start);
  read(text);
}

function replyTo(line: string, id: number): ServerFrame | undefined {
  if (!line.includes("\"reply_to\"")) return undefined;
  try {
    const frame = JSON.parse(line) as ServerFrame;
    return frame.reply_to === id ? frame : undefined;
  } catch {
    return undefined;
  }
}

/** Call `reply` with the reply to `client`'s next `attach_session` when it is read, between the frames read
 *  before it and those read after it. A client its transport does not observe never calls it. The
 *  returned function disarms it. */
export function onAttachReply(client: JcodeClient, reply: (frame: ServerFrame) => void): () => void {
  const state = replies.get(client);
  if (!state) return () => {};
  const attach: AttachMark = { tail: "", reply };
  state.attach = attach;
  return () => { if (state.attach === attach) state.attach = undefined; };
}

/** A fresh observer state, before the client that writes through it exists. */
const steerRepliesState = (): SteerReplies => ({ late: new Map() });

/** Observe `client`'s correlated late replies. A client its transport did not report ids for gets
 *  no late reply, and its requests write and answer as usual. */
export function registerSteerReplies(client: JcodeClient, state: SteerReplies = steerRepliesState()): void {
  replies.set(client, state);
  client.on("event", (frame: ServerFrame) => {
    if (typeof frame.reply_to !== "number") return;
    const settle = state.late.get(frame.reply_to);
    if (!settle) return;
    state.late.delete(frame.reply_to);
    settle(frame);
  });
  client.on("close", () => state.late.clear());
}

/** Keep only a timed-out steer's correlated reply observable until its reservation is released. */
export function softInterruptWithLateReply(
  client: JcodeClient,
  session: string,
  content: string,
  settle: (accepted: boolean) => void,
): { request: Promise<void>; dispose: () => void } {
  return withLateReply(client, () => client.softInterrupt(session, content, false), (reply) => settle(reply.ev === "ok"));
}

/** Write one waiter-less request through `write` and hand its correlated reply frame, `error` or
 *  answer, to `settle`. A client its transport reports no ids for gets no settle. */
export function notifyWithReply(client: JcodeClient, write: () => void, settle: (reply: ServerFrame) => void): void {
  const state = replies.get(client);
  let id: number | undefined;
  if (state) state.capture = (value) => { id = value; };
  try {
    write();
  } finally {
    if (state) state.capture = undefined;
  }
  if (state && id !== undefined) state.late.set(id, settle);
}

/** Write one `soft_interrupt` through `write`, and after the SDK's own timeout hand its correlated
 *  reply frame to `settle`, until `dispose`. */
export function withLateReply<T>(
  client: JcodeClient,
  write: () => Promise<T>,
  settle: (reply: ServerFrame) => void,
): { request: Promise<T>; dispose: () => void } {
  const state = replies.get(client);
  if (!state) throw new Error("jcode connector: steer client has no request observer");
  let id: number | undefined;
  state.capture = (value) => { id = value; };
  let request: Promise<T>;
  try {
    // The SDK writes synchronously through its transport before returning the request's promise.
    request = write();
  } finally {
    state.capture = undefined;
  }
  let disposed = false;
  const dispose = (): void => {
    disposed = true;
    if (id !== undefined) state.late.delete(id);
  };
  request = request.catch((error: unknown) => {
    if (!disposed && id !== undefined && error instanceof HarnessError && error.code === "timeout")
      state.late.set(id, settle);
    throw error;
  });
  return { request, dispose };
}
