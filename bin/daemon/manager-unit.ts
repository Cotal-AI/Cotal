import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSecretFileCreateOnly } from "@cotal-ai/core";
import type { DirectTerminalRequest, TerminalRun } from "@cotal-ai/workspace/attach";
import { recordObservedManagerEnd } from "@cotal-ai/seat";
import { bootIdentity, managerMachineId, seatRecordPath, spaceSegment } from "@cotal-ai/workspace";
import { MAX_LINE_BYTES, type DaemonPaths } from "./endpoint.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import type { ManagerBinding, ManagerInvocation } from "./manager-withdrawal.js";
import type { ManagerHost, ManagerIdentity as Identity, ManagerLocation, ManagerTicket as Ticket } from "./manager-host.js";
import { platformManagerHost } from "./manager-host-platform.js";
import { logManagerUnit, safeDiagnostic } from "./manager-unit-log.js";
import { ManagerStartProgress } from "./manager-start-progress.js";
import { daemonManagerRoot } from "./manager-root.js";
import { decodeExternalFrame, guardedFrame, supervisorGate, type SupervisorPins } from "./manager-supervisor.js";

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const managerIdentityWaitMs = 90_000;
export class ManagerUnitIdentityTimeout extends Error {
  constructor() { super(`The hosted Manager unit did not publish its process identity within ${managerIdentityWaitMs / 1000} seconds; the background service kept the unit`); }
}
type Frame = Record<string, unknown>;
type TerminalRequest = Omit<DirectTerminalRequest, "space">;
type OpenTerminal = (request: TerminalRequest, socket: import("node:net").Socket) => void;
export type ManagerControl = (space: string, launch: string, frame: object) => Promise<Frame>;
export type ManagerChild = ChildProcess | ManagerUnit;
type EndingLocation = { root: string; space: string };

function readTicket(host: ManagerHost, file: string): Ticket {
  const ticket = host.readRecord(file) as Ticket;
  if (ticket?.v !== 1 || !/^[a-f0-9]{64}$/.test(ticket.nonce) || typeof ticket.version !== "string") throw new Error("Invalid hosted Manager unit record");
  return ticket;
}

function readIdentity(host: ManagerHost, file: string, ticket: Ticket): Identity {
  const id = host.readRecord(file) as Identity;
  if (!Number.isSafeInteger(id?.pid) || id.pid <= 0 || typeof id.birth !== "string" || !id.birth || id.launch !== launchId(ticket)) throw new Error("Invalid hosted Manager process identity");
  return id;
}

const launchId = (ticket: Ticket) => createHash("sha256").update(ticket.nonce).digest("hex");
const exitFile = (where: ManagerLocation) => `${where.identity}.exit`;
/** Why a start failed. The service asks a running Manager for what it said, and one whose start failed can end before it is asked. */
const failureFrames = new Set<unknown>(["manager-start-failure", "manager-refusal"]);

function readExit(host: ManagerHost, where: ManagerLocation, id: Identity) {
  try {
    const row = host.readRecord(exitFile(where)) as { pid?: unknown; launch?: unknown; birth?: unknown; code?: unknown; stderr?: unknown; failure?: unknown };
    if (row?.launch === id.launch && row.pid === id.pid && row.birth === id.birth &&
        typeof row.code === "number" && Number.isSafeInteger(row.code) && typeof row.stderr === "string" && row.stderr.length <= 902) {
      const failure = Array.isArray(row.failure) ? row.failure.filter((frame): frame is Frame => failureFrames.has((frame as Frame | null)?.kind)) : [];
      return { code: row.code, stderr: row.stderr, failure };
    }
  } catch { /* Missing or unreadable evidence cannot establish an exit code. */ }
  return undefined;
}

export async function assertManagerUserService(): Promise<void> {
  await platformManagerHost.assertAvailable();
}

