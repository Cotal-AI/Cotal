/**
 * The `cotal daemon serve` listener: binds the local endpoint, answers `status` once it is ready,
 * and on shutdown removes only what it published.
 *
 * Readiness is real. On Linux and macOS `status` can only be answered by a listener that has taken
 * the lifetime lock, passed the directory check, cleared the public path, bound a private name,
 * verified it is a 0600 socket owned by this uid, and published it with link(2), which yields
 * exactly one winner among concurrent starters. On Windows it is a pipe whose first instance was
 * created first-instance-only, so a name anything else already serves is refused. A peer whose
 * kernel-reported user differs is dropped before one byte of its input is decoded.
 *
 * A restarted daemon comes back by itself. The endpoint lock serializes Unix socket recovery
 * across daemon homes. A socket owned by this uid that no process listens on can be recovered;
 * the per-home lifetime record still identifies the daemon to clients.
 */
import { chmodSync, closeSync, linkSync, unlinkSync, lstatSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createServer, type Server, type Socket } from "node:net";
import { localPeerCredentials, listenPipe, windowsUserSid, type PipeListener, type PipePeer, type PipeRefused } from "@cotal-ai/seat";
import { DAEMON_PROTOCOL_VERSION, MAX_LINE_BYTES, EndpointRefusal, adoptPipe, assertSocketPathFits, assertSupportedPlatform, checkDir, checkSocket, defaultPeerUid, ensureDir, ensureStateDir, type DaemonPaths, type PeerUid } from "./endpoint.js";
import { generationOf, holdLifetime, holdSocketEndpoint, processBirth, reclaimSocket, type DaemonPeerLifetime, type HeldLifetime } from "./lifetime.js";
import { encode, parseRequest, type DaemonGenerationMeta, type DaemonResponse, type DaemonStatus, type ParsedDaemonRequest } from "./protocol.js";
import type { LoginCoordinator } from "./login.js";
import { createServiceConnections, type ServiceConnections } from "./service.js";
import { homeCotalDir, lookBeforeHardening } from "@cotal-ai/workspace";
import { idpTimeoutMs, withIdpSessionDir } from "@cotal-ai/auth";
import { createDiskFullState } from "./disk-state.js";
import type { ObserveWrite } from "./write-observation.js";
import { tryServiceAdmission } from "./agent-app-admission.js";
import { createAckLedger, type AckConnection } from "./ack-ledger.js";
import { createDaemonWorker, managerResultError } from "./worker.js";
import { createRetainStop, seconds, STOP_PROBE_BOUND_MS, TIMED_OUT, within } from "./retain-stop.js";
import { holdRetainStopDomains, retainedStopActivity } from "./retain-admission.js";
import { DAEMON_OWNER_PROTOCOLS } from "./worker-protocol.js";

/** Requests one connection may send. A sign-in needs two (start, cancel); status polling a few. */
const MAX_REQUESTS_PER_CONNECTION = 64;

/** Counters a test or `status` can read. Every security decision increments exactly one. */
export interface ServerCounters {
  accepted: number;
  peerRejected: number;
  framesDecoded: number;
  requestsRefused: number;
  statusAnswered: number;
  spacesAnswered: number;
  loginsStarted: number;
  loginsRefused: number;
  cancelsAnswered: number;
  connectChecksAnswered: number;
  registersAnswered: number;
  serviceAnswered: number;
  /** Dead sockets this start recovered on its selected endpoint: 0 or 1. */
  socketsRecovered: number;
  /** Service connections this start resumed from a recorded intent. */
  connectionsResumed: number;
}

export interface RunningDaemon {
  readonly paths: DaemonPaths;
  readonly counters: Readonly<ServerCounters>;
  /** Whether the socket directory was created by this start; `none` for a Windows pipe. */
  readonly dirOutcome: "created" | "existing" | "none";
  status(): DaemonStatus;
  readonly observeDiskFull: ObserveWrite;
  generationSeats(): Promise<{ space: string; seats: number }[]>;
  generationPending(installed: string | undefined, waiting?: string, meta?: DaemonGenerationMeta): void;
  prepareGenerationRestart(): Promise<void>;
  prepareHostedHandoff(): Promise<boolean>;
  abortHostedHandoff(): void;
  abortGenerationRestart(): Promise<void>;
  close(retainManagers?: boolean, requested?: boolean): Promise<void>;
  readonly stopped: Promise<void>;
  readonly workerReady?: Promise<void>;
}

