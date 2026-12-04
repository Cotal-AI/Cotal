import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmodSync, existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { localPeerCredentials } from "@cotal-ai/seat";
import { spaceSegment } from "@cotal-ai/workspace";
import { assertSocketPathFits, checkDir, checkSocket, daemonUserServiceEnv, MAX_LINE_BYTES, type DaemonPaths } from "./endpoint.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";
import type { ManagerBinding, ManagerInvocation } from "./manager-withdrawal.js";

const exec = promisify(execFile);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const unavailable = "Linux hosted Managers require systemd-run and a running systemd user manager";
export const managerStartBudgetMs = 90_000;
export class ManagerUnitIdentityTimeout extends Error {
  constructor() { super("The hosted Manager unit did not publish its process identity"); }
}
type Ticket = { v: 1; nonce: string; version: string; binding?: ManagerBinding };
type Identity = { pid: number; birth: string; launch: string; invocation?: string };
type Frame = Record<string, unknown>;
export type ManagerChild = ChildProcess | ManagerUnit;

function locations(home: string, space: string, paths: DaemonPaths, ticket?: Ticket) {
  const file = join(home, "daemon", spaceSegment(space), "manager-unit.json");
  const tag = createHash("sha256").update(JSON.stringify([home, space])).digest("hex").slice(0, 20);
  const socket = join(paths.dir!, `m-${tag}.sock`);
  assertSocketPathFits(socket);
  return { file, identity: `${file}.pid`, socket, unit: `cotal-manager-${tag}-${ticket?.nonce.slice(0, 12)}.service` };
}

function privateRecord(file: string): unknown {
  checkDir(dirname(file));
  const st = lstatSync(file);
  if (!st.isFile() || st.uid !== process.geteuid!() || (st.mode & 0o077) !== 0 || st.size > 4096) throw new Error("Unsafe hosted Manager unit record");
  return JSON.parse(readFileSync(file, "utf8"));
}

function readTicket(file: string): Ticket {
  const ticket = privateRecord(file) as Ticket;
  if (ticket?.v !== 1 || !/^[a-f0-9]{64}$/.test(ticket.nonce) || typeof ticket.version !== "string") throw new Error("Invalid hosted Manager unit record");
  return ticket;
}

function readIdentity(file: string, ticket: Ticket): Identity {
  const id = privateRecord(file) as Identity;
  if (!Number.isSafeInteger(id?.pid) || id.pid <= 0 || typeof id.birth !== "string" || !id.birth || id.launch !== launchId(ticket)) throw new Error("Invalid hosted Manager process identity");
  return id;
}

const launchId = (ticket: Ticket) => createHash("sha256").update(ticket.nonce).digest("hex");

function processGroup(pid: number): string | undefined {
  return /^0::(\/[^\r\n]*)\n?$/.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
}

export async function assertManagerUserService(): Promise<void> {
  await native("systemctl", ["show-environment"]);
}

