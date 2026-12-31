import { withIdpSessionDir } from "@cotal-ai/auth";
import { DAEMON_PROTOCOL_VERSION } from "./endpoint.js";
import { connectUnixManager } from "./manager-host-unix.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import { createDiskFullState } from "./disk-state.js";
import { reconcileHostedConnectors } from "./generation.js";
import { createDaemonWorker } from "./worker.js";
import { workerCalls, workerChannel } from "./worker-channel.js";
import { DAEMON_WORKER_PROTOCOLS, MANAGER_START_ADMISSION_PROTOCOL, REQUEST_DISCONNECT_PROTOCOL, endsWithItsRequest, negotiateDaemonWorkerProtocol, workerProtocolVersions, workerRequestMutates, workerSocketPath, type OwnerToWorker, type WorkerConnection, type WorkerLaunchTicket, type WorkerToOwner } from "./worker-protocol.js";
import type { DaemonResponse, RegisterResult, ServiceConnectionResult } from "./protocol.js";
import type { ServeOptions, ServerCounters } from "./server.js";
import type { ServiceConnections } from "./service.js";
import type { ObserveWrite } from "./write-observation.js";
import { RetainStopBusy } from "./retain-admission.js";

export function readWorkerTicket(unit: string, version: string): WorkerLaunchTicket {
  const nonce = process.env.COTAL_DAEMON_WORKER_NONCE;
  if (!/^cotal-daemon-worker-[a-f0-9]+-[a-f0-9]+\.service$/.test(unit) || !nonce || !/^[a-f0-9]{64}$/.test(nonce) || !process.env.INVOCATION_ID)
    throw new Error("Daemon worker requires a native generation launch");
  delete process.env.COTAL_DAEMON_WORKER_NONCE;
  return { unit, version, nonce };
}

function serviceProxy(home: string, call: ReturnType<typeof workerCalls>["call"], initial: readonly ServiceConnectionResult[]) {
  let state = new Map(initial.map(row => [row.space, row]));
  const change = async <T extends RegisterResult | ServiceConnectionResult>(method: string, space: string): Promise<T> => {
    const reply = await call(method, [space]) as { result: T; state: ServiceConnectionResult };
    state.set(space, reply.state);
    return reply.result;
  };
  const services = {
    status: space => state.get(space) ?? { space, state: "not-requested", message: "the machine service has not connected to this space" },
    register: (space, repair, again) => withIdpSessionDir(home, () => change<RegisterResult>(repair ? "repair-registration" : again ? "register-again" : "register", space)),
    connect: space => change<ServiceConnectionResult>("connect", space),
    disconnect: space => change<ServiceConnectionResult>("disconnect", space),
    async resume() { throw new Error("Only the connection owner may resume its machine transports"); },
    async close() { throw new Error("Only the connection owner may close its machine transports"); },
  } satisfies ServiceConnections;
  return { services, update: (rows: readonly ServiceConnectionResult[]) => { state = new Map(rows.map(row => [row.space, row])); } };
}

type Worker = Awaited<ReturnType<typeof createDaemonWorker>>;
type Request = Extract<OwnerToWorker, { kind: "request" }>;

export function workerRequestDisconnects() {
  const pending = new Map<number, () => void>();
  return {
    open({ id, version, request }: Request): WorkerConnection["disconnect"] {
      if (!endsWithItsRequest(request) || version < REQUEST_DISCONNECT_PROTOCOL) return;
      const controller = new AbortController();
      const { signal } = controller;
      pending.set(id, () => controller.abort());
      return {
        closed: () => signal.aborted,
        watch(callback) {
          signal.addEventListener("abort", callback, { once: true });
          return () => signal.removeEventListener("abort", callback);
        },
      };
    },
    receive(id: number) { pending.get(id)?.(); },
    settled(id: number) { pending.delete(id); },
    close() {
      for (const disconnect of pending.values()) disconnect();
      pending.clear();
    },
  };
}

export function dispatchRequest(worker: Pick<Worker, "handle">, message: Request, send: (frame: WorkerToOwner) => void, settled: () => void,
  requestAdmission?: (id: number) => Promise<boolean>, disconnects?: ReturnType<typeof workerRequestDisconnects>): void {
  const { id, version, request } = message;
  const work: Promise<unknown>[] = [];
  let login = false;
  let replied = false;
  const write = async (frame: DaemonResponse) => {
    replied ||= !frame.ok || !("event" in frame) || frame.event === "login-result";
    send({ kind: "reply", version, id, frame });
  };
  worker.handle(request, {
    write,
    disconnect: disconnects?.open(message),
    peerLifetime: message.peerLifetime,
    replyTask: task => { work.push(task); },
    loginStarted: attempt => { login = true; send({ kind: "login-started", version, id, attempt }); },
    loginFinished: attempt => { login = false; send({ kind: "login-finished", version, id, attempt }); },
    restartOwner: () => { if (!message.restartOwner) throw new Error("Restart owner process identity is unavailable"); return message.restartOwner; },
    ...(request.op === "manager-start" && version >= MANAGER_START_ADMISSION_PROTOCOL && requestAdmission ? {
      async admitManagerStart() {
        const granted = await requestAdmission(id);
        if (!granted) replied = true; // The owner handles the refusal, or its channel is gone.
        return granted;
      },
    } : {}),
  });
  if (login) {
    settled();
    return;
  }
  void Promise.allSettled(work).then(async () => {
    disconnects?.settled(id);
    if (!replied) await write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "the daemon worker could not confirm the request outcome" } });
    settled();
  });
}