export interface ServeOptions {
  readonly paths: DaemonPaths;
  readonly version: string;
  /** Test hook (Linux, macOS): read a peer's kernel uid. Defaults to the native reader. Windows
   *  reads the peer inside the native pipe accept and does not consult it. */
  readonly peerUid?: PeerUid;
  readonly uid?: number;
  readonly log?: (line: string) => void;
  /** Where the daemon keeps its sign-in session and its own per-space state. Defaults to the
   *  machine-home Cotal directory, where `cotal login` keeps the session. An explicit `--daemon-home`
   *  passes its directory here together with {@link DaemonPaths.lock}. */
  readonly sessionDir?: string;
  readonly updateCheck?: () => Promise<NonNullable<DaemonStatus["update"]>>;
  readonly updateStatus?: () => NonNullable<DaemonStatus["update"]>;
  /** Test hook: the stock sign-in to drive. */
  readonly login?: LoginCoordinator;
  /** Shipped serve entry's receipt-verified native launch provenance. Foreground servers refuse stop. */
  readonly stopAllowed?: (peer?: DaemonPeerLifetime) => Promise<boolean | { state: "owned" | "not-owned" | "unknown" }>;
  /** Native startup admission, checked under the lifetime lock before publishing an endpoint. */
  readonly admit?: () => void;
  readonly independentManagerUnits?: boolean;
  /** Test hook: the platform `daemon-retain-stop` answers for. Defaults to this process's. */
  readonly retainPlatform?: string;
  /** Test hook: how long the probe of `daemon-stop` may look. Defaults to STOP_PROBE_BOUND_MS. */
  readonly stopProbeMs?: number;
  readonly holdRetainStopUpdate?: () => () => void;
  readonly runtimeNotice?: string;
  readonly serviceNodeNotice?: () => string | undefined;
  readonly worker?: (opts: ServeOptions, home: string, services: ServiceConnections, notify: () => void) => Promise<DaemonRequestWorker>;
}

export type DaemonRequestWorker = Pick<Awaited<ReturnType<typeof createDaemonWorker>>,
  "status" | "snapshotStatus" | "handle" | "cancelLogin" | "holdServiceAdmission" |
  "generationSeats" | "prepareHostedHandoff" | "abortHostedHandoff" | "generationPending" |
  "prepareGenerationRestart" | "abortGenerationRestart" | "start" | "close" | "settled">
  & Partial<Pick<Awaited<ReturnType<typeof createDaemonWorker>>, "verifyHeldHandoff" | "holdHandoffSeats" | "releaseHandoffSeats" | "holdRetainStopChanges">>;

/** A published endpoint: closing it stops new connections and removes only what it published. */
interface Endpoint {
  close(): Promise<void>;
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => {
      server.off("listening", onListening);
      reject(e);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(path);
  });
}

export async function serveDaemon(opts: ServeOptions): Promise<RunningDaemon> {
  assertSupportedPlatform();
  lookBeforeHardening();
  // Refuse local IdP configuration before publishing readiness or resuming any connection.
  idpTimeoutMs();
  const uid = process.platform === "win32" ? undefined : (opts.uid ?? process.geteuid!());
  const { paths } = opts;
  // The home lock comes first. A second serve for the same home never reaches the endpoint.
  ensureStateDir(paths, uid);
  const lock = holdLifetime(paths.lock);
  let releaseSocket: (() => void) | undefined;
  try {
    opts.admit?.();
    let dirOutcome: RunningDaemon["dirOutcome"] = "none";
    if (paths.dir !== undefined) {
      if (paths.parent !== undefined) ensureDir(paths.parent, uid);
      dirOutcome = ensureDir(paths.dir, uid);
      // Worker setup can use a sibling socket. Exclude another home before initializing it.
      releaseSocket = holdSocketEndpoint(paths.dir, uid!);
    }
    const socketRecovered = paths.dir === undefined ? 0 : await prepareSocket(paths, uid!, lock, opts.log);
    return await serveLocked(opts, uid, lock, dirOutcome, socketRecovered, releaseSocket);
  } catch (e) {
    // A failed start keeps any predecessor socket evidence it has not consumed or rejected.
    // A started daemon releases the lock only in close(), clearing its own record.
    try { lock.release({ preservePrevious: true }); }
    finally { releaseSocket?.(); }
    throw e;
  }
}

/** The live hold: who placed it, on which connection, for what, and the token only that connection was given. */
interface LiveHold {
  readonly sock: Socket;
  readonly owner: string;
  readonly kind: "service" | "handoff";
  readonly token: string;
  readonly peer: string | number | undefined;
}

