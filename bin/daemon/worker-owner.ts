import { randomBytes, createHash } from "node:crypto";
import { RetainStopBusy } from "./retain-admission.js";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { execCurrentProcess } from "@cotal-ai/seat";
import { withIdpSessionDir } from "@cotal-ai/auth";
import { assertSocketPathFits, DAEMON_PROTOCOL_VERSION, ensureStateDir, type DaemonPaths } from "./endpoint.js";
import { listenUnixManager, reapUnixManagerSocket } from "./manager-host-unix.js";
import { processBirth } from "./lifetime.js";
import { executionIdentity } from "@cotal-ai/workspace";
import { selectExecutionProgram } from "../cotal.js";
import { linuxDaemonWorkerHost } from "./manager-host-linux.js";
import { relayManagerControl } from "./manager-unit.js";
import { workerChannel, workerCalls } from "./worker-channel.js";
import { controls, recover, type Recovery, type RecoveryHost } from "./worker-recovery.js";
import { AGENT_APP_SIGN_IN_TIMEOUT_MS, DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS, DAEMON_OWNER_PROTOCOLS, DAEMON_WORKER_CALL_TIMEOUT_MS, LOGOUT_REVIEW_PROTOCOL, MANAGER_START_ADMISSION_PROTOCOL, negotiateDaemonWorkerProtocol, workerProtocolVersions, workerRequestMutates, workerSocketPath, type OwnerToWorker, type WorkerLaunchTicket, type WorkerToOwner } from "./worker-protocol.js";
import { DISCONNECT_REVIEW_OLD_SERVICE, type CancelResult, type DaemonGenerationMeta, type DaemonGenerationState, type DaemonStatus } from "./protocol.js";
import { ACCOUNT_DISCONNECT_PROTOCOL, DAMAGED_SIGN_IN_PROTOCOL, REQUEST_DISCONNECT_PROTOCOL, SERVICE_DISCONNECT_REVIEW_PROTOCOL, TAKE_BACK_PROTOCOL, endsWithItsRequest, remoteAppProtocol } from "./worker-protocol.js";
import type { DaemonRequestWorker, ServeOptions } from "./server.js";
import { serviceReconnectStatus, type ServiceConnections } from "./service.js";
import { notifySystemd, notifySystemdStartup, workerStartupSilenceMs } from "./systemd-notify.js";

type Pending = {
  requestId: string;
  connection: Parameters<DaemonRequestWorker["handle"]>[1];
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
  statusOnDisconnect?: () => DaemonStatus;
  login?: string;
  /** The attempt a service agent-app sign-in named on its first progress frame. */
  signIn?: string;
  stopWatchingDisconnect?: () => void;
  replied?: boolean;
  managerStart?: { state: "queued"; deadlinePassed: () => boolean; stopWatchingDisconnect?: () => void } | { state: "admitted" | "expired" | "withdrawn" };
};

const WORKER_DEADLINE = "the background service didn't confirm this in time";
const MANAGER_START_QUEUE_EXPIRED = "Cotal was still starting up, so the Manager was not started. Try again once Cotal has finished starting.";

type Generation = {
  ticket: WorkerLaunchTicket;
  token: string;
  current?: Peer;
  ready?: (peer: Peer) => void;
  failed?: (error: Error) => void;
  authenticated?: () => void;
};

type Peer = {
  version: number;
  generation: Generation;
  channel: ReturnType<typeof workerChannel>;
  calls: ReturnType<typeof workerCalls>;
  pending: Map<number, Pending>;
  drained?: () => void;
  snapshot?: DaemonStatus;
};

type Options = {
  opts: ServeOptions;
  machineHome: string;
  ownerUnit: string;
  logicalEntry: string;
  services: ServiceConnections;
  notify: () => void;
};

function finish(peer: Peer, id: number, error?: string): void {
  const pending = peer.pending.get(id);
  if (!pending) return;
  peer.pending.delete(id);
  clearTimeout(pending.timer);
  pending.stopWatchingDisconnect?.();
  if (pending.managerStart?.state === "queued") pending.managerStart.stopWatchingDisconnect?.();
  if (pending.login) pending.connection.loginFinished(pending.login);
  if (error && !pending.replied) {
    const base = { v: DAEMON_PROTOCOL_VERSION, id: pending.requestId } as const;
    void pending.connection.write(pending.statusOnDisconnect
      ? { ...base, ok: true, result: pending.statusOnDisconnect() }
      : { ...base, ok: false, error: { code: "OPERATION_UNKNOWN", outcome: "unknown", message: error } });
  }
  pending.resolve();
  if (!peer.pending.size) peer.drained?.();
}

function admitManagerStart(peer: Peer, id: number): void {
  if (peer.version < MANAGER_START_ADMISSION_PROTOCOL) throw new Error("Unexpected Manager start admission request");
  const pending = peer.pending.get(id);
  let granted = false;
  if (pending?.managerStart?.state === "queued") {
    // Admission may be dispatched before a due timer or the socket's close listener.
    if (pending.connection.disconnect?.closed()) withdrawManagerStart(peer, id);
    else if (pending.managerStart.deadlinePassed()) expireManagerStart(peer, id);
    else {
      clearTimeout(pending.timer);
      pending.managerStart.stopWatchingDisconnect?.();
      // The prior start may still be marked admitted until its settlement frame is received.
      // The worker's reconciler still serializes the start callbacks.
      pending.managerStart = { state: "admitted" };
      pending.timer = setTimeout(() => finish(peer, id, WORKER_DEADLINE), DAEMON_WORKER_CALL_TIMEOUT_MS);
      granted = true;
    }
  }
  if (!peer.channel.send({ kind: "manager-start-admission", version: peer.version, id, granted })) peer.channel.close();
}