async function native(command: string, args: string[], env = daemonUserServiceEnv(), timeout = 8000): Promise<string> {
  try { return (await exec(command, ["--user", "--no-ask-password", ...args], { env, timeout, maxBuffer: 16_384 })).stdout.trim(); }
  catch (error) {
    const text = (error as { stdout?: string }).stdout?.trim();
    if (command === "systemctl" && args[0] === "show" && text && /^LoadState=not-found$/m.test(text) && /^ActiveState=inactive$/m.test(text)) return text;
    throw new Error(unavailable);
  }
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

function alive(id: Identity): boolean {
  const birth = processBirth(id.pid);
  if (birth) {
    if (birth !== id.birth) return false;
    try { return !/^\S+ \(.+\) [ZX] /s.test(readFileSync(`/proc/${id.pid}/stat`, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  try { process.kill(id.pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  throw new Error("Could not verify hosted Manager process lifetime");
}

export class ManagerUnit extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  connected = true;
  private readonly watch: ReturnType<typeof setInterval>;

  constructor(private readonly where: ReturnType<typeof locations>, private readonly ticket: Ticket, private readonly id: Identity) {
    super();
    this.watch = setInterval(() => {
      try { if (alive(id)) return; } catch { return; }
      this.release();
      this.exitCode = 1;
      this.emit("exit", this.exitCode, null);
    }, 250).unref();
  }

  get pid(): number { return this.id.pid; }
  get version(): string { return this.ticket.version; }
  get stdout(): undefined { return undefined; }
  get stderr(): undefined { return undefined; }

  async request(frame: object): Promise<Frame> {
    checkDir(dirname(this.where.socket));
    checkSocket(this.where.socket);
    const socket = connect(this.where.socket);
    const timeout = setTimeout(() => socket.destroy(), 1000);
    try {
      await Promise.race([once(socket, "connect"), once(socket, "close").then(() => { throw new Error("Hosted Manager control did not connect"); })]);
      clearTimeout(timeout);
      const peer = localPeerCredentials(socket);
      if (peer.uid !== process.geteuid!() || peer.pid !== this.pid || !alive(this.id)) throw new Error("Hosted Manager socket does not match its process record");
      const reply = readFrame(socket, 10_000);
      socket.on("error", () => {});
      socket.write(`${JSON.stringify({ v: 1, nonce: this.ticket.nonce, frame })}\n`);
      return await reply;
    } finally { clearTimeout(timeout); socket.destroy(); }
  }

  send(frame: object, callback: (error: Error | null) => void): boolean {
    void this.request(frame).then(reply => { callback(null); this.emit("message", reply); }, error => callback(error));
    return true;
  }

  async stop(): Promise<void> {
    if (!alive(this.id)) return;
    await this.request({ kind: "stop" });
  }

  async signal(signal: "SIGTERM" | "SIGKILL"): Promise<void> {
    if (!alive(this.id)) return;
    await this.verifyNative();
    await native("systemctl", ["kill", "--kill-whom=main", `--signal=${signal}`, this.where.unit]);
  }

  async stopUnit(expectedInvocation?: string): Promise<void> {
    if (!alive(this.id)) return;
    const invocation = await this.verifyNative();
    if (expectedInvocation && invocation !== expectedInvocation) throw new Error("The hosted Manager invocation changed before stop");
    await native("systemctl", ["stop", this.where.unit], undefined, 90_000);
    if (alive(this.id)) throw new Error("The hosted Manager unit did not confirm exit");
  }

  async observations(): Promise<Frame[]> {
    const reply = await this.request({ kind: "hello" });
    if (reply.v !== 1 || reply.version !== this.version || reply.launch !== this.id.launch || !Array.isArray(reply.observations)) throw new Error("The hosted Manager did not confirm its generation");
    return reply.observations as Frame[];
  }

  async verifyNative(): Promise<string> {
    const state = await native("systemctl", ["show", "--property=MainPID,ControlGroup,Transient,InvocationID", this.where.unit]);
    const properties = new Map(state.split("\n").map(row => { const at = row.indexOf("="); return [row.slice(0, at), row.slice(at + 1)]; }));
    const group = properties.get("ControlGroup");
    if (!group || properties.get("Transient") !== "yes" || properties.get("MainPID") !== String(this.pid) || !alive(this.id) || processGroup(this.pid) !== group)
      throw new Error("systemd did not confirm the hosted Manager unit's process and cgroup");
    const invocation = properties.get("InvocationID");
    if (!invocation || !/^[a-f0-9]{32}$/.test(invocation) || /^0+$/.test(invocation)) throw new Error("systemd did not confirm the hosted Manager invocation");
    return invocation;
  }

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

export function recordedManagerInvocation(home: string, space: string, paths: DaemonPaths): ManagerInvocation | undefined {
  const where = locations(home, space, paths);
  if (!existsSync(where.file) || !existsSync(where.identity)) return;
  const ticket = readTicket(where.file);
  const id = readIdentity(where.identity, ticket);
  if (!ticket.binding || !id.invocation) return;
  return { unit: locations(home, space, paths, ticket).unit, launch: id.launch, invocation: id.invocation, binding: ticket.binding };
}

export async function findManagerUnit(home: string, space: string, paths: DaemonPaths, reap = true): Promise<ManagerUnit | undefined> {
  let where = locations(home, space, paths);
  if (!lstatSync(where.file, { throwIfNoEntry: false })) return;
  const ticket = readTicket(where.file);
  where = locations(home, space, paths, ticket);
  const deadline = Date.now() + 10_000;
  do {
    if (lstatSync(where.identity, { throwIfNoEntry: false })) {
      const id = readIdentity(where.identity, ticket);
      if (alive(id)) return new ManagerUnit(where, ticket, id);
    }
    const state = await native("systemctl", ["show", "--property=LoadState,ActiveState", where.unit]);
    if (/^ActiveState=(inactive|failed)$/m.test(state)) {
      // Recheck identity after the native lookup; the launch may have reported in the meantime.
      if (existsSync(where.identity) && alive(readIdentity(where.identity, ticket))) continue;
      if (!reap) return;
      if (existsSync(where.socket)) { checkSocket(where.socket); rmSync(where.socket); }
      rmSync(where.identity, { force: true });
      rmSync(where.file);
      return;
    }
    await pause(100);
  } while (Date.now() < deadline);
  throw new Error("The hosted Manager unit could not be verified; its registration was kept");
}

export async function launchManagerUnit(home: string, space: string, paths: DaemonPaths, version: string, node: string, args: string[], root: string, env: NodeJS.ProcessEnv, binding?: ManagerBinding): Promise<ManagerUnit> {
  if (!processGroup(process.pid)) throw new Error("Independent hosted Managers require unified cgroup v2");
  await assertManagerUserService();
  const ticket: Ticket = { v: 1, nonce: randomBytes(32).toString("hex"), version, binding };
  const where = locations(home, space, paths, ticket);
  if (lstatSync(where.file, { throwIfNoEntry: false })) throw new Error("A hosted Manager unit record is already present");
  writeSecretFileAtomic(where.file, JSON.stringify(ticket));
  const entries = Object.entries(env).filter(([key, value]) => value !== undefined && /^(HOME|USER|LOGNAME|PATH|LANG|LC_\w+|TMPDIR|XDG_\w+|COTAL_\w+|DO_NOT_TRACK|NO_COLOR|\w*_PROXY|NODE_EXTRA_CA_CERTS)$/.test(key));
  const childEnv = { ...daemonUserServiceEnv(), ...Object.fromEntries(entries) };
  await native("systemd-run", ["--quiet", "--collect", "--service-type=exec", `--unit=${where.unit}`, `--working-directory=${root}`,
    ...entries.map(([key]) => `--setenv=${key}`), "--", ...[node, ...args, "--supervised-linux-manager", where.unit].map(value => value.replaceAll("$", "$$$$"))], childEnv);
  const deadline = Date.now() + managerStartBudgetMs;
  do {
    if (existsSync(where.identity)) {
      const child = new ManagerUnit(where, ticket, readIdentity(where.identity, ticket));
      try { await child.verifyNative(); return child; }
      catch (error) { child.release(); throw error; }
    }
    await pause(50);
  } while (Date.now() < deadline);
  throw new ManagerUnitIdentityTimeout();
}

export async function serveManagerUnit(home: string, space: string, paths: DaemonPaths, version: string, unit: string) {
  const where = locations(home, space, paths);
  const ticket = readTicket(where.file);
  const birth = processBirth(process.pid);
  if (ticket.version !== version || locations(home, space, paths, ticket).unit !== unit || !birth) throw new Error("Cannot verify the hosted Manager unit's generation");
  if (existsSync(where.identity) || existsSync(where.socket)) throw new Error("A hosted Manager already owns this control socket");
  const observations = new Map<string, object>();
  const pending = new Map<unknown, import("node:net").Socket>();
  const sockets = new Set<import("node:net").Socket>();
  let receive: ((frame: unknown) => void) | undefined;
  let parent: Pick<Identity, "pid" | "birth"> | undefined;
  const answer = (socket: import("node:net").Socket, frame: object) => socket.end(`${JSON.stringify(frame)}\n`);
  const server = createServer(socket => {
    if (sockets.size >= 64) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    void (async () => {
      const peer = localPeerCredentials(socket);
      if (peer.uid !== process.geteuid!()) return socket.destroy();
      const request = await readFrame(socket, 1000);
      if (request?.v !== 1 || request.nonce !== ticket.nonce || !request.frame || typeof request.frame !== "object") return socket.destroy();
      const frame = request.frame as Frame;
      const owner = readLifetimeRecord(paths.lock);
      const daemon = peer.pid === owner?.pid && owner.start && processBirth(peer.pid) === owner.start;
      if (!daemon && frame.kind !== "machine-agents") return socket.destroy();
      if (daemon && owner?.start) {
        if (parent && (parent.pid !== owner.pid || parent.birth !== owner.start)) receive?.({ kind: "machine-supervisor-changed" });
        parent = { pid: owner.pid, birth: owner.start };
      }
      if (frame.kind === "hello") return answer(socket, { v: 1, version, launch: launchId(ticket), observations: [...observations.values()] });
      if (frame.kind === "stop") { answer(socket, { ok: true }); setImmediate(() => process.emit("SIGTERM", "SIGTERM")); return; }
      if (!receive || typeof frame.attemptId !== "string" || pending.has(frame.attemptId)) return socket.destroy();
      pending.set(frame.attemptId, socket);
      socket.once("close", () => { if (pending.get(frame.attemptId) === socket) pending.delete(frame.attemptId); });
      receive(frame);
    })().catch(() => socket.destroy());
  });
  server.listen(where.socket);
  await once(server, "listening");
  chmodSync(where.socket, 0o600);
  server.unref();
  writeSecretFileAtomic(where.identity, JSON.stringify({ pid: process.pid, birth, launch: launchId(ticket), invocation: process.env.INVOCATION_ID }));
  return {
    withdrawalTarget: (): ManagerInvocation | undefined => ticket.binding && process.env.INVOCATION_ID ? { unit, invocation: process.env.INVOCATION_ID, launch: launchId(ticket), binding: ticket.binding } : undefined,
    send(frame: object) {
      const { attemptId, kind } = frame as Frame;
      const socket = pending.get(attemptId);
      if (socket) { pending.delete(attemptId); answer(socket, frame); }
      else if (typeof kind === "string" && kind.startsWith("manager-")) observations.set(kind, frame);
    },
    receive(handler: (frame: unknown) => void) { receive = handler; },
    close() { for (const socket of sockets) socket.destroy(); server.close(); },
  };
}