/** Answer an ack or the handoff request here, before any worker, and say whether it was answered. An accepted ack
 *  gets no reply, since an answer to it would need its own acknowledgement. Any other request that asked for an
 *  acknowledgement is recorded on its connection by workerWrite before it is handed on. */
function answerAckOrHandoff(req: ParsedDaemonRequest, connection: AckConnection, counters: ServerCounters, reply: (frame: DaemonResponse) => void): req is Extract<ParsedDaemonRequest, { op: "ack" | "daemon-handoff" }> {
  if (req.op === "ack") {
    const refusal = connection.ack(req.of);
    if (refusal !== undefined) {
      counters.requestsRefused++;
      reply({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "BAD_FIELD", message: refusal } });
    }
    return true;
  }
  if (req.op === "daemon-handoff") {
    counters.requestsRefused++;
    reply({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "UNKNOWN_OP", message: "daemon-handoff is not served by this daemon" } });
    return true;
  }
  return false;
}

/** The write the worker gets for one request. A request that asked for an acknowledgement is recorded on its
 *  connection and gets a write bound to that record, so only its own final frame opens its window; every other
 *  request gets the plain write. Undefined when the request is refused, before any worker call, because its id is
 *  already awaiting an acknowledgement on this connection. */
function workerWrite(req: ParsedDaemonRequest, connection: AckConnection, counters: ServerCounters, write: (frame: DaemonResponse) => Promise<void>, reply: (frame: DaemonResponse) => void): ((frame: DaemonResponse) => Promise<void>) | undefined {
  if (!req.ack) return write;
  const accepted = connection.accepted(req.id, write);
  if ("write" in accepted) return accepted.write;
  counters.requestsRefused++;
  reply({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "BAD_FIELD", message: accepted.refusal } });
  return undefined;
}