function watchRequestDisconnect(peer: Peer, id: number): void {
  const pending = peer.pending.get(id);
  const disconnect = pending?.connection.disconnect;
  if (!pending || !disconnect || peer.version < REQUEST_DISCONNECT_PROTOCOL) return;
  const disconnected = () => {
    if (!pending.replied) peer.channel.send({ kind: "request-disconnected", version: peer.version, id });
  };
  if (disconnect.closed()) disconnected();
  else pending.stopWatchingDisconnect = disconnect.watch(disconnected);
}

export function receiveRequestFrame(peer: Peer, message: Extract<WorkerToOwner, { id: number }>, projectStatus: (status: DaemonStatus) => DaemonStatus): void {
  if (message.kind === "manager-start-at-head") { admitManagerStart(peer, message.id); return; }
  const pending = peer.pending.get(message.id);
  if (!pending) return;
  if ((pending.managerStart?.state === "expired" || pending.managerStart?.state === "withdrawn") && message.kind !== "request-settled") return;
  if (message.kind === "reply") {
    pending.replied ||= !("event" in message.frame) || message.frame.event === "login-result";
    const frame = message.frame;
    if (frame.ok && "event" in frame && frame.event === "agent-app-progress" && frame.attempt !== undefined) pending.signIn ??= frame.attempt;
    if (frame.ok && "result" in frame && "state" in frame.result && frame.result.state === "ready" && "protocol" in frame.result) {
      void pending.connection.write({ ...frame, result: projectStatus(frame.result as DaemonStatus) });
    } else void pending.connection.write(frame);
    if (pending.login && "event" in message.frame && message.frame.event === "login-result") finish(peer, message.id);
  } else if (message.kind === "login-started") {
    pending.login = message.attempt;
    pending.connection.loginStarted(message.attempt);
  } else if (message.kind === "login-finished") pending.connection.loginFinished(message.attempt);
  else if (!pending.login) finish(peer, message.id);
}

function expireManagerStart(peer: Peer, id: number): void {
  const pending = peer.pending.get(id);
  if (pending?.managerStart?.state !== "queued") return;
  if (pending.connection.disconnect?.closed()) { withdrawManagerStart(peer, id); return; }
  // Keep the entry until the worker drops it so the in-flight limit still counts it.
  clearTimeout(pending.timer);
  pending.managerStart.stopWatchingDisconnect?.();
  pending.managerStart = { state: "expired" };
  pending.replied = true;
  void pending.connection.write({ v: DAEMON_PROTOCOL_VERSION, id: pending.requestId, ok: false,
    error: { code: "MANAGER_START_NOT_ADMITTED", outcome: "refused", message: MANAGER_START_QUEUE_EXPIRED } });
  pending.resolve();
}

function withdrawManagerStart(peer: Peer, id: number): void {
  const pending = peer.pending.get(id);
  if (pending?.managerStart?.state !== "queued") return;
  clearTimeout(pending.timer);
  pending.managerStart.stopWatchingDisconnect?.();
  // Keep the request counted until the worker reaches the head and settles after denial.
  pending.managerStart = { state: "withdrawn" };
  pending.replied = true;
  pending.resolve();
}

function ownerStatus(snapshot: DaemonStatus, startedAt: string, generation?: DaemonStatus["generation"], allowRetry = true): DaemonStatus {
  const raw = generation ?? snapshot.generation;
  const resolved = raw && !allowRetry && raw.state === "retry-pending" ? { ...raw, state: "attempt-failed" as const } : raw;
  return { ...snapshot, pid: process.pid, startedAt, uptimeMs: Date.now() - Date.parse(startedAt), generation: resolved };
}

function buildOwnerWaiting(
  installed: string,
  running: string,
  reason: string,
  state?: DaemonGenerationState,
  agentsWaiting?: true,
): NonNullable<DaemonStatus["generation"]> {
  return {
    installed,
    running,
    waiting: reason,
    ...(state ? { state } : {}),
    ...(agentsWaiting ? { agentsWaiting: true } : {}),
  };
}

function resolveWaitingOnPublish(
  current: DaemonStatus["generation"],
  snapshot: DaemonStatus,
  busy: boolean,
  failedClosed: boolean,
): DaemonStatus["generation"] {
  if (failedClosed || busy || !current) return current;
  if (snapshot.generation === undefined) return undefined;
  if (current.state === "attempt-failed" && snapshot.generation.installed === current.installed && snapshot.generation.state === "retry-pending") return undefined;
  return current;
}

async function retainDaemonRuntime(home: string, logicalEntry: string, sourceEntry = logicalEntry, appVersion?: string): Promise<string> {
  const source = dirname(dirname(sourceEntry));
  const identity = executionIdentity();
  const retainedPnpmRoot = identity?.loadedEntry === sourceEntry ? identity.retainedPnpmRoot : undefined;
  const worker = new Worker(new URL("./manager-runtime-worker.js", import.meta.url), { workerData: { home, source, logicalEntry, retainedPnpmRoot, daemonRuntimeNode: identity?.daemonRuntimeNode ?? process.execPath, appVersion }, execArgv: [] });
  return new Promise<string>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`daemon runtime worker exited without reporting a copy (${code})`)));
  });
}