function readFrame(socket: import("node:net").Socket, ms: number): Promise<Frame> {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("Hosted Manager control timed out")), ms);
    const closed = () => finish(new Error("Hosted Manager control closed"));
    const finish = (error?: Error, frame?: Frame) => {
      clearTimeout(timer);
      socket.off("data", data).off("close", closed).off("error", closed);
      if (error) reject(error); else resolve(frame!);
    };
    const data = (chunk: Buffer) => {
      if (bytes.length + chunk.length > MAX_LINE_BYTES) { finish(new Error("Hosted Manager frame too large")); return; }
      bytes = Buffer.concat([bytes, chunk]);
      const end = bytes.indexOf(10);
      if (end < 0) return;
      try { finish(undefined, JSON.parse(bytes.subarray(0, end).toString("utf8"))); }
      catch { finish(new Error("Invalid hosted Manager control frame")); }
    };
    socket.on("data", data).once("close", closed).once("error", closed);
  });
}

export class ManagerUnit extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  connected = true;
  private readonly watch: ReturnType<typeof setInterval>;
  private requested?: boolean;
  private endingConfirmed = true;

  constructor(private readonly host: ManagerHost, private readonly where: ManagerLocation, private readonly ticket: Ticket, private readonly id: Identity, private readonly relay?: (frame: object) => Promise<Frame>, private readonly ending?: EndingLocation) {
    super();
    this.watch = setInterval(() => {
      try { if (host.alive(id)) return; } catch { return; }
      this.release();
      if (this.requested !== true) this.noteEnding("unexplained", "service-observed-manager-exit");
      const observed = readExit(host, where, id);
      this.exitCode = observed?.code ?? null;
      for (const frame of observed?.failure ?? []) this.emit("message", frame);
      this.emit("exit", this.exitCode, null, observed?.stderr ?? "");
    }, 250).unref();
  }

  get pid(): number { return this.id.pid; }
  get version(): string { return this.ticket.version; }
  get stopEndingConfirmed(): boolean { return this.endingConfirmed; }
  get occurrence(): { unit: string; pid: number; birth: string } { return { unit: this.where.unit, pid: this.id.pid, birth: this.id.birth }; }
  get stdout(): undefined { return undefined; }
  get stderr(): undefined { return undefined; }

  async request(frame: object): Promise<Frame> {
    if (this.relay) return this.relay(frame);
    const socket = await this.host.connect(this.where, this.id);
    try {
      const reply = readFrame(socket, 10_000);
      socket.on("error", () => {});
      socket.write(`${JSON.stringify({ v: 1, nonce: this.ticket.nonce, frame })}\n`);
      return await reply;
    } finally { socket.destroy(); }
  }

  /** A connection that carries one agent's terminal from here on with the run it belongs to, or the Manager's reason for opening none. Nothing means that it has no
   *  such agent for this account. A Manager that doesn't know the request closes the connection, and this rejects. */
  async terminal(request: TerminalRequest): Promise<{ socket: import("node:net").Socket; run: TerminalRun } | { refusal: string } | undefined> {
    const socket = await this.host.connect(this.where, this.id);
    socket.on("error", () => {});
    try {
      const reply = readFrame(socket, 5_000);
      socket.write(`${JSON.stringify({ v: 1, nonce: this.ticket.nonce, frame: { kind: "machine-terminal", ...request } })}\n`);
      const answer = await reply;
      const run = answer.run as Partial<TerminalRun> | undefined;
      if (answer.kind !== "machine-terminal-result" || answer.ok === true && (typeof run?.id !== "string" || typeof run.lifecycleUid !== "string")) throw new Error("Invalid hosted Manager terminal answer");
      if (answer.ok === true) return { socket, run: { id: run!.id!, lifecycleUid: run!.lifecycleUid! } };
      socket.destroy();
      return typeof answer.refusal === "string" ? { refusal: answer.refusal.slice(0, 1500) } : undefined;
    } catch (error) { socket.destroy(); throw error; }
  }

  send(frame: object, callback: (error: Error | null) => void): boolean {
    void this.request(frame).then(reply => { callback(null); this.emit("message", reply); }, error => callback(error));
    return true;
  }

  async stop(requested?: boolean): Promise<boolean> {
    if (!this.host.alive(this.id)) return false;
    if (this.requested !== true) this.requested = requested;
    return (await this.request({ kind: "stop", ...(requested === undefined ? {} : { requested }) })).ok === true;
  }

  async signal(signal: "SIGTERM" | "SIGKILL"): Promise<boolean> {
    if (!this.host.alive(this.id)) return false;
    const invocation = await this.verifyNative();
    if (this.requested === true && (signal === "SIGKILL" || process.platform === "win32")) this.endingConfirmed = this.noteEnding("requested", "forced-service-stop");
    await this.host.signal(this.where, signal, this.id, invocation, this.ticket);
    return true;
  }

  async stopUnit(expectedInvocation?: string, requested?: boolean): Promise<void> {
    if (!this.host.alive(this.id)) return;
    const invocation = await this.verifyNative();
    if (expectedInvocation && invocation !== expectedInvocation) throw new Error("The hosted Manager invocation changed before stop");
    if (process.platform === "win32" || requested === true) {
      try { await this.stop(requested); }
      catch (error) { if (process.platform === "win32" && this.host.alive(this.id)) throw error; }
    }
    await this.host.stop(this.where, this.id, invocation, this.ticket, requested === true ? () => {
      if (this.host.alive(this.id)) this.endingConfirmed = this.noteEnding("requested", "forced-service-stop");
    } : undefined);
    if (this.host.alive(this.id)) throw new Error("The hosted Manager unit did not confirm exit");
    if (!this.endingConfirmed) throw new Error("the Manager ended, but a seat ending could not be saved and the agent may start again after a computer restart");
  }

  /** Stop this Manager because a person stopped the service. One that is still running after `graceMs`, or whose ordinary stop failed,
   *  is ended through its system. Each step first has the system confirm that this is the recorded Manager; one it does not confirm is
   *  left alone, and this rejects. It settles only when nothing it started is still working on the Manager. */
  async stopOrEnd(graceMs: number): Promise<void> {
    this.requested = true;
    let forced: Promise<unknown> | undefined;
    const timer = setTimeout(() => { forced = this.signal("SIGKILL").catch(() => undefined); }, graceMs);
    const failure = await this.stopUnit(undefined, true).then(() => undefined, (error: unknown) => ({ error }));
    clearTimeout(timer);
    await forced;
    if (failure && await this.signal("SIGKILL")) {
      for (let attempt = 0; attempt < 50 && this.host.alive(this.id); attempt++) await pause(100);
      if (this.host.alive(this.id)) throw failure.error;
    }
    if (!this.endingConfirmed) throw new Error("the Manager ended, but a seat ending could not be saved and the agent may start again after a computer restart");
  }

  private noteEnding(end: "requested" | "unexplained", cause: string): boolean {
    if (!this.ending) return true;
    try {
      const { root, space } = this.ending;
      const boot = bootIdentity();
      if (!boot) return false;
      return recordObservedManagerEnd({
        recordsDir: dirname(seatRecordPath(root, space, "agent")), endingsDir: join(root, ".cotal", "seat-endings", spaceSegment(space)),
        boot, host: managerMachineId(), manager: { pid: this.id.pid, start: this.id.birth },
      }, end, cause, Date.now());
    } catch { return false; }
  }

  async observations(): Promise<Frame[]> {
    const reply = await this.request({ kind: "hello" });
    if (reply.v !== 1 || reply.version !== this.version || reply.launch !== this.id.launch || !Array.isArray(reply.observations)) throw new Error("The hosted Manager did not confirm its generation");
    return reply.observations as Frame[];
  }

  /** Whether this Manager takes a hold or a stop from the service. On Linux it refuses both without a verified binding to it. */
  async takesChanges(): Promise<boolean> {
    return process.platform !== "linux" || (await this.observations()).some(frame => frame.kind === "manager-supervisor" && frame.state === "pinned");
  }

  verifyNative(): Promise<string> { return this.host.verify(this.where, this.id, this.ticket); }

  async withdrawalTarget(): Promise<ManagerInvocation | undefined> {
    const invocation = await this.verifyNative();
    if (!this.ticket.binding) return;
    if (this.id.invocation !== invocation) throw new Error("The hosted Manager invocation changed");
    return { unit: this.where.unit, invocation, launch: this.id.launch, binding: this.ticket.binding };
  }

  async readyInstance(): Promise<string> {
    const deadline = Date.now() + 15_000;
    do {
      const ready = (await this.observations()).find(frame => frame.kind === "manager-ready");
      if (typeof ready?.instanceId === "string") return ready.instanceId;
      if (!this.connected) break;
      await pause(250);
    } while (Date.now() < deadline);
    throw new Error("The hosted Manager did not confirm its original instance");
  }

  release(): void { this.connected = false; clearInterval(this.watch); }
}

