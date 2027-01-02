import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { windowsUserSid } from "@cotal-ai/seat";
import { spaceSegment, win32ProcessBinding } from "@cotal-ai/workspace";
import { writeSecretFileCreateOnly } from "@cotal-ai/core";
import { checkDir } from "./endpoint.js";
import { processBirth } from "./lifetime.js";
import { renderWindowsUpdateTask } from "./update-windows.js";
import { WINDOWS_TASK_NO_LIMIT } from "./update-handoff-limit.js";
import { deleteManagerTask, managerTask, registerManagerTask, type ManagerTask } from "./manager-host-win32-task.js";
import { listenManagerPipe, openManagerPipe } from "./manager-host-win32-pipe.js";
import type { ManagerHost, ManagerIdentity, ManagerLaunch, ManagerLocation, ManagerTicket } from "./manager-host.js";

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const sourcePath = (where: ManagerLocation) => `${where.file}.xml`;
type HostLaunch = ManagerLaunch & { task: ManagerTask; sha256: string };
type ProcessIdentity = { pid: number; birth: string };
type Custodian = ProcessIdentity & { session: number };

export function windowsManagerLaunch(where: ManagerLocation, ticket: ManagerTicket): HostLaunch {
  const native = ticket.native as HostLaunch;
  if (!native?.task || native.task.name !== where.unit || !Array.isArray(native.task.argv) || native.task.argv.length !== 4 ||
      !native.task.argv.every(arg => typeof arg === "string") || native.task.argv[2] !== where.file || native.task.argv[3] !== where.unit ||
      typeof native.task.cwd !== "string" || !isAbsolute(native.task.cwd) || typeof native.node !== "string" || native.task.argv[0] !== native.node ||
      typeof native.root !== "string" || !isAbsolute(native.root) || !Array.isArray(native.args) || !native.args.every(arg => typeof arg === "string") ||
      !native.env || Object.values(native.env).some(value => typeof value !== "string") || !/^[a-f0-9]{64}$/.test(native.sha256))
    throw new Error("Invalid Windows Manager launch receipt");
  return native;
}

export function readWindowsManagerRecord(file: string): unknown {
  checkDir(dirname(file));
  const info = lstatSync(file);
  const acl = win32ProcessBinding().securityInfo(file);
  const own = windowsUserSid();
  const trusted = [own, "S-1-5-18", "S-1-5-32-544"];
  if (!info.isFile() || acl.reparse || info.size > 64 * 1024 || !trusted.includes(acl.owner) ||
      !acl.dacl || acl.dacl.some(ace => ace.type !== 1 && (ace.type !== 0 || (ace.mask !== 0 && !trusted.includes(ace.sid)))))
    throw new Error("Unsafe Windows Manager record");
  return JSON.parse(readFileSync(file, "utf8"));
}

function custodian(value: unknown): Custodian {
  const row = value as Custodian;
  if (!Number.isSafeInteger(row?.pid) || row.pid <= 0 || !/^\d+$/.test(row?.birth) || !Number.isSafeInteger(row.session) || row.session <= 0) throw new Error("Invalid Manager custodian identity");
  return row;
}

function pinManagerProcess(id: ProcessIdentity) {
  const native = win32ProcessBinding();
  const pin = native.pinProcess(id.pid);
  if (pin.token === id.birth && !pin.exited()) return pin;
  pin.close();
  throw new Error("The hosted Manager process identity changed");
}

export async function custodianRequest(where: ManagerLocation, id: ManagerIdentity, ticket: ManagerTicket, kind: "verify" | "drain"): Promise<Record<string, unknown>> {
  const host = custodian(id.native);
  const pin = pinManagerProcess(host);
  try {
    const socket = await openManagerPipe(`${where.socket}-job`, host);
    try {
      const reply = readManagerFrame(socket, kind === "drain" ? 90_000 : 5000);
      socket.write(`${JSON.stringify({ nonce: ticket.nonce, kind, pid: id.pid, birth: id.birth })}\n`);
      const observed = await reply;
      if (observed.ok !== true) throw new Error("The owned Manager job did not confirm the requested operation");
      return observed;
    } finally { socket.destroy(); }
  } finally { pin.close(); }
}

export function readManagerFrame(socket: import("node:net").Socket, ms: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = "";
    socket.setEncoding("utf8");
    const timer = setTimeout(() => finish(new Error("Manager job reply timed out")), ms);
    const closed = () => finish(new Error("Manager job pipe closed"));
    const finish = (error?: Error, row?: Record<string, unknown>) => {
      clearTimeout(timer);
      socket.off("data", read).off("close", closed);
      if (error) reject(error); else resolve(row!);
    };
    const read = (chunk: string) => {
      data += chunk;
      if (data.length > 4096) { finish(new Error("Manager job frame is too large")); return; }
      const end = data.indexOf("\n");
      if (end < 0) return;
      try { finish(undefined, JSON.parse(data.slice(0, end))); }
      catch { finish(new Error("Invalid Manager job frame")); }
    };
    socket.on("error", closed).on("close", closed).on("data", read);
  });
}