async function serveLocked(opts: ServeOptions, uid: number | undefined, lock: HeldLifetime, dirOutcome: RunningDaemon["dirOutcome"], socketRecovered: number, releaseSocket?: () => void): Promise<RunningDaemon> {
  let resolveStopped!: () => void;
  const stopped = new Promise<void>(resolve => { resolveStopped = resolve; });
  const log = opts.log ?? (() => {});
  const { paths } = opts;

  const counters: ServerCounters = { accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0, loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0, serviceAnswered: 0, socketsRecovered: socketRecovered, connectionsResumed: 0 };
  const machineHome = opts.sessionDir ?? homeCotalDir();
  const diskFull = createDiskFullState(() => notifyStatusWatchers());
  const observeDiskFull = diskFull.observe;
  interface StatusWatcher {
    id: string;
    sock: Socket;
    write: (r: DaemonResponse) => Promise<void>;
    lastKey: string;
  }
  const watchers = new Set<StatusWatcher>();
  let watchNotifying = false;
  let watchNotifyQueued = false;
  let notifyStatusWatchers = (): void => {};
  let restoreLifetime: (() => boolean) | undefined;
  const services = createServiceConnections(machineHome, observeDiskFull);
  const notify = () => notifyStatusWatchers();
  const worker = opts.worker ? await opts.worker(opts, machineHome, services, notify)
    : await createDaemonWorker(DAEMON_OWNER_PROTOCOLS, { opts, machineHome, services, diskFull, counters, notifyStatusWatchers: notify });
  const acks = createAckLedger();
  // What this process adds for itself. The worker can be of a newer version and doesn't speak for it.
  const own = (from: DaemonStatus): DaemonStatus => ({ ...acks.status(from), anyServiceNode: 1 });
  const status = () => own(worker.status()), snapshotStatus = async (cached: boolean) => own(await worker.snapshotStatus(cached));
  const statusWatchKey = (s: DaemonStatus): string => {
    const normAccount = (a: DaemonStatus["account"]) => a ? {
      ...a,
      lastRegistration: Boolean(a.lastRegistration),
      accounts: a.accounts?.map(item => ({ ...item, lastRegistration: Boolean(item.lastRegistration) })),
    } : undefined;
    return JSON.stringify({
      computer: s.computer,
      computerNameWarning: s.computerNameWarning,
      diskFull: s.diskFull,
      state: s.state,
      protocol: s.protocol,
      version: s.version,
      pid: s.pid,
      startedAt: s.startedAt,
      managers: s.managers?.map(({ observedAt: _o, startup, ...m }) => ({ ...m, startup: startup && { progress: startup.progress, lastLine: startup.lastLine } })),
      account: normAccount(s.account),
      reconnectNotSaved: s.reconnectNotSaved,
      agents: s.agents?.map(({ observedAt: _o, ...a }) => a),
      update: s.update,
      generation: s.generation,
    });
  };
  notifyStatusWatchers = (): void => {
    if (watchers.size === 0) return;
    if (watchNotifying) { watchNotifyQueued = true; return; }
    watchNotifying = true;
    void (async () => {
      try {
        do {
          watchNotifyQueued = false;
          if (watchers.size === 0) break;
          const snap = await snapshotStatus(true);
          const key = statusWatchKey(snap);
          await Promise.all([...watchers].map(async (w) => {
            if (w.sock.destroyed || !w.sock.writable) { watchers.delete(w); return; }
            if (w.lastKey === key) return;
            w.lastKey = key;
            await w.write({ v: DAEMON_PROTOCOL_VERSION, id: w.id, ok: true, event: "status", result: snap });
          }));
        } while (watchNotifyQueued && watchers.size > 0);
      } catch {
      } finally {
        watchNotifying = false;
      }
    })();
  };

  const sockets = new Set<Socket>();
  const track = (sock: Socket): void => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    sock.on("error", () => {});
  };
  // One connection whose peer the kernel already reported as this user: decode its requests.
  const daemonRestartOwner = `daemon:${process.pid}:${processBirth(process.pid)}`;
  // The one live hold. Its token reaches only the connection that placed it and ends with that connection.
  let liveHold: LiveHold | undefined;
  const { verifyHeldHandoff: verifyHeld, holdHandoffSeats: holdSeats, releaseHandoffSeats: releaseSeats } = worker;
  let retainedClose = false;
  let retainedStopCommitted = false;
  let retainGate = false;
  const holdRetainStopChanges = () => holdRetainStopDomains({
    busy: () => !!(liveHold || closed || explicitShutdown),
    holdService: services.holdRetainStop!, holdUpdate: opts.holdRetainStopUpdate, holdWorker: worker.holdRetainStopChanges!,
    gate: held => { retainGate = held; },
  });
  const retainStop = createRetainStop({ prepare: () => worker.prepareHostedHandoff(), verify: verifyHeld && (() => verifyHeld()),
    holdSeats: holdSeats && (() => holdSeats()), releaseSeats: releaseSeats && (() => releaseSeats()), platform: opts.retainPlatform ?? process.platform,
    holdChanges: services.holdRetainStop && worker.holdRetainStopChanges ? holdRetainStopChanges : undefined,
    abort: () => worker.abortHostedHandoff(), committing: () => { retainedStopCommitted = true; },
    close: () => { retainedClose = true; return close(true); }, status, refused: () => { counters.requestsRefused++; }, log });
  const serveConnection = (sock: Socket, restartOwner: (connection?: string) => string, peerLifetime?: DaemonPeerLifetime, peer?: string | number): void => {
    counters.accepted++;
    let buf = "";
    let bufBytes = 0;
    let requests = 0;
    // Sign-in attempts this connection started that have not settled. Closing the connection
    // before the result cancels them through the stock fence, so nothing is persisted for a
    // requester that went away. Once the result is delivered the attempt is no longer here, so a
    // close after it changes nothing.
    const owned = new Set<string>();
    const disconnectObservers = new Set<() => void>();
    const disconnect = {
      closed: () => sock.destroyed || sock.readableEnded,
      watch(callback: () => void) {
        disconnectObservers.add(callback);
        return () => { disconnectObservers.delete(callback); };
      },
    };
    const ackConnection = acks.connection();
    const write = (r: DaemonResponse): Promise<void> => new Promise((resolve) => {
      if (sock.destroyed || !sock.writable) return resolve();
      sock.write(encode(r), () => resolve());
    });
    const pendingReplies = new Set<Promise<unknown>>();
    const replyTask = (task: Promise<unknown>): void => {
      pendingReplies.add(task);
      void task.finally(() => pendingReplies.delete(task)).catch(() => {});
    };
    const closeAfterReplies = async (): Promise<void> => {
      // Stop parsing immediately, but let already accepted finite operations flush their answers.
      // Device sign-in streams are not finite replies and are cancelled when this socket closes.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...pendingReplies]),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      sock.end();
      sock.destroySoon();
    };
    const refuse = (id: string | null, code: "TOO_MANY_REQUESTS", message: string) => {
      counters.requestsRefused++;
      return write({ v: DAEMON_PROTOCOL_VERSION, id, ok: false, error: { code, message } });
    };
    sock.once("close", () => {
      ackConnection.closed();
      for (const observe of disconnectObservers) observe();
      disconnectObservers.clear();
      for (const attempt of owned) void worker.cancelLogin(attempt);
      owned.clear();
    });
    let stopPrepared = false;
    const retaining = retainStop.connection(sock, async () => await opts.stopAllowed?.(peerLifetime), () => sock.destroyed, write);
    sock.once("close", () => retaining.closed());
    let serviceAdmission: Promise<void> | undefined;
    let admissionOwner: string | undefined;
    sock.once("close", () => {
      const owner = admissionOwner;
      if (liveHold?.sock === sock) liveHold = undefined;
      if (owner && serviceAdmission) void serviceAdmission.catch(() => {}).then(async () => {
        while (!closed) {
          const release = tryServiceAdmission(paths);
          if (release) { release(); await worker.abortGenerationRestart(owner); return; }
          await new Promise<void>(resolve => setTimeout(resolve, 250).unref());
        }
      }).catch(() => {});
    });
    const handle = (line: string): void => {
      counters.framesDecoded++;
      const parsed = parseRequest(line);
      if (!parsed.ok) {
        counters.requestsRefused++;
        void write({ v: DAEMON_PROTOCOL_VERSION, id: parsed.id, ok: false, error: { code: parsed.code, message: parsed.message } });
        return;
      }
      const req = parsed.request;
      if (retainGate && retainedStopActivity(req)) {
        counters.requestsRefused++;
        void write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "HANDOFF_BUSY", message: "The background service is preparing a handover. Try again when it finishes." } });
        return;
      }
      if (req.op === "restore-lifetime") {
        replyTask(Promise.resolve().then(() => !closed && restoreLifetime?.() === true).catch(() => false).then(restored => write(restored
          ? { v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result: status() }
          : { v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "CONFLICT", message: "The running background service could not restore its lifetime lock." } })));
        return;
      }
      if (req.op === "daemon-stop") {
        // The reply acknowledges the request, not completed shutdown. The uninstaller
        // independently waits for this process and endpoint to disappear.
        void (async () => {
          const probeMs = opts.stopProbeMs ?? STOP_PROBE_BOUND_MS;
          // A look that ends after its requester was refused prepares nothing.
          const observation = req.commit ? stopPrepared : await within(Promise.resolve(opts.stopAllowed?.(peerLifetime)), probeMs);
          const allowed = typeof observation === "object" ? observation.state === "owned" : observation === true;
          if (!allowed) {
            const unknown = typeof observation === "object" && observation.state === "unknown";
            await write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: observation === TIMED_OUT
              ? `the check of the daemon's native launch provenance did not finish in ${seconds(probeMs)}; it was not stopped`
              : unknown ? "the daemon native launch provenance is still unknown; it was not stopped"
              : "the daemon has no verified native launch provenance; it was not stopped" } });
            return;
          }
          // Only an explicit commit on this prepared connection follows native removal.
          // A dropped connection or failed native step must leave the daemon running.
          stopPrepared = true;
          if (req.commit) explicitShutdown = true;
          await write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result: status() });
          if (req.commit) await close();
        })().catch(error => log(`daemon: shutdown failed: ${String(error)}`));
        return;
      }
      if (req.op === "daemon-retain-stop") { retaining.handle(req); return; }
      if (req.op === "service-hold-admission") {
        replyTask(Promise.resolve().then(async () => {
          if (sock.destroyed) throw new Error("the service request connection closed");
          const owner = admissionOwner ??= restartOwner(randomUUID());
          serviceAdmission ??= worker.holdServiceAdmission(owner, () => sock.destroyed);
          await serviceAdmission;
          if (sock.destroyed) throw new Error("the service request connection closed");
          const hold: LiveHold = liveHold?.sock === sock ? liveHold : { sock, owner, kind: "service", token: randomBytes(16).toString("hex"), peer };
          liveHold = hold;
          return { ...(await snapshotStatus(false)), holdToken: hold.token };
        }).then(result => {
          notifyStatusWatchers();
          return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result });
        }, (error: unknown) => {
          counters.requestsRefused++;
          return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: managerResultError(req.op, error, log) });
        }));
        return;
      }
      if (req.op === "status-watch") {
        counters.statusAnswered++;
        diskFull.recheck();
        const watcher: StatusWatcher = { id: req.id, sock, write, lastKey: "" };
        watchers.add(watcher);
        sock.once("close", () => watchers.delete(watcher));
        replyTask(snapshotStatus(true).then((initial) => {
          if (!watchers.has(watcher)) return;
          watcher.lastKey = statusWatchKey(initial);
          return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, event: "status", result: initial });
        }).catch(() => { watchers.delete(watcher); }));
        return;
      }
      if (answerAckOrHandoff(req, ackConnection, counters, frame => replyTask(write(frame)))) return;
      const handed = workerWrite(req, ackConnection, counters, write, frame => replyTask(write(frame)));
      if (!handed) return;
      // The worker answers `status` from its own snapshot; what this process says of itself is the server's to add.
      const reply = req.op === "status" ? (frame: DaemonResponse) => handed(frame.ok && "result" in frame ? { ...frame, result: own(frame.result as DaemonStatus) } : frame) : handed;
      worker.handle(req, { write: reply, replyTask, restartOwner, disconnect, peerLifetime,
        loginStarted: attempt => {
          if (sock.destroyed) void worker.cancelLogin(attempt).catch(() => {});
          else owned.add(attempt);
        },
        loginFinished: attempt => { owned.delete(attempt); },
      });
    };
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      let offset = 0;
      while (offset < chunk.length) {
        const nl = chunk.indexOf("\n", offset);
        const part = chunk.slice(offset, nl === -1 ? chunk.length : nl);
        const bytes = Buffer.byteLength(part, "utf8");
        // Check this line before appending, reserving its newline even while it is incomplete.
        if (bufBytes + bytes + 1 > MAX_LINE_BYTES) {
          counters.requestsRefused++;
          const r: DaemonResponse = { v: DAEMON_PROTOCOL_VERSION, id: null, ok: false, error: { code: "LINE_TOO_LONG", message: `request exceeds ${MAX_LINE_BYTES} bytes` } };
          sock.removeAllListeners("data");
          replyTask(write(r));
          void closeAfterReplies();
          buf = "";
          bufBytes = 0;
          return;
        }
        buf += part;
        bufBytes += bytes;
        if (nl === -1) return;
        const line = buf;
        buf = "";
        bufBytes = 0;
        offset = nl + 1;
        if (++requests > MAX_REQUESTS_PER_CONNECTION) {
          // Bounded per connection: one refusal, then the connection closes and its unread input is dropped.
          sock.removeAllListeners("data");
          buf = "";
          bufBytes = 0;
          replyTask(refuse(null, "TOO_MANY_REQUESTS", `a connection may send at most ${MAX_REQUESTS_PER_CONNECTION} requests`));
          void closeAfterReplies();
          return;
        }
        handle(line);
      }
    });
    sock.resume();
  };

  let endpoint: Endpoint;
  if (paths.dir === undefined) {
    endpoint = publishPipe(paths, counters, log, (sock, peer) => {
      track(sock);
      serveConnection(sock, (connection) => {
        if (!Number.isSafeInteger(peer.pid) || peer.pid <= 0 || !peer.birth) throw new Error("restart owner process identity is unavailable");
        return JSON.stringify(["peer", peer.user, peer.pid, peer.birth, ...(connection ? [connection] : [])]);
      }, peer.birth && Number.isSafeInteger(peer.pid) && peer.pid > 0 ? { pid: peer.pid, birth: peer.birth } : undefined, peer.user);
    });
  } else {
    const peerUid = opts.peerUid ?? defaultPeerUid;
    endpoint = await bindSocket(paths, uid!, lock, (sock) => {
      track(sock);
      let peer: number;
      try {
        peer = peerUid(sock);
      } catch (e) {
        counters.peerRejected++;
        log(`daemon: peer credentials unreadable (${(e as Error).message}); dropped`);
        sock.destroy();
        return;
      }
      if (peer !== uid) {
        counters.peerRejected++;
        log(`daemon: peer uid ${peer} is not ${uid}; dropped before any frame was read`);
        sock.destroy();
        return;
      }
      let lifetime: DaemonPeerLifetime | undefined;
      try {
        const identity = localPeerCredentials(sock);
        const birth = processBirth(identity.pid);
        if (identity.uid === uid && Number.isSafeInteger(identity.pid) && identity.pid > 0 && birth) {
          lifetime = { pid: identity.pid, birth };
        }
      } catch { /* Ordinary requests do not require restart ownership. */ }
      serveConnection(sock, (connection) => {
        if (!lifetime) throw new Error("restart owner process identity is unavailable");
        return JSON.stringify(["peer", uid, lifetime.pid, lifetime.birth, ...(connection ? [connection] : [])]);
      }, lifetime, peer);
    });
    if (process.platform === "linux") {
      const published = generationOf(paths.socket);
      restoreLifetime = () => {
        checkDir(paths.state, uid);
        checkSocket(paths.socket, uid);
        const current = generationOf(paths.socket);
        return current.dev === published.dev && current.ino === published.ino && lock.restoreUnlinked(published);
      };
    }
  }

  let closed: Promise<void> | undefined;
  let explicitShutdown = false;
  // Read current account intent before resuming saved hosting. A successful reconciliation
  // removes withdrawn intents; an unavailable account leaves them intact for offline recovery.
  // The endpoint is already published, so account or space latency never delays local readiness.
  worker.start(() => closed !== undefined, progress => withIdpSessionDir(machineHome, () => services.resume(progress)).then((spaces) => {
    counters.connectionsResumed = spaces.length;
    if (spaces.length) log(`daemon: resumed ${spaces.length} recorded service connection(s)`);
  }, () => {}));
  const stopDiskFullRecheck = diskFull.startRecheck();

  const close = (retainManagers = false, requested?: boolean): Promise<void> => {
    if (retainManagers) retainStop.closing();
    if (!retainManagers && !retainedClose && !retainedStopCommitted) explicitShutdown = true;
    closed ??= (async () => {
      stopDiskFullRecheck();
      acks.close();
      const servicesClosed = services.close();
      await worker.close(() => !explicitShutdown, retainedStopCommitted, requested ?? explicitShutdown);
      // Every service connection, its endpoint and its renewal source close before the socket does.
      await servicesClosed;
      await worker.settled().catch(error => { if (!opts.worker) throw error; });
      if (opts.independentManagerUnits && explicitShutdown) await (await import("./manager-unit-offline.js")).stopIndependentManagers(paths, opts.sessionDir, requested ?? true);
      for (const s of sockets) s.destroy();
      await endpoint.close();
      // The lock is released only once this daemon's own endpoint is gone. If its socket is still
      // published (its removal threw), the lock stays held until this process exits, so no other
      // serve can start beside a live endpoint.
      try { lock.release(); }
      finally { releaseSocket?.(); }
      resolveStopped();
    })();
    return closed;
  };

  return { paths, counters, dirOutcome, status, close, stopped, observeDiskFull,
    ...(opts.worker ? { workerReady: worker.settled() } : {}),
    generationSeats: worker.generationSeats,
    prepareHostedHandoff: worker.prepareHostedHandoff,
    abortHostedHandoff: worker.abortHostedHandoff,
    generationPending: worker.generationPending,
    prepareGenerationRestart: () => worker.prepareGenerationRestart(daemonRestartOwner),
    abortGenerationRestart: () => worker.abortGenerationRestart(daemonRestartOwner).finally(notifyStatusWatchers),
  };
}