export function recordedManagerInvocation(home: string, space: string, paths: DaemonPaths, host = platformManagerHost): ManagerInvocation | undefined {
  const where = host.location(home, space, paths);
  if (!existsSync(where.file) || !existsSync(where.identity)) return;
  const ticket = readTicket(host, where.file);
  const id = readIdentity(host, where.identity, ticket);
  if (!ticket.binding || !id.invocation) return;
  return { unit: host.location(home, space, paths, ticket).unit, launch: id.launch, invocation: id.invocation, binding: ticket.binding };
}

export async function findManagerUnit(home: string, space: string, paths: DaemonPaths, reap = true, host = platformManagerHost, control?: ManagerControl): Promise<ManagerUnit | undefined> {
  let where = host.location(home, space, paths);
  if (!lstatSync(where.file, { throwIfNoEntry: false })) return;
  const ticket = readTicket(host, where.file);
  where = host.location(home, space, paths, ticket);
  const deadline = Date.now() + 10_000;
  do {
    if (lstatSync(where.identity, { throwIfNoEntry: false })) {
      const id = readIdentity(host, where.identity, ticket);
      if (host.alive(id)) return new ManagerUnit(host, where, ticket, id, control && (frame => control(space, id.launch, frame)), { root: daemonManagerRoot(space, home), space });
    }
    if (await host.inactive(where, ticket)) {
      // Recheck identity after the native lookup; the launch may have reported in the meantime.
      if (existsSync(where.identity) && host.alive(readIdentity(host, where.identity, ticket))) continue;
      if (!reap) return;
      const cleanup = host.reap(where, ticket);
      if (cleanup) await cleanup;
      rmSync(exitFile(where), { force: true });
      rmSync(where.identity, { force: true });
      rmSync(where.file);
      return;
    }
    await pause(100);
  } while (Date.now() < deadline);
  throw new Error("The hosted Manager unit could not be verified; its registration was kept");
}