export function managerStartAdmissions(send: (frame: WorkerToOwner) => boolean, version: number) {
  const pending = new Map<number, (granted: boolean) => void>();
  return {
    request(id: number): Promise<boolean> {
      let resolve!: (granted: boolean) => void;
      const promise = new Promise<boolean>(done => { resolve = done; });
      pending.set(id, resolve);
      if (!send({ kind: "manager-start-at-head", version, id })) {
        pending.delete(id);
        resolve(false);
      }
      return promise;
    },
    receive({ id, granted }: Extract<OwnerToWorker, { kind: "manager-start-admission" }>): void {
      if (typeof granted !== "boolean" || !pending.has(id)) throw new Error("Unexpected Manager start admission response");
      const resolve = pending.get(id)!;
      pending.delete(id);
      resolve(granted);
    },
    close(): void {
      for (const resolve of pending.values()) resolve(false);
      pending.clear();
    },
  };
}

function workerControl(worker: Worker, version: string, startUpdates: () => void, pauseUpdates: () => Promise<void>, setToken: (token: string | undefined) => void, writes: ReadonlySet<Promise<void>>, holdUpdates?: () => () => void) {
  let releaseChanges: (() => Promise<void>) | undefined;
  return async (method: string, args: unknown[]) => {
    switch (method) {
      case "preflight": return worker.preflight();
      case "reconcile": {
        if (typeof args[0] !== "string") throw new Error("Missing daemon writer token");
        setToken(args[0]);
        return reconcileHostedConnectors(version);
      }
      case "activate": {
        if (typeof args[0] !== "string") throw new Error("Missing daemon writer token");
        setToken(args[0]);
        worker.releaseHandoff();
        worker.start(() => false, async () => {});
        startUpdates();
        return;
      }
      case "quiesce": await pauseUpdates(); await Promise.all(writes); await worker.quiesce(); return;
      case "revoke": setToken(undefined); return;
      case "resume": {
        if (typeof args[0] !== "string") throw new Error("Missing daemon writer token");
        setToken(args[0]); worker.resume(); startUpdates(); return;
      }
      case "snapshot": return worker.snapshotStatus(args[0] === true);
      case "retain-hold-changes": {
        if (!holdUpdates || releaseChanges) throw new Error("Worker handover admission is unavailable");
        let releaseUpdates: (() => void) | undefined;
        try {
          releaseUpdates = holdUpdates();
          const release = await worker.holdRetainStopChanges();
          releaseChanges = async () => { try { await release(); } finally { releaseUpdates!(); } };
          return { held: true };
        } catch (error) {
          releaseUpdates?.();
          if (error instanceof RetainStopBusy) return { busy: error.activity };
          throw error;
        }
      }
      case "retain-release-changes": {
        const release = releaseChanges;
        releaseChanges = undefined;
        worker.abortHostedHandoff();
        await release?.();
        return;
      }
      case "retain-prepare": return worker.prepareHostedHandoff();
      case "retain-verify": return worker.verifyHeldHandoff();
      case "retain-hold-seats": return worker.holdHandoffSeats();
      case "retain-release-seats": return worker.releaseHandoffSeats();
      case "retain-abort": return worker.abortHostedHandoff();
      case "cancel-login": return worker.cancelLogin(String(args[0]));
      case "cancel-agent-app-sign-in": return worker.cancelAgentAppSignIn(String(args[0]));
      case "seats": return worker.generationSeats();
      case "hold-admission": return worker.holdServiceAdmission(String(args[0]), () => false);
      case "prepare-restart": return worker.prepareGenerationRestart(String(args[0]));
      case "abort-restart": return worker.abortGenerationRestart(String(args[0]));
      case "close": await pauseUpdates(); await worker.close(() => args[0] === true, undefined, typeof args[1] === "boolean" ? args[1] : undefined); return;
      default: throw new Error(`Unknown daemon owner call ${method}`);
    }
  };
}