export async function pinDaemonOwner(paths: DaemonPaths, home: string, args: string[], linked = false): Promise<Error | undefined> {
  const identity = executionIdentity();
  if (!identity || identity.daemonRuntimeHome) return;
  ensureStateDir(paths);
  const entry = await retainDaemonRuntime(home, identity.logicalEntry, identity.loadedEntry).catch((error: unknown) => {
    if (!linked) throw error;
    return error instanceof Error ? error : new Error(String(error));
  });
  if (entry instanceof Error) return entry;
  const node = join(dirname(entry), "cotal-node");
  execCurrentProcess([node, ...process.execArgv, entry, ...args]);
}

function workerEnvironmentFolder(paths: DaemonPaths): string { return join(paths.state, "worker-environment"); }

async function retainedWorkerLaunch(options: Options, generation: Generation, retained: () => void): Promise<void> {
  const { machineHome: home, ownerUnit, logicalEntry, opts } = options;
  const existing = executionIdentity();
  const selected = selectExecutionProgram(dirname(dirname(logicalEntry)));
  const own = generation.ticket.version === opts.version ? existing : undefined;
  const entry = await retainDaemonRuntime(home, logicalEntry, own ? own.loadedEntry : join(selected.root, "dist", "cotal.js"), own ? undefined : generation.ticket.version);
  retained();
  if (!generation.failed) return;
  await linuxDaemonWorkerHost.launch(generation.ticket.unit, ownerUnit, {
    node: `${dirname(entry)}/cotal-node`, root: dirname(entry),
    args: [entry, "daemon", "serve", ...(opts.sessionDir ? ["--daemon-home", opts.sessionDir] : [])],
    env: { ...process.env, COTAL_DAEMON_NATIVE_SERVICE: undefined, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_DAEMON_WORKER_UNIT: generation.ticket.unit, COTAL_DAEMON_WORKER_NONCE: generation.ticket.nonce, COTAL_DAEMON_SUPERVISOR_INVOCATION: process.env.INVOCATION_ID },
  }, workerEnvironmentFolder(opts.paths));
}

function stageGeneration(options: Options, generations: Map<string, Generation>, version: string, report: (evidence: string, failed?: boolean) => void): Promise<Peer> {
  const tag = createHash("sha256").update(options.opts.paths.lock).digest("hex").slice(0, 12);
  const unit = `cotal-daemon-worker-${tag}-${randomBytes(8).toString("hex")}.service`;
  const generation: Generation = { ticket: { unit, version, nonce: randomBytes(32).toString("hex") }, token: randomBytes(32).toString("hex") };
  generations.set(unit, generation);
  return new Promise<Peer>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let evidence = "preparing the worker runtime";
    let stage = 0;
    const advance = (next: number, detail: string) => {
      if (!generation.failed || next <= stage) return;
      stage = next;
      evidence = detail;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const reason = `Daemon worker ${version} made no startup progress for ${workerStartupSilenceMs / 1000} seconds while waiting for initialization. Last evidence: ${evidence}`;
        report(reason, true);
        generation.failed?.(new Error(reason));
      }, workerStartupSilenceMs);
      report(`Daemon worker ${version}: ${evidence}`);
    };
    const clear = () => { clearTimeout(timer); generation.ready = generation.failed = generation.authenticated = undefined; };
    generation.ready = peer => { advance(5, "worker initialized"); clear(); resolve(peer); };
    generation.failed = error => {
      clear(); generations.delete(unit); generation.current?.channel.close();
      void linuxDaemonWorkerHost.stop(unit, workerEnvironmentFolder(options.opts.paths)).catch(() => {});
      reject(error);
    };
    generation.authenticated = () => advance(4, "worker authenticated");
    advance(1, evidence);
    void retainedWorkerLaunch(options, generation, () => advance(2, "worker runtime retained")).then(() => {
      if (!generations.has(unit)) return linuxDaemonWorkerHost.stop(unit, workerEnvironmentFolder(options.opts.paths)).catch(() => {});
      advance(3, "systemd started the worker process");
    }, error => generation.failed?.(error));
  });
}

