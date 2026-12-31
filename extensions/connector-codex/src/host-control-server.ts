import { lstatSync, unlinkSync, type Stats } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import {
  assertControlEndpoint,
  assertControlSocketDir,
  serverExchange,
  type ControlEndpoint,
  type SealedReply,
} from "@cotal-ai/core";
import { sessionReply, sleepCheckReply, type QuiesceReply, type UnquiesceReply } from "@cotal-ai/connector-core";
import type { CodexWorkerHandle } from "./host-surface.js";

export interface CodexControlServerDeps {
  getWorker(): CodexWorkerHandle;
  onShutdown(): void;
  onUpgradeConnector(frame: Record<string, unknown>): Promise<Record<string, unknown>>;
}

function sendSealed(sock: Socket, seal: (body: string) => SealedReply, body: Record<string, unknown>): void {
  try { sock.end(seal(JSON.stringify(body)).line); } catch { /* client gone */ }
}

async function runQuiesce(worker: CodexWorkerHandle): Promise<QuiesceReply> {
  const onQuiesce = worker.controlOpts().onQuiesce;
  if (!onQuiesce) return { ok: false, reason: "sleep quiesce is not supported by this connector" };
  const wasQuiesced = worker.agent.quiesced;
  let reply: QuiesceReply;
  try {
    reply = await onQuiesce();
  } catch (e) {
    reply = { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
  if (reply.ok === false && !wasQuiesced && worker.agent.quiesced) {
    try { await worker.agent.unquiesce(); } catch (e) {
      reply = { ok: false, reason: `${reply.reason}; unquiescing the half-latched gate also failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  return reply;
}

async function runUnquiesce(worker: CodexWorkerHandle): Promise<UnquiesceReply> {
  const onUnquiesce = worker.controlOpts().onUnquiesce;
  if (!onUnquiesce) { await worker.agent.unquiesce(); return { ok: true }; }
  try { return await onUnquiesce(); }
  catch (e) { return { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
}

async function handleCodexControlRequest(
  sock: Socket,
  request: string,
  seal: (body: string) => SealedReply,
  deps: CodexControlServerDeps,
): Promise<void> {
  let frame: Record<string, unknown>;
  try { frame = JSON.parse(request) as Record<string, unknown>; }
  catch { sock.destroy(); return; }

  const op = frame.op;
  if (op === "shutdown") { sendSealed(sock, seal, { ok: true }); deps.onShutdown(); return; }
  const worker = deps.getWorker();
  if (op === "retry-after-manager-recovery") {
    sendSealed(sock, seal, { ok: Object.keys(frame).length === 1 && (worker.agent.retryAfterManagerRecovery?.() ?? false) });
    return;
  }
  if (op === "session") {
    const opts = worker.controlOpts();
    const sleep = await sleepCheckReply(opts.onSleepCheck, frame.sleep === true);
    sendSealed(sock, seal, sessionReply(opts.onSession?.(), sleep, opts.sessionConfirmed?.()));
    return;
  }
  if (op === "version") { sendSealed(sock, seal, { ok: true, version: worker.version, retryAfterManagerRecovery: typeof worker.agent.retryAfterManagerRecovery === "function" }); return; }
  if (op === "quiesce") { sendSealed(sock, seal, await runQuiesce(worker)); return; }
  if (op === "unquiesce") { sendSealed(sock, seal, await runUnquiesce(worker)); return; }
  if (op === "upgrade-connector") {
    let reply: Record<string, unknown>;
    try { reply = await deps.onUpgradeConnector(frame); }
    catch (e) { reply = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    sendSealed(sock, seal, reply);
    return;
  }
  if (op === "fork-source") {
    if (worker.agent.quiesced) { sendSealed(sock, seal, { ok: false }); return; }
    const closed = new AbortController();
    const abort = (): void => closed.abort();
    sock.once("close", abort);
    if (sock.destroyed) abort();
    let reply: Record<string, unknown>;
    try { reply = await worker.controlOpts().onForkSource?.(frame, closed.signal) ?? { ok: false }; }
    finally { sock.off("close", abort); }
    sendSealed(sock, seal, reply);
    return;
  }
  if (worker.agent.quiesced) { sendSealed(sock, seal, {}); return; }
  sendSealed(sock, seal, { ok: false, error: "codex runs cotal in-process; hook control is unsupported" });
}

function attachStaleSocketRetry(server: Server, path: string, isBound: () => boolean): void {
  let retried = false;
  const emit = server.emit.bind(server);
  server.emit = (event: string | symbol, ...args: unknown[]): boolean => {
    const error = args[0] as NodeJS.ErrnoException | undefined;
    if (event !== "error" || isBound() || retried || process.platform === "win32" ||
        path.startsWith("\0") || error?.code !== "EADDRINUSE") return emit(event, ...args);
    retried = true;
    let original: Stats | undefined;
    try {
      original = lstatSync(path);
      if (!original.isSocket()) return emit(event, ...args);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return emit(event, ...args);
    }
    const probe = connect(path);
    let settled = false;
    const finish = (stale: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      probe.destroy();
      server.off("close", cancel);
      if (!stale) { emit(event, ...args); return; }
      try {
        const current = lstatSync(path);
        if (!original || !current.isSocket() || current.dev !== original.dev || current.ino !== original.ino) {
          emit(event, ...args);
          return;
        }
        unlinkSync(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") { emit("error", e); return; }
      }
      server.listen(path);
    };
    const cancel = (): void => { settled = true; clearTimeout(deadline); probe.destroy(); };
    const deadline = setTimeout(() => finish(false), 250);
    server.once("close", cancel);
    probe.once("connect", () => finish(false));
    probe.once("error", (e: NodeJS.ErrnoException) => finish(e.code === "ECONNREFUSED" || e.code === "ENOENT"));
    return true;
  };
}

/** Resident authenticated control socket server for the Codex host supervisor. */
export function startCodexControlServer(endpoint: ControlEndpoint, deps: CodexControlServerDeps): Server {
  const { path } = endpoint;
  assertControlEndpoint(endpoint);
  const server = createServer((sock) => {
    sock.on("error", () => { /* ignore client errors */ });
    serverExchange(sock, endpoint, ({ request, seal }) => void handleCodexControlRequest(sock, request, seal, deps));
  });
  let bound = false;
  attachStaleSocketRetry(server, path, () => bound);
  server.on("error", (e) => {
    process.stderr.write(`[cotal-connector] control server error: ${(e as Error).message}\n`);
    if (!bound) process.exit(1);
  });
  try {
    assertControlSocketDir(path);
  } catch (e) {
    process.nextTick(() => server.emit("error", e));
    return server;
  }
  server.listen(path, () => {
    bound = true;
    process.stderr.write(`[cotal-connector] control socket: ${path}\n`);
  });
  return server;
}