export async function launchManagerUnit(home: string, space: string, paths: DaemonPaths, version: string, node: string, args: string[], root: string, env: NodeJS.ProcessEnv, binding?: ManagerBinding, host = platformManagerHost, control?: ManagerControl): Promise<ManagerUnit> {
  const ticket: Ticket = { v: 1, nonce: randomBytes(32).toString("hex"), version, binding };
  const where = host.location(home, space, paths, ticket);
  const launch = { node, args, root, env };
  ticket.native = await host.prepareLaunch(where, launch);
  if (lstatSync(where.file, { throwIfNoEntry: false })) throw new Error("A hosted Manager unit record is already present");
  writeSecretFileCreateOnly(where.file, JSON.stringify(ticket));
  await host.launch(where, launch, ticket);
  const deadline = performance.now() + managerIdentityWaitMs;
  do {
    if (existsSync(where.identity)) {
      const id = readIdentity(host, where.identity, ticket);
      try { await host.verify(where, id, ticket); }
      catch (error) { if (host.alive(id)) throw error; }
      return new ManagerUnit(host, where, ticket, id, control && (frame => control(space, id.launch, frame)), { root, space });
    }
    if (process.platform === "win32") {
      const failure = `${where.file}.failure`;
      const info = lstatSync(failure, { throwIfNoEntry: false });
      if (info?.isFile() && info.size <= 4096) throw new Error(`Windows Manager task: ${readFileSync(failure, "utf8")}`);
    }
    await pause(50);
  } while (performance.now() < deadline);
  throw new ManagerUnitIdentityTimeout();
}

export function relayManagerControl(home: string, paths: DaemonPaths): ManagerControl {
  return async (space, launch, frame) => {
    const host = platformManagerHost;
    const ticket = readTicket(host, host.location(home, space, paths).file);
    const where = host.location(home, space, paths, ticket);
    const id = readIdentity(host, where.identity, ticket);
    if (id.launch !== launch) throw new Error("The hosted Manager changed before the control request");
    const unit = new ManagerUnit(host, where, ticket, id);
    unit.release();
    await unit.verifyNative();
    return unit.request(frame);
  };
}