function acceptWorker(socket: Socket, readPeer: () => { pid: number } | undefined, options: Options, generations: Map<string, Generation>, onCall: (peer: Peer, method: string, args: unknown[]) => unknown,
  onStatus: (peer: Peer, status: DaemonStatus) => void, onClose: (peer: Peer) => void, projectStatus: (status: DaemonStatus) => DaemonStatus): void {
  let generation: Generation | undefined;
  let verified = false;
  let peer: Peer | undefined;
  let checking = false;
  const timer = setTimeout(() => socket.destroy(new Error("Daemon worker authentication timed out")), 10_000);
  const send = (frame: OwnerToWorker) => { channel.send(frame); };
  async function hello(message: Extract<WorkerToOwner, { kind: "hello" | "reject" }>) {
    const expected = generations.get(message.unit);
    if (!expected || message.nonce !== expected.ticket.nonce || expected.current)
      throw new Error("Daemon worker is not the expected generation");
    const identity = readPeer();
    const birth = identity && processBirth(identity.pid);
    if (!identity || !birth) throw new Error("Could not verify daemon worker peer credentials");
    await linuxDaemonWorkerHost.verify(message.unit, { pid: identity.pid, birth, invocation: message.invocation });
    generation = expected;
    verified = true;
    if (message.version !== expected.ticket.version) throw new Error(`Daemon worker loaded Cotal ${message.version}, expected ${expected.ticket.version}`);
    if (message.kind === "reject") throw new Error(message.error);
    const version = negotiateDaemonWorkerProtocol(DAEMON_OWNER_PROTOCOLS, workerProtocolVersions(message.protocols));
    if (socket.destroyed || generation.current || !generations.has(message.unit)) throw new Error("Daemon worker authentication expired");
    const calls = workerCalls(channel.send, version);
    peer = { calls, channel, version, generation, pending: new Map() };
    generation.current = peer;
    clearTimeout(timer);
    generation.authenticated?.();
    send({ kind: "welcome", version, services: options.services.snapshot?.() ?? [] });
  }
  const channel = workerChannel(socket, raw => {
    const message = raw as unknown as WorkerToOwner;
    if (!peer) {
      if (checking || (message.kind !== "hello" && message.kind !== "reject")) throw new Error("Expected daemon worker identity");
      checking = true;
      void hello(message).catch(error => { send({ kind: "reject", error: error.message }); socket.end(); generation?.failed?.(error); });
      return;
    }
    if (!("version" in message) || message.version !== peer.version) throw new Error("Daemon worker frame names the wrong protocol version");
    if (message.kind === "status") { onStatus(peer, message.status); return; }
    if (message.kind === "reply" || message.kind === "login-started" || message.kind === "login-finished" || message.kind === "request-settled" || message.kind === "manager-start-at-head") {
      receiveRequestFrame(peer, message, projectStatus);
      return;
    }
    const authenticated = peer;
    peer.calls.receive(raw, (method, args) => onCall(authenticated, method, args));
  }, error => {
    clearTimeout(timer);
    if (peer) {
      peer.calls.close(error);
      if (generation?.current === peer) generation.current = undefined;
      onClose(peer);
      for (const id of peer.pending.keys()) finish(peer, id, "the daemon worker exited before confirming this request; the request was not replayed");
    } else if (verified) generation?.failed?.(error ?? new Error("Daemon worker disconnected before authentication"));
  });
  send({ kind: "offer", protocols: DAEMON_OWNER_PROTOCOLS });
}

