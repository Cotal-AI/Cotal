import { chmodSync, lstatSync, unlinkSync, type Stats } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import {
  assertControlEndpoint,
  assertControlSocketDir,
  serverExchange,
  type ControlEndpoint,
  type SealedReply,
} from "@cotal-ai/core";
import { sessionReply, type HookEvent, type QuiesceReply, type UnquiesceReply } from "@cotal-ai/connector-core";
import type { ClaudeSupervisorGuards } from "./seat-guards.js";
import type { ClaudeWorkerHandle } from "./seat-surface.js";
import { unquiesceClaudeSession } from "./session-gate.js";

const HANDOFF_DEADLINE_MS = 5_000;
const LEGACY_WRITE_DEADLINE_MS = 2_000;
const MAX_RECEIPT_BYTES = 256;

export interface ClaudeControlServerDeps {
  readonly guards: ClaudeSupervisorGuards;
  readonly fatalBind?: boolean;
  getWorker(): ClaudeWorkerHandle;
  onShutdown(): void;
  onUpgradeConnector(frame: Record<string, unknown>): Promise<Record<string, unknown>>;
  onHookSettled(): void;
}

export interface ClaudeControlServerHandle {
  readonly server: Server;
  inFlightHookCount(): number;
  drainHooks(): Promise<void>;
  close(): void;
}

function sendSealed(sock: Socket, seal: (body: string) => SealedReply, body: unknown): void {
  try { sock.end(seal(JSON.stringify(body)).line); } catch { /* client gone */ }
}

function writeReply(sock: Socket, sealed: SealedReply, awaitHandoff: boolean): Promise<boolean> {
  const { line } = sealed;
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    sock.once("error", () => done(false));
    sock.once("close", () => done(false));
    if (!awaitHandoff) {
      const stall = setTimeout(() => done(false), LEGACY_WRITE_DEADLINE_MS);
      stall.unref?.();
      try {
        sock.end(line, ((err?: Error | null) => { clearTimeout(stall); done(!err); }) as () => void);
      } catch {
        clearTimeout(stall);
        done(false);
      }
      return;
    }
    const deadline = setTimeout(() => { sock.destroy(); done(false); }, HANDOFF_DEADLINE_MS);
    deadline.unref?.();
    let receipt = Buffer.alloc(0);
    sock.on("data", (d: Buffer) => {
      receipt = Buffer.concat([receipt, d]);
      const nl = receipt.indexOf(0x0a);
      if (nl < 0 && receipt.length <= MAX_RECEIPT_BYTES) return;
      clearTimeout(deadline);
      const confirmed = nl >= 0 && nl <= MAX_RECEIPT_BYTES && sealed.receiptMatches(receipt.subarray(0, nl).toString("latin1"));
      try { if (confirmed) sock.end(); else sock.destroy(); } catch { /* gone */ }
      done(confirmed);
    });
    try {
      sock.write(line, (err?: Error | null) => { if (err) { clearTimeout(deadline); done(false); } });
    } catch {
      clearTimeout(deadline);
      done(false);
    }
  });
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