export async function serveWorkerProcess(opts: ServeOptions, home: string, ticket: WorkerLaunchTicket, lifecycle: {
  start: (worker: Worker, activate: (version: string) => Promise<void>, observeDiskFull: ObserveWrite, askOwner: () => Promise<"owned" | "not-owned" | "unknown">) => void;
  pause: () => Promise<void>;
  holdRetainStop?: () => () => void;
}): Promise<void> {
  const path = workerSocketPath(opts.paths.socket);
  const owner = readLifetimeRecord(opts.paths.lock);
  if (!owner?.start) throw new Error("Daemon worker has no lifetime lock owner");
  const socket = await connectUnixManager(path, owner.pid, () => processBirth(owner.pid) === owner.start);
  await new Promise<void>((resolve, reject) => {
    let worker: Worker | undefined;
    let proxy: ReturnType<typeof serviceProxy> | undefined;
    let calls: ReturnType<typeof workerCalls> | undefined;
    let chosen: number | undefined;
    let token: string | undefined;
    let invoke: ReturnType<typeof workerControl> | undefined;
    let admissions: ReturnType<typeof managerStartAdmissions> | undefined;
    let offered: readonly number[] | undefined;
    let closing = false;
    const disconnects = workerRequestDisconnects();
    let inFlight = 0;
    const writes = new Set<Promise<void>>();
    const send = (frame: WorkerToOwner) => { channel.send(frame); };
    const timer = setTimeout(() => socket.destroy(new Error("Daemon owner handshake timed out")), 10_000);
    // Timers and file watches call this. A status that can't be built now isn't sent, and a request for it gets the reason.
    const notify = () => {
      if (!worker || !chosen || !token) return;
      let status: ReturnType<Worker["status"]>;
      try { status = worker.status(); } catch { return; }
      send({ kind: "status", version: chosen, status });
    };
    const setup = async (message: Extract<OwnerToWorker, { kind: "welcome" }>) => {
      if (!offered || message.version !== chosen || calls) throw new Error("Invalid daemon owner protocol selection");
      clearTimeout(timer);
      calls = workerCalls(channel.send, message.version);
      admissions = managerStartAdmissions(channel.send, message.version);
      const call = calls.call;
      const askOwner = async () => { const answer = await call("owned", []); return answer === true ? "owned" : answer === "unknown" ? "unknown" : "not-owned"; };
      proxy = serviceProxy(home, (method, args) => call(method, [token, ...args]), message.services);
      const diskFull = createDiskFullState(notify);
      const counters = { requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0, loginsStarted: 0, loginsRefused: 0,
        cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0, serviceAnswered: 0 } as ServerCounters;
      worker = await createDaemonWorker(offered, { opts: { ...opts, stopAllowed: async () => ({ state: await askOwner() }) }, machineHome: home,
        services: proxy.services, diskFull, counters, notifyStatusWatchers: notify, deferWithdrawals: true,
        control: async (space, launch, frame) => await call("manager", [token, space, launch, frame]) as Record<string, unknown>,
      });
      invoke = workerControl(worker, ticket.version, () => { lifecycle.start(worker!, async version => { await call("replace", [token, version]); }, diskFull.observe, askOwner); }, lifecycle.pause, value => { token = value; }, writes, lifecycle.holdRetainStop);
      await call("initialized", []);
    };
    const channel = workerChannel(socket, raw => {
      const message = raw as unknown as OwnerToWorker;
      if (message.kind === "offer" && !offered) {
        try {
          offered = workerProtocolVersions(message.protocols);
          chosen = negotiateDaemonWorkerProtocol(offered, DAEMON_WORKER_PROTOCOLS);
          send({ kind: "hello", ...ticket, invocation: process.env.INVOCATION_ID!, protocols: DAEMON_WORKER_PROTOCOLS });
        } catch (error) {
          send({ kind: "reject", ...ticket, invocation: process.env.INVOCATION_ID!, error: (error as Error).message });
          // Keep the process alive until the owner authenticates the refusal against systemd.
        }
      } else if (message.kind === "welcome") void setup(message).catch(error => socket.destroy(error));
      else if (message.kind === "reject") socket.destroy(new Error(message.error));
      else if (!("version" in message) || message.version !== chosen || !worker || !calls || !invoke) throw new Error("Unexpected daemon owner frame");
      else if (message.kind === "service-state") proxy!.update(message.services);
      else if (message.kind === "manager-start-admission") admissions!.receive(message);
      else if (message.kind === "request-disconnected" && message.version >= REQUEST_DISCONNECT_PROTOCOL) disconnects.receive(message.id);
      else if (message.kind === "request") {
        if (++inFlight > 256) throw new Error("Too many daemon worker requests");
        let done!: () => void;
        const work = new Promise<void>(resolve => { done = resolve; });
        if (workerRequestMutates(message.request)) writes.add(work);
        dispatchRequest(worker, message, send, () => {
          done(); writes.delete(work); inFlight--;
          send({ kind: "request-settled", version: message.version, id: message.id });
        }, admissions!.request, disconnects);
      } else calls.receive(raw, (method, args) => {
        if (method === "close") closing = true;
        return invoke!(method, args);
      });
    }, error => {
      clearTimeout(timer);
      admissions?.close();
      disconnects.close();
      calls?.close(error);
      if (closing) resolve();
      else reject(error ?? new Error("Daemon worker lost its authenticated owner channel"));
    });
  });
}