export function routeRequests({ active, fenced, ready, retiring, services, status, monotonicNow = () => performance.now() }: {
  active: () => Peer | undefined;
  fenced: () => boolean;
  ready: () => boolean;
  retiring: ReadonlySet<Peer>;
  services: ServiceConnections;
  status: () => DaemonStatus;
  monotonicNow?: () => number;
}): DaemonRequestWorker["handle"] {
  let requestId = 0;
  return (request: Parameters<DaemonRequestWorker["handle"]>[0], connection: Parameters<DaemonRequestWorker["handle"]>[1]) => {
    const peer = active();
    const switchingWriter = fenced();
    if (peer && peer.version < DAMAGED_SIGN_IN_PROTOCOL && request.op === "logout" && request.deleteDamagedSession !== undefined) {
      void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "UNKNOWN_FIELD", message: "the background service does not support damaged sign-in deletion" } });
      return;
    }
    const remoteApp = remoteAppProtocol(request);
    if (peer && remoteApp !== undefined && peer.version < remoteApp) {
      void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "UNKNOWN_OP", outcome: "refused", message: "The daemon worker does not support hosted application management." } });
      return;
    }
    if (peer && ((peer.version < SERVICE_DISCONNECT_REVIEW_PROTOCOL && (request.op === "service-disconnect-review" || request.op === "service-disconnect"))
      || (peer.version < ACCOUNT_DISCONNECT_PROTOCOL && request.op === "service-disconnect" && request.provider !== undefined))) {
      void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "UNKNOWN_OP", outcome: "refused", message: DISCONNECT_REVIEW_OLD_SERVICE } });
      return;
    }
    if (peer && peer.version < LOGOUT_REVIEW_PROTOCOL && (request.op === "logout-review"
      || (request.op === "logout" && (request.stopAgents !== undefined || request.reviewed !== undefined || request.fixPermissions !== undefined)))) {
      void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "UNKNOWN_OP", message: "the background service does not support sign-out reviews" } });
      return;
    }
    if (peer && peer.version < TAKE_BACK_PROTOCOL && request.op === "space-intent" && request.undoes !== undefined) {
      void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "UNKNOWN_OP", outcome: "refused", message: "the background service can't take back that a space was turned on" } });
      return;
    }
    if (request.op === "login-cancel") {
      const recipient = [...retiring, ...(peer ? [peer] : [])].find(candidate => [...candidate.pending.values()].some(p => p.login === request.attempt));
      if (recipient && recipient !== peer) {
        connection.replyTask(recipient.calls.call("cancel-login", [request.attempt]).then(result => connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: true, result: result as Awaited<ReturnType<DaemonRequestWorker["cancelLogin"]>> }), () => connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "the retiring daemon worker did not confirm cancellation" } })));
        return;
      }
    }
    if (request.op === "agent-app-sign-in-cancel") {
      // A cancel goes to the worker running the named attempt, a retiring one included. A cancel no worker is running goes to the
      // active worker, which answers from its own memory only: an attempt that ended in a worker since replaced answers not-found.
      const recipient = [...retiring, ...(peer ? [peer] : [])].find(candidate => [...candidate.pending.values()].some(p => p.signIn === request.attempt));
      if (recipient && recipient !== peer) {
        connection.replyTask(recipient.calls.call("cancel-agent-app-sign-in", [request.attempt]).then(result => connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: true, result: result as CancelResult }), () => connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "the retiring daemon worker did not confirm cancellation" } })));
        return;
      }
    }
    if ((!peer || switchingWriter) && request.op === "service-status") {
      const service = services.status(request.space);
      const manager = status().managers?.find(row => row.space === request.space);
      void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: true, result: { ...service, ...(manager ? { manager } : {}) } });
      return;
    }
    if (!peer || (switchingWriter && (workerRequestMutates(request) || request.op === "status" || request.op === "login-start")) || peer.pending.size >= 256) {
      if (request.op === "status" && ready()) void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: true, result: status() });
      else void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: "the daemon worker is changing or unavailable; the request was not started" } });
      return;
    }
    const id = ++requestId;
    let owner: string | undefined;
    if (request.op === "managers-prepare-restart" || request.op === "managers-abort-restart") { try { owner = connection.restartOwner(); } catch {} }
    const login = request.op === "login-start";
    const waitForAdmission = request.op === "manager-start" && peer.version >= MANAGER_START_ADMISSION_PROTOCOL;
    const admissionDeadline = waitForAdmission ? monotonicNow() + DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS : undefined;
    const timeout = login ? 20 * 60_000 : request.op === "agent-app-sign-in" || request.op === "agent-app-setup" || request.op === "agent-app-update" || request.op === "agent-app-remove" || request.op === "agent-app-sign-out"
      ? AGENT_APP_SIGN_IN_TIMEOUT_MS + DAEMON_WORKER_CALL_TIMEOUT_MS : DAEMON_WORKER_CALL_TIMEOUT_MS;
    const settled = new Promise<void>(resolve => peer.pending.set(id, { requestId: request.id, connection, resolve,
      ...(request.op === "status" ? { statusOnDisconnect: status } : {}),
      ...(admissionDeadline !== undefined ? { managerStart: { state: "queued" as const, deadlinePassed: () => monotonicNow() >= admissionDeadline } } : {}),
      timer: waitForAdmission ? setTimeout(() => expireManagerStart(peer, id), DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS)
        : setTimeout(() => finish(peer, id, WORKER_DEADLINE), timeout) }));
    if (!login) connection.replyTask(settled);
    const queued = peer.pending.get(id)?.managerStart;
    if (queued?.state === "queued" && connection.disconnect) {
      if (connection.disconnect.closed()) { finish(peer, id); return; }
      queued.stopWatchingDisconnect = connection.disconnect.watch(() => withdrawManagerStart(peer, id));
    }
    const peerLifetime = remoteApp !== undefined ? connection.peerLifetime : undefined;
    if (!peer.channel.send({ kind: "request", version: peer.version, id, request, restartOwner: owner, ...(peerLifetime ? { peerLifetime } : {}) })) finish(peer, id, "the daemon worker channel closed");
    else if (endsWithItsRequest(request)) watchRequestDisconnect(peer, id);
  };
}

function ownerRetainStop(active: () => Peer | undefined, busy: () => boolean) {
  let held: Peer | undefined;
  const call = (action: string) => {
    if (!held || active() !== held) throw new Error("The serving daemon worker changed during the handover");
    return held.calls.call(action, []);
  };
  return {
    async holdRetainStopChanges() {
      const peer = active();
      if (!peer || busy() || held) throw new RetainStopBusy("changing its worker");
      held = peer;
      const release = async () => {
        try { await peer.calls.call("retain-release-changes", []); }
        finally { if (held === peer) held = undefined; }
      };
      try {
        const reply = await call("retain-hold-changes") as { held?: boolean; busy?: string };
        if (typeof reply?.busy === "string") throw new RetainStopBusy(reply.busy);
        if (reply?.held !== true || active() !== peer || busy()) throw new Error("The serving daemon worker did not confirm the handover hold");
        return release;
      } catch (error) { await release().catch(() => {}); throw error; }
    },
    async prepareHostedHandoff() { return !held || await call("retain-prepare") === true; },
    async verifyHeldHandoff() { return !busy() && await call("retain-verify") === true; },
    async holdHandoffSeats() { await call("retain-hold-seats"); },
    async releaseHandoffSeats() { await call("retain-release-seats"); },
    abortHostedHandoff() { void Promise.resolve().then(() => call("retain-abort")).catch(() => {}); },
    held: () => held !== undefined,
  };
}

