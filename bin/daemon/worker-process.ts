import { once } from "node:events";
import { connect } from "node:net";
import { localPeerCredentials } from "@cotal-ai/seat";
import { withIdpSessionDir } from "@cotal-ai/auth";
import { checkSocket, DAEMON_PROTOCOL_VERSION } from "./endpoint.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import { createDiskFullState } from "./disk-state.js";
import { reconcileHostedConnectors } from "./generation.js";
import { createDaemonWorker } from "./worker.js";
import { workerCalls, workerChannel } from "./worker-channel.js";
import { DAEMON_WORKER_PROTOCOLS, negotiateDaemonWorkerProtocol, workerProtocolVersions, workerRequestMutates, workerSocketPath, type OwnerToWorker, type WorkerLaunchTicket, type WorkerToOwner } from "./worker-protocol.js";
import type { DaemonResponse, RegisterResult, ServiceConnectionResult } from "./protocol.js";
import type { ServeOptions, ServerCounters } from "./server.js";
import type { ServiceConnections } from "./service.js";
import type { ObserveWrite } from "./write-observation.js";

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
    register: space => withIdpSessionDir(home, () => change<RegisterResult>("register", space)),
    connect: space => change<ServiceConnectionResult>("connect", space),
    disconnect: space => change<ServiceConnectionResult>("disconnect", space),
    async resume() { throw new Error("Only the connection owner may resume its machine transports"); },
    async close() { throw new Error("Only the connection owner may close its machine transports"); },
  } satisfies ServiceConnections;
  return { services, update: (rows: readonly ServiceConnectionResult[]) => { state = new Map(rows.map(row => [row.space, row])); } };
}

type Worker = Awaited<ReturnType<typeof createDaemonWorker>>;
type Request = Extract<OwnerToWorker, { kind: "request" }>;

function dispatchRequest(worker: Worker, message: Request, send: (frame: WorkerToOwner) => void, settled: () => void): void {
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
    replyTask: task => { work.push(task); },
    loginStarted: attempt => { login = true; send({ kind: "login-started", version, id, attempt }); },
    loginFinished: attempt => { login = false; send({ kind: "login-finished", version, id, attempt }); },
    restartOwner: () => { if (!message.restartOwner) throw new Error("Restart owner process identity is unavailable"); return message.restartOwner; },
  });
  if (login) {
    settled();
    return;
  }
  void Promise.allSettled(work).then(async () => {
    if (!replied) await write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "the daemon worker could not confirm the request outcome" } });
    settled();
  });
}

function workerControl(worker: Worker, version: string, startUpdates: () => void, pauseUpdates: () => Promise<void>, setToken: (token: string | undefined) => void, writes: ReadonlySet<Promise<void>>) {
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
      case "cancel-login": return worker.cancelLogin(String(args[0]));
      case "seats": return worker.generationSeats();
      case "hold-admission": return worker.holdServiceAdmission(String(args[0]), () => false);
      case "prepare-restart": return worker.prepareGenerationRestart(String(args[0]));
      case "abort-restart": return worker.abortGenerationRestart(String(args[0]));
      case "close": await pauseUpdates(); await worker.close(() => args[0] === true); return;
      default: throw new Error(`Unknown daemon owner call ${method}`);
    }
  };
}

export async function serveWorkerProcess(opts: ServeOptions, home: string, ticket: WorkerLaunchTicket, lifecycle: {
  start: (worker: Worker, activate: (version: string) => Promise<void>, observeDiskFull: ObserveWrite, verifyOwner: () => Promise<boolean>) => void;
  pause: () => Promise<void>;
}): Promise<void> {
  const path = workerSocketPath(opts.paths.socket);
  checkSocket(path);
  const socket = connect(path);
  await once(socket, "connect");
  const peer = localPeerCredentials(socket);
  const owner = readLifetimeRecord(opts.paths.lock);
  if (peer.uid !== process.geteuid!() || peer.pid !== owner?.pid || !owner.start || processBirth(peer.pid) !== owner.start) {
    socket.destroy();
    throw new Error("Daemon worker socket does not belong to the lifetime lock owner");
  }
  await new Promise<void>((resolve, reject) => {
    let worker: Worker | undefined;
    let proxy: ReturnType<typeof serviceProxy> | undefined;
    let calls: ReturnType<typeof workerCalls> | undefined;
    let chosen: number | undefined;
    let token: string | undefined;
    let invoke: ReturnType<typeof workerControl> | undefined;
    let offered: readonly number[] | undefined;
    let closing = false;
    let inFlight = 0;
    const writes = new Set<Promise<void>>();
    const send = (frame: WorkerToOwner) => { channel.send(frame); };
    const timer = setTimeout(() => socket.destroy(new Error("Daemon owner handshake timed out")), 10_000);
    const notify = () => { if (worker && chosen && token) send({ kind: "status", version: chosen, status: worker.status() }); };
    const setup = async (message: Extract<OwnerToWorker, { kind: "welcome" }>) => {
      if (!offered || message.version !== chosen || calls) throw new Error("Invalid daemon owner protocol selection");
      clearTimeout(timer);
      calls = workerCalls(channel.send, message.version);
      const call = calls.call;
      const verifyOwner = async () => await call("owned", []) === true;
      proxy = serviceProxy(home, (method, args) => call(method, [token, ...args]), message.services);
      const diskFull = createDiskFullState(notify);
      const counters = { requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0, loginsStarted: 0, loginsRefused: 0,
        cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0, serviceAnswered: 0 } as ServerCounters;
      worker = await createDaemonWorker(offered, { opts: { ...opts, stopAllowed: verifyOwner }, machineHome: home,
        services: proxy.services, diskFull, counters, notifyStatusWatchers: notify, deferWithdrawals: true,
        control: async (space, launch, frame) => await call("manager", [token, space, launch, frame]) as Record<string, unknown>,
      });
      invoke = workerControl(worker, ticket.version, () => { lifecycle.start(worker!, async version => { await call("replace", [token, version]); }, diskFull.observe, verifyOwner); }, lifecycle.pause, value => { token = value; }, writes);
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
      else if (message.kind === "request") {
        if (++inFlight > 256) throw new Error("Too many daemon worker requests");
        let done!: () => void;
        const work = new Promise<void>(resolve => { done = resolve; });
        if (workerRequestMutates(message.request)) writes.add(work);
        dispatchRequest(worker, message, send, () => {
          done(); writes.delete(work); inFlight--;
          send({ kind: "request-settled", version: message.version, id: message.id });
        });
      } else calls.receive(raw, (method, args) => {
        if (method === "close") closing = true;
        return invoke!(method, args);
      });
    }, error => {
      clearTimeout(timer);
      calls?.close(error);
      if (closing) resolve();
      else reject(error ?? new Error("Daemon worker lost its authenticated owner channel"));
    });
  });
}
