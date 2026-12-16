/**
 * How a plain Claude Code session's local server wakes the session. The server writes the
 * connection id and a bounded preview, or an opt-in whole-message offer, to its private socket.
 * The native reader (`monitor.ts`) validates each frame before the hooks module can admit it.
 * Only a separate confirmed native receipt commits an inline offer. The server and native reader
 * are children of the same Claude Code host process,
 * whose pid names the session's sockets. Classic monitors instead receive that pid in CLAUDE_PID.
 * Each server's own pid completes its socket's name, so a restarted or second server never takes
 * another's.
 */
import { approvalFrame } from "./approval-notice.js";
import type { ApprovalNotice } from "./app-host.js";
import { readdirSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { InlineDeliveryBatch, InlineDeliveryPayload, RenderedInboxPreview } from "@cotal-ai/connector-core";
import { NativeDeliveries } from "./native-deliveries.js";
import { openPersonalHookServer, type NativeLifecycle, type PersonalHookHandler, type PersonalHookReply } from "./personal-hook-server.js";
import { NATIVE_ID, PERSONAL_LIFECYCLE } from "./personal-hook-routes.js";
import { nativeSocketPath, WAKE_ENTRY, wakeDir, wakeServerAlive, wakeSocketPath } from "./wake-paths.js";
export { nativeSocketPath, wakeSocketPath, wakeSockets } from "./wake-paths.js";

/** A connection id the feed carries. Gateway ids are UUIDs, so anything else is not one. */
export const WAKE_ID = NATIVE_ID;


interface WakeFeed {
  /** Write one bounded preview + `id` to every monitor reading the feed. False when none is. */
  send(id: string, preview: RenderedInboxPreview, session?: string): boolean;
  /** Tell the monitors of one native session what the person decided about its pending request. */
  notifyApproval(session: string, notice: ApprovalNotice): boolean;
  /** Surface an authorized personal workflow turn through the native session reader. */
  sendTurn(session: string, id: string, text: string): boolean;
  supportsInline(session: string): boolean;
  inlinePending(session: string): boolean;
  fitsInline(id: string, session: string, payload: InlineDeliveryPayload): boolean;
  sendInline(id: string, session: string, batch: InlineDeliveryBatch, settled: (delivered: boolean) => void, retry: () => void): boolean;
  /** Native lifecycle frames are routed by their explicit session identity, never reader order. */
  onNative(fn: NativeLifecycle): void;
  onPrompt(handle: PersonalHookHandler, reply: PersonalHookReply): void;
  /** Whether a monitor is reading the feed now. */
  watched(session?: string): boolean;
  /** Run `fn` each time a monitor starts reading. */
  onReader(fn: () => void): void;
  close(): void;
}

/** Serve this process's feed for the Claude Code process `claudePid`. */
export async function openWakeFeed(claudePid: number): Promise<WakeFeed> {
  const dir = wakeDir();
  if (process.platform !== "win32") {
    // A socket whose server pid is gone was left by a server that exited without closing it.
    for (const name of readdirSync(dir)) {
      const server = WAKE_ENTRY.exec(name.endsWith(".native") ? name.slice(0, -7) : name)?.[2];
      if (server && !wakeServerAlive(Number(server))) rmSync(join(dir, name), { force: true });
    }
  }
  const path = wakeSocketPath(claudePid);
  const readers = new Map<Socket, { session?: string; inline: boolean }>();
  const joined: Array<() => void> = [];
  const deliveries = new NativeDeliveries(path);
  let native: NativeLifecycle | undefined;
  let prompt: PersonalHookHandler | undefined;
  let promptReply: PersonalHookReply | undefined;
  let hooks: Awaited<ReturnType<typeof openPersonalHookServer>>;
  const nativeSockets = new Set<Socket>();
  const lifecycle = createServer((s) => {
    nativeSockets.add(s);
    let buffer = "";
    s.setEncoding("utf8");
    s.on("data", (piece: string) => {
      buffer += piece;
      if (buffer.length > 16_384) { s.destroy(); return; }
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      s.removeAllListeners("data");
      try {
        const frame = JSON.parse(buffer.slice(0, end)) as { op?: string; event?: Record<string, unknown> };
        if (frame.op === "inline") { s.end(`${JSON.stringify(deliveries.request(frame))}\n`); return; }
        if (frame.op !== "native" || !frame.event || !native) { s.destroy(); return; }
        if (typeof frame.event.hook_event_name !== "string" || !PERSONAL_LIFECYCLE.has(frame.event.hook_event_name)) { s.destroy(); return; }
        void native(frame.event, false).then(() => s.end('{"ok":true}\n'), () => s.end('{"ok":false}\n'));
      } catch { s.destroy(); }
    });
    s.on("close", () => nativeSockets.delete(s));
    s.on("error", () => s.destroy());
  });
  const server = createServer((s) => {
    const watch = (session?: string, inline = false) => { readers.set(s, { session, inline }); for (const fn of joined) fn(); };
    watch();
    let buffer = "";
    s.setEncoding("utf8");
    s.on("data", (piece: string) => {
      buffer += piece;
      if (buffer.length > 512) { s.destroy(); return; }
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      s.removeAllListeners("data");
      try {
        const frame = JSON.parse(buffer.slice(0, end)) as { op?: string; session?: string; inline?: number };
        if (frame.op === "watch" && typeof frame.session === "string" && WAKE_ID.test(frame.session)) watch(frame.session, frame.inline === 1);
        else s.destroy();
      } catch { s.destroy(); }
    });
    s.on("close", () => { readers.delete(s); deliveries.dropReader(s); });
    s.on("error", () => s.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      lifecycle.once("error", reject);
      lifecycle.listen(nativeSocketPath(path), () => resolve());
    });
  } catch (error) { server.close(); throw error; }
  try { hooks = await openPersonalHookServer(claudePid, () => native, () => prompt, () => promptReply); }
  catch { process.stderr.write("[cotal-connector] authenticated personal hooks are unavailable; Claude's dialog answers locally\n"); }
  return {
    onNative: (fn) => { native = fn; },
    onPrompt: (handle, reply) => { prompt = handle; promptReply = reply; },
    supportsInline: (session) => [...readers.values()].some((reader) => reader.session === session && reader.inline),
    inlinePending: (session) => deliveries.pending(session),
    fitsInline: (id, session, payload) => deliveries.fits(id, session, payload),
    sendInline(id, session, batch, settled, retry) {
      const reader = [...readers].find(([, owner]) => owner.session === session && owner.inline)?.[0];
      return !!reader && deliveries.send(reader, id, session, batch, settled, retry);
    },
    send(id, preview, session) {
      if (!WAKE_ID.test(id)) throw new Error(`not a connection id: ${JSON.stringify(id)}`);
      const frame = JSON.stringify({ id, preview });
      if (frame.length > 4_096) throw new Error(`Cotal wake preview frame is ${frame.length} characters, over 4096`);
      let sent = false;
      for (const [s, owner] of readers) {
        if (session !== undefined && owner.session !== session) continue;
        s.write(`${frame}\n`);
        sent = true;
      }
      return sent;
    },
    notifyApproval(session, notice) {
      if (!WAKE_ID.test(session)) throw new Error(`not a native session: ${JSON.stringify(session)}`);
      if (!approvalFrame({ approval: notice })) throw new Error("not an approval notice");
      const frame = JSON.stringify({ approval: notice });
      let sent = false;
      for (const [s, owner] of readers) {
        if (owner.session !== session) continue;
        s.write(`${frame}\n`);
        sent = true;
      }
      return sent;
    },
    sendTurn(session, id, text) {
      if (!WAKE_ID.test(session) || !WAKE_ID.test(id)) throw new Error("invalid native turn route");
      const frame = JSON.stringify({ turn: { id, text } });
      if (frame.length > 12_288) throw new Error("native turn frame is too large");
      let sent = false;
      for (const [s, owner] of readers) {
        if (owner.session !== session) continue;
        s.write(`${frame}\n`);
        sent = true;
      }
      return sent;
    },
    watched: (session) => [...readers.values()].some((reader) => session === undefined || reader.session === session),
    onReader: (fn) => void joined.push(fn),
    close() {
      hooks?.close();
      deliveries.close();
      for (const s of readers.keys()) s.destroy();
      for (const s of nativeSockets) s.destroy();
      lifecycle.close();
      server.close();
    },
  };
}