function connectionWorker({ active, fenced, ready, retiring, services, status, project, state, clearState, admissions, lifecycle, retain }: {
  active: () => Peer | undefined;
  fenced: () => boolean;
  ready: () => boolean;
  retiring: ReadonlySet<Peer>;
  services: ServiceConnections;
  status: () => DaemonStatus;
  project: (snapshot: DaemonStatus) => DaemonStatus;
  state: (version: string, reason: string, phase?: DaemonGenerationState, agentsWaiting?: true) => void;
  clearState: () => void;
  admissions: Map<string, Peer>;
  lifecycle: Pick<DaemonRequestWorker, "start" | "close" | "settled">;
  retain: ReturnType<typeof ownerRetainStop>;
}): DaemonRequestWorker {
  const call = (method: string, args: unknown[] = []) => active() ? active()!.calls.call(method, args) : Promise.reject(new Error("Daemon worker is unavailable"));
  return {
    status,
    ...retain,
    handle: routeRequests({ active, fenced, ready, retiring, services, status }),
    async snapshotStatus(cached) {
      const peer = active();
      if (!peer || fenced()) return status();
      try {
        const snapshot = await peer.calls.call("snapshot", [cached]) as DaemonStatus;
        if (peer === active()) return project(snapshot);
      } catch (error) { if (peer === active()) throw error; }
      return status();
    },
    async cancelLogin(attempt) {
      for (const peer of [...retiring, ...(active() ? [active()!] : [])])
        if ([...peer.pending.values()].some(p => p.login === attempt)) return await peer.calls.call("cancel-login", [attempt]) as Awaited<ReturnType<DaemonRequestWorker["cancelLogin"]>>;
      return { outcome: "not-found", attempt };
    },
    generationSeats: async () => await call("seats") as Awaited<ReturnType<DaemonRequestWorker["generationSeats"]>>,
    generationPending(installed, reason, meta?: DaemonGenerationMeta) {
      if (installed) state(installed, reason ?? "preparing activation", meta?.state, meta?.agentsWaiting);
      else clearState();
    },
    async holdServiceAdmission(owner, isClosed) {
      const peer = active();
      if (!peer || isClosed()) throw new Error("Daemon service admission is unavailable");
      await peer.calls.call("hold-admission", [owner]);
      admissions.set(owner, peer);
    },
    async prepareGenerationRestart(owner) { await call("prepare-restart", [owner]); },
    async abortGenerationRestart(owner) {
      const holder = admissions.get(owner) ?? active();
      if (holder) await holder.calls.call("abort-restart", [owner]);
      admissions.delete(owner);
    },
    ...lifecycle,
  };
}

function ownerCalls({ machineHome, services, stopAllowed, relay, writer, initialized, replace }: {
  machineHome: string;
  services: ServiceConnections;
  stopAllowed: ServeOptions["stopAllowed"];
  relay: ReturnType<typeof relayManagerControl>;
  writer: () => Peer | undefined;
  initialized: (peer: Peer) => void;
  replace: (peer: Peer, version: string) => Promise<void>;
}) {
  return async (peer: Peer, method: string, args: unknown[]) => {
    const [token, space] = args;
    if (method === "initialized") return initialized(peer);
    if (method === "owned") {
      const owner = await stopAllowed?.();
      // A worker of an earlier version reads everything but `true` as a no.
      return typeof owner === "object" ? owner.state === "unknown" ? "unknown" : owner.state === "owned" : owner === true;
    }
    if (method === "manager") {
      const [, slug, launch, frame] = args;
      if (typeof slug !== "string" || typeof launch !== "string" || !frame || typeof frame !== "object") throw new Error("Invalid Manager control request");
      const kind = (frame as { kind?: string }).kind;
      if (kind !== "hello" && kind !== "machine-agents" && (peer !== writer() || token !== peer.generation.token)) throw new Error("Daemon worker does not hold Manager authority");
      return relay(slug, launch, frame);
    }
    if (peer !== writer() || token !== peer.generation.token) throw new Error("Daemon worker does not hold the current writer token");
    if (method === "replace" && typeof space === "string") return replace(peer, space);
    if (typeof space !== "string" || (method !== "register" && method !== "register-again" && method !== "repair-registration" && method !== "connect" && method !== "disconnect")) throw new Error("Unknown daemon worker owner call");
    const result = await withIdpSessionDir(machineHome, () => method === "repair-registration" ? services.register(space, true) : method === "register-again" ? services.register(space, undefined, true) : services[method](space));
    return { result, state: services.status(space) };
  };
}

function retirePeer(peer: Peer, generations: Map<string, Generation>, retiring: Set<Peer>, paths: DaemonPaths, log: (line: string) => void): void {
  generations.delete(peer.generation.ticket.unit);
  retiring.add(peer);
  const stop = async () => {
    await peer.calls.call("close", [true]).catch(() => {});
    peer.channel.close();
    await linuxDaemonWorkerHost.stop(peer.generation.ticket.unit, workerEnvironmentFolder(paths)).catch(error => log(`daemon: retiring worker: ${error.message}`));
    retiring.delete(peer);
  };
  if (!peer.pending.size) void stop();
  else {
    const deadline = setTimeout(() => peer.drained?.(), 20 * 60_000).unref();
    peer.drained = () => { peer.drained = undefined; clearTimeout(deadline); void stop(); };
  }
}

async function closeWorkers(retiring: Set<Peer>, generations: Map<string, Generation>, retain: () => boolean, paths: DaemonPaths, committed = false, requested?: boolean): Promise<void> {
  const retiringStops = [...retiring].map(peer => {
    peer.channel.close();
    return linuxDaemonWorkerHost.stop(peer.generation.ticket.unit, workerEnvironmentFolder(paths));
  });
  const stops = [...generations.values()].map(async generation => {
    const peer = generation.current;
    if (peer) { await peer.calls.call("close", [retain(), requested ?? null]).catch(() => {}); peer.channel.close(); }
    await linuxDaemonWorkerHost.stop(generation.ticket.unit, workerEnvironmentFolder(paths));
  });
  if (!committed) void Promise.allSettled(retiringStops);
  const results = await Promise.allSettled(committed ? [...retiringStops, ...stops] : stops);
  if (committed && results.some(result => result.status === "rejected")) throw new Error("Could not confirm the daemon worker stopped for the retained handover");
}