/** Recover a predecessor's socket before a different Linux runtime replaces its record. */
async function recoverPreviousRuntime(paths: DaemonPaths, uid: number, previous: HeldLifetime["previous"]): Promise<void> {
  const socket = previous?.socket;
  if (process.platform !== "linux" || !socket || socket.path === paths.socket || !isAbsolute(socket.path)) return;
  const dir = dirname(socket.path);
  const parent = dirname(dir);
  if (basename(socket.path) !== basename(paths.socket) || basename(dir) !== basename(paths.dir!)
    || (paths.parent !== undefined && basename(parent) !== basename(paths.parent))) return;
  try {
    const runtime = lstatSync(paths.parent === undefined ? parent : dirname(parent));
    if (!runtime.isDirectory() || runtime.uid !== uid || (runtime.mode & 0o022) !== 0) return;
    if (paths.parent !== undefined) checkDir(parent, uid);
    checkDir(dir, uid);
    checkSocket(socket.path, uid);
    const release = holdSocketEndpoint(dir, uid);
    try { await reclaimSocket(socket.path, uid, socket); }
    finally { release(); }
  } catch {
    // The old runtime may be gone or inaccessible. It cannot block serving in the selected runtime.
  }
}

async function prepareSocket(paths: DaemonPaths, uid: number, lock: HeldLifetime, log?: (line: string) => void): Promise<number> {
  const recovered = await reclaimSocket(paths.socket, uid);
  if (recovered) {
    lock.discardPrevious();
    log?.(`daemon: recovered the stale socket at ${paths.socket} (${recovered.ageSeconds}s old): it belonged to this user and no process was listening`);
  }
  await recoverPreviousRuntime(paths, uid, lock.previous);
  lock.discardPrevious();
  return recovered ? 1 : 0;
}