export const windowsManagerHost: ManagerHost = {
  location(home, space, paths, ticket) {
    const file = join(home, "daemon", spaceSegment(space), "manager-task.json");
    const tag = digest(JSON.stringify([paths.socket, home, space])).slice(0, 20);
    const unit = `cotal-manager-${tag}-${ticket?.nonce.slice(0, 32)}`;
    return { file, identity: `${file}.pid`, unit, socket: `${paths.socket}-${unit}` };
  },
  readRecord: readWindowsManagerRecord,
  async assertAvailable() { win32ProcessBinding(); windowsUserSid(); },
  async prepareLaunch(where, launch) {
    const home = dirname(dirname(dirname(where.file)));
    const entry = launch.args.find(arg => isAbsolute(arg));
    if (!entry) throw new Error("Missing retained Manager entry");
    const action = join(dirname(entry), ...(entry.endsWith(".mjs") ? ["runtime", "dist"] : []), "daemon", "manager-custodian-start-win32.js");
    const task = { name: where.unit, argv: [launch.node, action, where.file, where.unit], cwd: home };
    const bytes = renderWindowsUpdateTask(windowsUserSid(), task.argv, task.cwd, WINDOWS_TASK_NO_LIMIT);
    const env = Object.fromEntries(Object.entries(launch.env).filter(([key, value]) => value !== undefined && /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|COTAL_\w+|DO_NOT_TRACK|NO_COLOR|\w*_PROXY|NODE_EXTRA_CA_CERTS)$/i.test(key)));
    return { ...launch, env, task, sha256: digest(bytes) } satisfies HostLaunch;
  },
  async launch(where, _launch, ticket) {
    const launch = windowsManagerLaunch(where, ticket);
    if (await managerTask(launch.task, "inspect")) throw new Error("The Windows Manager task name is already in use");
    rmSync(`${where.file}.failure`, { force: true });
    rmSync(`${where.file}.startup.log`, { force: true });
    const bytes = renderWindowsUpdateTask(windowsUserSid(), launch.task.argv, launch.task.cwd, WINDOWS_TASK_NO_LIMIT);
    if (digest(bytes) !== launch.sha256) throw new Error("The Manager task source does not match the launch receipt");
    writeSecretFileCreateOnly(sourcePath(where), bytes);
    await registerManagerTask(launch.task, sourcePath(where));
  },
  alive(id) { return processBirth(id.pid) === id.birth; },
  async inactive(where, ticket) { return !(await managerTask(windowsManagerLaunch(where, ticket).task, "inspect"))?.length; },
  async reap(where, ticket) {
    const { task, sha256 } = windowsManagerLaunch(where, ticket);
    const source = lstatSync(sourcePath(where), { throwIfNoEntry: false });
    if (source && (!source.isFile() || source.size > 64 * 1024 || digest(readFileSync(sourcePath(where))) !== sha256))
      throw new Error("The Manager task source changed before cleanup");
    if (!source && await managerTask(task, "inspect")) throw new Error("The Manager task source is missing");
    await deleteManagerTask(task);
    rmSync(sourcePath(where), { force: true });
    rmSync(`${where.file}.failure`, { force: true });
    rmSync(`${where.file}.startup.log`, { force: true });
  },
  async verify(where, id, ticket) {
    const { task, sha256 } = windowsManagerLaunch(where, ticket);
    if (digest(readFileSync(sourcePath(where))) !== sha256) throw new Error("The Manager task source changed");
    const host = custodian(id.native);
    const pin = pinManagerProcess(id);
    try {
      const instances = await managerTask(task, "inspect");
      const instance = instances?.[0];
      if (instances?.length !== 1 || instance?.pid !== host.pid || instance.invocation !== id.invocation || instance.session !== host.session || pin.exited())
        throw new Error("Task Scheduler did not confirm the hosted Manager's custodian instance");
      await custodianRequest(where, id, ticket, "verify");
      if (pin.exited()) throw new Error("The hosted Manager exited during verification");
      return instance.invocation;
    } finally { pin.close(); }
  },
  async signal(where, _signal, id, _invocation, ticket) { await custodianRequest(where, id, ticket, "drain"); },
  async stop(where, id, invocation, ticket, beforeForce) {
    const deadline = Date.now() + 60_000;
    while (windowsManagerHost.alive(id) && Date.now() < deadline) await delay(250);
    if (windowsManagerHost.alive(id)) {
      if (beforeForce && await windowsManagerHost.verify(where, id, ticket) !== invocation) throw new Error("The hosted Manager invocation changed before stop");
      beforeForce?.();
      await custodianRequest(where, id, ticket, "drain");
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      if (await windowsManagerHost.inactive(where, ticket)) { await windowsManagerHost.reap(where, ticket); return; }
      await delay(250);
    }
    throw new Error("The stopped Manager task did not become inactive");
  },
  connect(where, id) { return openManagerPipe(where.socket, id); },
  async listen(where, receive) { return listenManagerPipe(where.socket, (socket, peer) => receive(socket, () => peer)); },
  ownIdentity() {
    return { invocation: process.env.COTAL_MANAGER_INVOCATION, native: custodian(JSON.parse(process.env.COTAL_MANAGER_CUSTODIAN ?? "null")) };
  },
};