/** Tell the old worker to abort each restart it admitted, and forget those admissions. */
async function abortAdmissions(control: ReturnType<typeof controls<Peer>>, admissions: Map<string, Peer>, from: Peer): Promise<void> {
  for (const [owner, holder] of admissions) {
    if (holder !== from) continue;
    await control.call("abort-restart", [owner]);
    admissions.delete(owner);
  }
}

function stopFailedReplacement(
  next: Peer,
  isWriter: boolean,
  generations: Map<string, Generation>,
  retire: (peer: Peer) => void,
  paths: DaemonPaths,
  log: (line: string) => void,
): void {
  if (!isWriter) { retire(next); return; }
  generations.delete(next.generation.ticket.unit);
  next.channel.close();
  void linuxDaemonWorkerHost.stop(next.generation.ticket.unit, workerEnvironmentFolder(paths))
    .catch(() => log("daemon: stopping the replacement worker failed: stop=failed"));
}

function ownerLifecycle(deps: {
  options: Options;
  generations: Map<string, Generation>;
  retiring: Set<Peer>;
  sockets: Set<Socket>;
  path: string;
  closeListener: () => void;
  activate: (peer: Peer) => Promise<void>;
  retire: (peer: Peer) => void;
  activationProgress: (version: string, evidence: string, failed?: boolean) => void;
  state: (version: string, reason: string, phase?: DaemonGenerationState) => void;
  markClosed: () => void;
  getReplacement: () => Promise<void> | undefined;
  log: (line: string) => void;
}): Pick<DaemonRequestWorker, "start" | "close" | "settled"> {
  let activateTask: Promise<void> = Promise.resolve();
  const { options, generations, retiring, sockets, path, closeListener, activate, retire, activationProgress, state, markClosed, getReplacement, log } = deps;
  const { opts, services } = options;
  return {
    start(_isClosed, resumeServices) {
      activateTask = (async () => {
        const peer = await stageGeneration(options, generations, opts.version, (evidence, failed) => activationProgress(opts.version, evidence, failed));
        try { await activate(peer); }
        catch (error) { retire(peer); throw error; }
        notifySystemdStartup("Daemon worker activated; restoring machine connections");
        await resumeServices((completed, total) => notifySystemdStartup(`Daemon restored ${completed} of ${total} remembered connections`));
        peer.channel.send({ kind: "service-state", version: peer.version, services: services.snapshot?.() ?? [] });
      })();
      void activateTask.catch(error => {
        const reason = error instanceof Error ? error.message : String(error);
        state(opts.version, `activation failed: ${reason}`, "attempt-failed");
        log(`daemon: ${reason}`);
      });
    },
    settled: () => activateTask,
    async close(retain, committed, requested) {
      markClosed();
      for (const generation of generations.values()) generation.failed?.(new Error("The daemon owner is stopping"));
      await getReplacement()?.catch(() => {});
      await closeWorkers(retiring, generations, retain, opts.paths, committed, requested);
      for (const socket of sockets) socket.destroy();
      closeListener();
      reapUnixManagerSocket(path);
    },
  };
}