/** Publish the Unix socket without replacing another name, and only remove our inode on close. */
async function bindSocket(paths: DaemonPaths, uid: number, lock: HeldLifetime, accept: (sock: Socket) => void): Promise<Endpoint> {
  const server = createServer({ allowHalfOpen: false, pauseOnConnect: true }, accept);
  // Bind on a private name inside the verified 0700 directory, then publish it at the fixed path
  // with link(2), which refuses to replace anything already there. Node's server.close() unlinks
  // whatever sits at the path it bound (measured on Node 24), so binding the private name means
  // close() can only ever remove that name, never a socket another process later put at the
  // public path. The private name is removed as soon as the link exists.
  // The temporary basename is 11 ASCII bytes, the same length as daemon.sock.
  const bindPath = join(paths.dir!, `.${randomBytes(7).toString("base64url")}`);
  assertSocketPathFits(bindPath);
  // umask is process-wide; it is narrowed only around listen() and restored in `finally`. The
  // directory is already verified 0700 and the bound socket is chmod-ed and re-checked below, so
  // the umask is defense in depth, not the guarantee.
  const previous = process.umask(0o177);
  try {
    await listen(server, bindPath);
  } finally {
    process.umask(previous);
  }
  const abort = async (e: unknown): Promise<never> => {
    await new Promise<void>((r) => server.close(() => r()));
    throw e;
  };
  try {
    chmodSync(bindPath, 0o600);
    checkSocket(bindPath, uid);
    // link(2) keeps the inode, so the bound name's (dev, ino) is the published socket's. Recording
    // it before the link means a crash anywhere after this point leaves a record that names the
    // socket actually at the path, which is what the next start correlates against.
    const bound = lstatSync(bindPath);
    lock.publishing({ path: paths.socket, dev: bound.dev, ino: bound.ino });
    linkSync(bindPath, paths.socket);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return abort(new EndpointRefusal("ALREADY_RUNNING", `another process published ${paths.socket} first; nothing was replaced`));
    return abort(e);
  }
  unlinkSync(bindPath);
  try {
    checkSocket(paths.socket, uid);
  } catch (e) {
    return abort(e);
  }
  const { dev: boundDev, ino: boundIno } = generationOf(paths.socket);

  // Resume what this daemon home was connected to before it stopped. This runs after the endpoint
  // is published, so a space that is slow or unreachable never delays readiness; `service-status`

  return {
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      // Remove the public socket only if it is still the exact file (dev + ino) this process
      // created; a replacement of any kind is left in place.
      try {
        const st = lstatSync(paths.socket);
        if (st.isSocket() && st.uid === uid && st.dev === boundDev && st.ino === boundIno) unlinkSync(paths.socket);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    },
  };
}