/** Resident authenticated control socket server for interactive Claude Code seats. */
export function startClaudeControlServer(endpoint: ControlEndpoint, deps: ClaudeControlServerDeps): ClaudeControlServerHandle {
  const { path } = endpoint;
  assertControlEndpoint(endpoint);
  const inFlightHooks = new Set<Promise<void>>();

  const handleRequest = async (sock: Socket, request: string, seal: (body: string) => SealedReply): Promise<void> => {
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
      const session = worker.session();
      sendSealed(sock, seal, sessionReply(session, worker.sleepCheck?.(), worker.confirmedSession?.() === session));
      return;
    }
    if (op === "saved-chat") {
      const saved = worker.savedChat?.(frame.directory);
      sendSealed(sock, seal, saved ? { ok: true, ...saved } : { ok: false });
      return;
    }
    if (op === "version") { sendSealed(sock, seal, { ok: true, version: worker.version, retryAfterManagerRecovery: typeof worker.agent.retryAfterManagerRecovery === "function" }); return; }
    if (op === "wake-status") { sendSealed(sock, seal, { ok: true, ...worker.wakeStatus() }); return; }
    if (op === "wake-channel" && typeof frame.active === "boolean") {
      const active = worker.setChannelActive(frame.active);
      sendSealed(sock, seal, { ok: true, active });
      return;
    }
    if (op === "quiesce") {
      const reply: QuiesceReply = worker.quiesce();
      sendSealed(sock, seal, reply);
      return;
    }
    if (op === "unquiesce") {
      await unquiesceClaudeSession(worker.agent);
      const reply: UnquiesceReply = { ok: true };
      sendSealed(sock, seal, reply);
      deps.onHookSettled();
      return;
    }
    if (op === "upgrade-connector") {
      let reply: Record<string, unknown>;
      try { reply = await deps.onUpgradeConnector(frame); }
      catch (e) { reply = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
      sendSealed(sock, seal, reply);
      return;
    }

    const forkSource = op === "fork-source";
    const ev = ((frame as { event?: unknown }).event ?? {}) as HookEvent;
    const awaitHandoff = !forkSource && (frame as { handoff?: unknown }).handoff === true;
    if (worker.agent.quiesced) {
      const reply = forkSource ? (worker.onQuiescedForkSource?.(frame) ?? { ok: false }) : {};
      await writeReply(sock, seal(JSON.stringify(reply)), awaitHandoff);
      return;
    }

    const workerId = deps.guards.activeWorkerId();
    const isPerm = !forkSource && ev.hook_event_name === "PermissionRequest";
    const run = (async () => {
      const closed = new AbortController();
      const abort = (): void => closed.abort();
      sock.once("close", abort);
      if (sock.destroyed) abort();
      let reply: Record<string, unknown>;
      try {
        reply = forkSource
          ? await worker.onForkSource?.(frame, closed.signal) ?? { ok: false }
          : await worker.handleHook(ev, { signal: closed.signal });
      } finally {
        sock.off("close", abort);
      }
      if (!forkSource && !isPerm) {
        const fenced = workerId === undefined ? undefined : deps.guards.deliverHookReply(workerId, reply);
        if (fenced === undefined) {
          // Retired worker: discard reply rather than delivering it; leave messages un-acked.
          await writeReply(sock, seal("{}"), false);
          worker.onHookReply(ev, false, awaitHandoff);
          return;
        }
        const delivered = await writeReply(sock, seal(JSON.stringify(fenced)), awaitHandoff);
        worker.onHookReply(ev, delivered, awaitHandoff);
        return;
      }
      const delivered = await writeReply(sock, seal(JSON.stringify(reply)), awaitHandoff);
      if (!forkSource) worker.onHookReply(ev, delivered, awaitHandoff);
    })();

    if (!isPerm) {
      inFlightHooks.add(run);
      void run.finally(() => {
        inFlightHooks.delete(run);
        if (inFlightHooks.size === 0) deps.onHookSettled();
      });
    }
    await run;
  };

  const server = createServer((sock) => {
    sock.on("error", () => { /* ignore client errors */ });
    serverExchange(sock, endpoint, ({ request, seal }) => void handleRequest(sock, request, seal));
  });
  let bound = false;
  attachStaleSocketRetry(server, path, () => bound);
  server.on("error", (e) => {
    process.stderr.write(`[cotal-connector] control server error: ${(e as Error).message}\n`);
    if (!bound && deps.fatalBind) process.exit(1);
  });
  try {
    assertControlSocketDir(path);
  } catch (e) {
    process.nextTick(() => server.emit("error", e));
    return { server, inFlightHookCount: () => inFlightHooks.size, drainHooks: () => Promise.allSettled([...inFlightHooks]).then(() => {}), close: () => server.close() };
  }
  server.listen(path, () => {
    bound = true;
    if (process.platform !== "win32" && !path.startsWith("\0")) {
      try { chmodSync(path, 0o600); } catch { /* ignore */ }
    }
    process.stderr.write(`[cotal-connector] control socket: ${path}\n`);
  });
  return {
    server,
    inFlightHookCount: () => inFlightHooks.size,
    drainHooks: async () => { await Promise.allSettled([...inFlightHooks]); },
    close: () => { try { server.close(); } catch { /* ignore */ } },
  };
}