/** `pins` name the daemon service and invocation the unit was launched under. On Linux, without them,
 *  the unit refuses every state-changing frame; with pins the service manager does not confirm, it
 *  does not serve. */
export async function serveManagerUnit(home: string, space: string, paths: DaemonPaths, version: string, unit: string, host = platformManagerHost, pins?: SupervisorPins) {
  const ticket = readTicket(host, host.location(home, space, paths).file);
  const where = host.location(home, space, paths, ticket);
  const birth = processBirth(process.pid);
  if (ticket.version !== version || where.unit !== unit || !birth) throw new Error("Cannot verify the hosted Manager unit's generation");
  if (existsSync(where.identity)) throw new Error("A hosted Manager already owns this control socket");
  const native = await host.ownIdentity(where, ticket);
  const observations = new Map<string, object>();
  const pending = new Map<unknown, import("node:net").Socket>();
  const sockets = new Set<import("node:net").Socket>();
  let receive: ((frame: unknown) => void) | undefined;
  let openTerminal: OpenTerminal | undefined;
  const terminals = new Set<import("node:net").Socket>();
  let parent: Pick<Identity, "pid" | "birth"> | undefined;
  // On Linux a state-changing frame needs both the lifetime-record check and the supervisor systemd attests; reads keep the record check.
  const attested = process.platform === "linux";
  const gate = supervisorGate(host, paths.state === home ? home : undefined, attested ? pins : undefined);
  const openedAt = new Map<import("node:net").Socket, ReturnType<typeof gate.opened>>();
  // Visible to the daemon through hello: a unit with no binding serves reads and refuses every state change.
  if (attested) void gate.unpinned.then(reason => {
    observations.set("manager-supervisor", reason ? { kind: "manager-supervisor", state: "unpinned", reason } : { kind: "manager-supervisor", state: "pinned" });
  });
  const answer = (socket: import("node:net").Socket, frame: object) => socket.end(`${JSON.stringify(frame)}\n`);
  const closeListener = await host.listen(where, (socket, readPeer) => {
    if (sockets.size >= 64) { socket.destroy(); return; }
    sockets.add(socket);
    const opened = gate.opened();
    openedAt.set(socket, opened);
    socket.once("close", () => { sockets.delete(socket); openedAt.delete(socket); });
    socket.on("error", () => {});
    void (async () => {
      const peer = readPeer();
      if (!peer) return socket.destroy();
      const request = await readFrame(socket, 1000);
      if (request?.v !== 1 || request.nonce !== ticket.nonce || !request.frame || typeof request.frame !== "object") return socket.destroy();
      // Only the frames the daemon sends are decoded; anything else, an internal notice included, ends here.
      const frame = decodeExternalFrame(request.frame as Frame);
      if (!frame) return socket.destroy();
      // The peer occurrence this frame is decided for: its pid and the start token the listener read when
      // it accepted the socket. Reads keep their contract and fall back to a token read now; a guarded
      // Linux decision needs the token from acceptance, and without one it is refused.
      const occurrence = peer.birth ?? processBirth(peer.pid);
      const recordNames = (): { pid: number; start: string } | undefined => {
        const owner = readLifetimeRecord(paths.lock);
        return occurrence && owner?.start && peer.pid === owner.pid && owner.start === occurrence && (peer.birth === undefined || peer.birth === occurrence) && processBirth(peer.pid) === occurrence
          ? { pid: owner.pid, start: owner.start } : undefined;
      };
      const owner = recordNames();
      const daemon = owner !== undefined;
      if (!daemon && frame.kind !== "machine-agents" && frame.kind !== "machine-terminal" && !(process.platform === "win32" && frame.kind === "stop")) return socket.destroy();
      // Whether the frame can still be carried out: its connection is open and, for a forwarded frame, its attempt is new.
      const admissible = () => !socket.destroyed && (frame.kind === "hello" || frame.kind === "stop" || (frame.kind === "machine-terminal" ? openTerminal !== undefined : receive !== undefined && !pending.has(frame.attemptId)));
      const deliver = () => {
        if (frame.kind === "hello") return answer(socket, { v: 1, version, launch: launchId(ticket), observations: [...observations.values()] });
        if (frame.kind === "stop") {
          // While the Manager still starts, nothing listens for a stop yet. The system's own signal would end the process then, so this does too.
          const stop = () => {
            clearTimeout(late);
            socket.off("close", stop);
            if (!receive) process.exit(0);
            receive({ kind: "manager-unit-stop", requested: typeof frame.requested === "boolean" ? frame.requested : undefined });
          };
          // Whoever asked closes the connection once it has the answer. One that keeps it open cannot hold up the stop. Whichever comes first stops it, once.
          const late = setTimeout(stop, 1000);
          socket.once("close", stop);
          answer(socket, { ok: true });
          return;
        }
        if (frame.kind === "machine-terminal") {
          // The connection now belongs to the terminal. It is no request any more, and outlives a change of the supervisor.
          sockets.delete(socket);
          openedAt.delete(socket);
          terminals.add(socket);
          socket.once("close", () => terminals.delete(socket));
          openTerminal!({ instance: frame.instance as string, agent: frame.agent as string, lifecycle: frame.lifecycle as string | undefined }, socket);
          return;
        }
        const attemptId = frame.attemptId as string;
        pending.set(attemptId, socket);
        socket.once("close", () => { if (pending.get(attemptId) === socket) pending.delete(attemptId); });
        receive!(frame);
      };
      if (attested && guardedFrame(frame)) {
        if (!peer.birth) return socket.destroy();
        const decision = await gate.admit({ pid: peer.pid, birth: occurrence }, opened, {
          // The lifetime evidence is read again after the attestation read: it must still name this same occurrence.
          admissible: () => admissible() && recordNames() !== undefined,
          run: (changed) => {
            if (changed) {
              // Connections accepted under the previous supervisor, and any frame they still hold, end here.
              for (const [other, at] of openedAt) if (other !== socket && gate.stale(at)) other.destroy();
              // The notice goes to the Manager's receiver; a frame decided before the receiver is installed
              // (a `stop`, the only guarded frame that needs none) changes the binding without one.
              receive?.({ kind: "machine-supervisor-changed" });
            }
            deliver();
          },
        });
        if (!decision.accepted) socket.destroy();
        return;
      }
      if (!admissible()) return socket.destroy();
      if (!attested && owner) {
        if (parent && (parent.pid !== owner.pid || parent.birth !== owner.start)) receive?.({ kind: "machine-supervisor-changed" });
        parent = { pid: owner.pid, birth: owner.start };
      }
      deliver();
    })().catch(() => socket.destroy());
  });
  const identity = { ...native, pid: process.pid, birth, launch: launchId(ticket) };
  writeSecretFileCreateOnly(where.identity, JSON.stringify(identity));
  const startup = new ManagerStartProgress();
  const flushLog = logManagerUnit(process.cwd(), line => {
    if (startup.line(line)) observations.set("manager-startup-line", { kind: "manager-startup-line", line });
  });
  process.once("exit", (code) => {
    // A Manager that became ready got over what it was refused before, so its end has another cause.
    const failure = (observations.has("manager-ready") ? [] : [...observations.values()] as Frame[]).filter(frame => failureFrames.has(frame.kind))
      .map(frame => typeof frame.reason === "string" ? { ...frame, reason: safeDiagnostic(frame.reason).slice(0, 1500) } : frame);
    try { writeSecretFileCreateOnly(exitFile(where), JSON.stringify({ pid: identity.pid, birth, launch: identity.launch, code, stderr: flushLog(), failure })); }
    catch { /* Exit diagnostics cannot affect the Manager's exit. */ }
  });
  return {
    withdrawalTarget: (): ManagerInvocation | undefined => ticket.binding && native.invocation ? { unit, invocation: native.invocation, launch: launchId(ticket), binding: ticket.binding } : undefined,
    send(frame: object) {
      const { attemptId, kind } = frame as Frame;
      if (kind === "manager-ready") startup.seal();
      const socket = pending.get(attemptId);
      if (socket) { pending.delete(attemptId); answer(socket, frame); }
      else if (typeof kind === "string" && kind.startsWith("manager-")) observations.set(kind, frame);
    },
    receive(handler: (frame: unknown) => void) { receive = handler; },
    terminals(handler: OpenTerminal) { openTerminal = handler; },
    close() { for (const socket of [...sockets, ...terminals]) socket.destroy(); closeListener(); },
  };
}