/**
 * Windows: serve the pipe through the native listener, which hands over only connections whose
 * client process token it read; this keeps those whose user is this one. The name needs no cleanup:
 * it ends when the last instance closes.
 */
function publishPipe(paths: DaemonPaths, counters: ServerCounters, log: (line: string) => void, accept: (sock: Socket, peer: PipePeer) => void): Endpoint {
  let listener: PipeListener;
  try {
    listener = listenPipe(paths.socket);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new EndpointRefusal("ALREADY_RUNNING", `${paths.socket} is already served by another process; nothing was replaced`,
        "find the process holding that pipe (Sysinternals `handle -a cotal-daemon` names it) and stop it, then run `cotal daemon serve` again");
    }
    throw e;
  }
  const own = windowsUserSid();
  let closing = false;
  const accepting = (async () => {
    for (;;) {
      let peer: PipePeer | PipeRefused;
      try {
        peer = await listener.accept();
      } catch (e) {
        if (!closing) log(`daemon: the pipe listener stopped (${(e as Error).message}); it accepts no more connections`);
        listener.close();
        return;
      }
      if ("refused" in peer) {
        counters.peerRejected++;
        log(`daemon: pipe peer identity unreadable (${peer.refused}); dropped before any frame was read`);
        continue;
      }
      if (peer.user !== own) {
        counters.peerRejected++;
        log(`daemon: pipe peer user ${peer.user} is not ${own}; dropped before any frame was read`);
        closeSync(peer.fd);
        continue;
      }
      let sock: Socket;
      try {
        sock = adoptPipe(peer.fd);
      } catch (e) {
        log(`daemon: could not adopt an authenticated pipe connection (${(e as Error).message}); dropped`);
        continue;
      }
      accept(sock, peer);
    }
  })();
  return {
    async close() {
      closing = true;
      listener.close();
      await accepting;
    },
  };
}

export { EndpointRefusal };