export async function createWorkerOwner(options: Options): Promise<DaemonRequestWorker> {
  const { opts, machineHome, services, notify } = options;
  const log = opts.log ?? (() => {});
  const relay = relayManagerControl(machineHome, opts.paths);
  const path = workerSocketPath(opts.paths.socket);
  assertSocketPathFits(path);
  reapUnixManagerSocket(path);
  const generations = new Map<string, Generation>();
  const retiring = new Set<Peer>();
  let active: Peer | undefined;
  let writer: Peer | undefined;
  const admissions = new Map<string, Peer>();
  let authoritative: Generation | undefined;
  let switchingWriter = false;
  let recovering: Recovery<Peer> | undefined;
  let recoveryFailedClosed = false;
  let closed = false;
  let replacement: Promise<void> | undefined;
  const retention = ownerRetainStop(() => active, () => closed || switchingWriter || recovering !== undefined || recoveryFailedClosed || replacement !== undefined || retiring.size !== 0 || admissions.size !== 0);
  const startedAt = new Date().toISOString();
  let published: DaemonStatus = { state: "ready", protocol: DAEMON_PROTOCOL_VERSION, pid: process.pid,
    version: opts.version, startedAt, uptimeMs: 0, hostedHandoff: true };
  let waiting: DaemonStatus["generation"];
  const sockets = new Set<Socket>();
  const project = (snapshot: DaemonStatus) => ({ ...ownerStatus(snapshot, startedAt, waiting, !recovering && !recoveryFailedClosed && !switchingWriter), ...serviceReconnectStatus(services) });
  const status = () => project(published);
  const publish = (peer: Peer, snapshot: DaemonStatus) => {
    peer.snapshot = snapshot;
    if (peer !== active) return;
    published = snapshot;
    waiting = resolveWaitingOnPublish(waiting, snapshot, switchingWriter || recovering !== undefined || replacement !== undefined, recoveryFailedClosed);
    notify();
  };
  const state = (version: string, reason: string, phase?: DaemonGenerationState, agentsWaiting?: true) => {
    if (recoveryFailedClosed) return;
    waiting = buildOwnerWaiting(version, published.version, reason, phase, agentsWaiting);
    notify();
  };
  const clearState = () => { if (!recoveryFailedClosed) { waiting = undefined; notify(); } };
  const activationProgress = (version: string, evidence: string, failed = false) => {
    state(version, evidence, failed ? "attempt-failed" : "preparing");
    if (!authoritative) {
      if (failed) notifySystemd(`--status=${evidence}`);
      else notifySystemdStartup(evidence);
    }
  };
  const retire = (peer: Peer) => retirePeer(peer, generations, retiring, opts.paths, log);
  const activate = async (peer: Peer, restarting = false) => {
    peer.snapshot = await peer.calls.call("preflight", []) as DaemonStatus;
    state(peer.generation.ticket.version, "Daemon worker verified retained Managers", restarting ? "worker-restarting" : "preparing");
    if (!authoritative) notifySystemdStartup("Daemon worker verified retained Managers");
    writer = peer;
    try { await peer.calls.call("activate", [peer.generation.token]); }
    catch (error) { writer = undefined; throw error; }
    authoritative = peer.generation;
    active = peer;
    if (!recoveryFailedClosed) waiting = undefined;
    publish(peer, peer.snapshot!);
  };
  const recoveryHost: RecoveryHost<Peer> = {
    active: () => active, closed: () => closed, current: () => recovering, setCurrent: value => { recovering = value; },
    grant: peer => { writer = peer; }, revoke: () => { writer = undefined; }, log,
    onFailedClosed: () => {
      recoveryFailedClosed = true;
      waiting = buildOwnerWaiting(waiting?.installed ?? published.version, published.version, "activation failed: recovery failed closed", "attempt-failed");
      notify();
    },
  };
  const replace = async (from: Peer, version: string) => {
    if (active !== from || closed) throw new Error("The serving daemon worker changed before activation");
    if (switchingWriter || recovering || recoveryFailedClosed) throw new Error("the serving daemon worker has not answered; activation waits");
    let next: Peer | undefined;
    const control = controls(from, DAEMON_WORKER_CALL_TIMEOUT_MS);
    state(version, "preparing activation", "preparing");
    try {
      next = await stageGeneration(options, generations, version, (evidence, failed) => activationProgress(version, evidence, failed));
      next.snapshot = await next.calls.call("preflight", []) as DaemonStatus;
      if (closed || active !== from) throw new Error("The serving daemon worker changed during activation");
      switchingWriter = true;
      state(version, "switching daemon worker", "switching");
      await control.call("quiesce");
      if (closed || active !== from) throw new Error("The serving daemon worker changed during activation");
      await abortAdmissions(control, admissions, from);
      await control.call("revoke");
      writer = next;
      await next.calls.call("reconcile", [next.generation.token]);
      await next.calls.call("activate", [next.generation.token]);
      authoritative = next.generation;
      active = next;
      waiting = undefined;
      publish(next, next.snapshot!);
      retire(from);
      log(`daemon: activated worker ${version} with machine connections retained`);
    } catch (error) {
      state(version, `activation failed: ${error instanceof Error ? error.message : String(error)}`, "attempt-failed");
      if (next) {
        const wasWriter = writer === next;
        if (wasWriter) writer = undefined;
        stopFailedReplacement(next, wasWriter, generations, retire, opts.paths, log);
      }
      recover(recoveryHost, from, control.owed(), control.outstanding());
      throw error;
    } finally { switchingWriter = false; }
  };
  const callOwner = ownerCalls({ machineHome, services, stopAllowed: opts.stopAllowed, relay, writer: () => writer,
    initialized(peer) {
      if (peer.generation.ready) peer.generation.ready(peer);
      else if (authoritative === peer.generation && !active && !closed) {
        state(peer.generation.ticket.version, "worker restarted; re-activating", "worker-restarting");
        void activate(peer, true).catch(error => {
          state(peer.generation.ticket.version, `activation failed: ${error.message}`, "attempt-failed");
          log(`daemon: worker restart failed: ${error.message}`);
          peer.channel.close();
        });
      }
    },
    replace(peer, version) {
      if (retention.held()) throw new Error("A retained service handover is in progress");
      if (replacement) throw new Error("A daemon worker activation is already in progress");
      replacement = replace(peer, version).finally(() => { replacement = undefined; });
      return replacement;
    },
  });
  const closeListener = await listenUnixManager(path, (socket, readPeer) => {
    if (closed || sockets.size >= 16) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once("close", () => { sockets.delete(socket); });
    acceptWorker(socket, readPeer, options, generations, callOwner, publish, peer => {
      if (peer === writer) writer = undefined;
      if (recovering?.from === peer) recovering = undefined;
      if (peer !== active || closed) return;
      active = undefined;
      clearState();
    }, project);
  });
  const lifecycle = ownerLifecycle({
    options, generations, retiring, sockets, path, closeListener, activate, retire, activationProgress, state,
    markClosed: () => { closed = true; recovering = undefined; }, getReplacement: () => replacement, log,
  });
  return connectionWorker({ active: () => active, fenced: () => switchingWriter || recovering !== undefined || recoveryFailedClosed, ready: () => authoritative !== undefined,
    retiring, services, status, project, state, clearState, admissions, lifecycle, retain: retention });
}
