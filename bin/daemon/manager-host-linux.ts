import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { spaceSegment } from "@cotal-ai/workspace";
import { assertSocketPathFits, daemonUserServiceEnv } from "./endpoint.js";
import { processBirth } from "./lifetime.js";
import type { ManagerHost, ManagerIdentity } from "./manager-host.js";

import { connectUnixManager, listenUnixManager, readUnixManagerRecord, reapUnixManagerSocket } from "./manager-host-unix.js";

const exec = promisify(execFile);
const unavailable = "Linux hosted Managers require systemd-run and a running systemd user manager";

function processGroup(pid: number): string | undefined {
  return /^0::(\/[^\r\n]*)\n?$/.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
}

async function native(command: string, args: string[], env = daemonUserServiceEnv(), timeout = 8000): Promise<string> {
  try { return (await exec(command, ["--user", "--no-ask-password", ...args], { env, timeout, maxBuffer: 16_384, windowsHide: true })).stdout.trim(); }
  catch (error) {
    const text = (error as { stdout?: string }).stdout?.trim();
    if (command === "systemctl" && args[0] === "show" && text && /^LoadState=not-found$/m.test(text) && /^ActiveState=inactive$/m.test(text)) return text;
    throw new Error(unavailable);
  }
}

function alive(id: ManagerIdentity): boolean {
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

export const linuxManagerHost: ManagerHost = {
  location(home, space, paths, ticket) {
    const file = join(home, "daemon", spaceSegment(space), "manager-unit.json");
    const tag = createHash("sha256").update(JSON.stringify([home, space])).digest("hex").slice(0, 20);
    const socket = join(paths.dir!, `m-${tag}.sock`);
    assertSocketPathFits(socket);
    return { file, identity: `${file}.pid`, socket, unit: `cotal-manager-${tag}-${ticket?.nonce.slice(0, 12)}.service` };
  },
  async assertAvailable() { await native("systemctl", ["show-environment"]); },
  readRecord: file => readUnixManagerRecord(file, 4096),
  async prepareLaunch() {
    if (!processGroup(process.pid)) throw new Error("Independent hosted Managers require unified cgroup v2");
    await linuxManagerHost.assertAvailable();
  },
  async launch(where, { node, args, root, env }) {
    const entries = Object.entries(env).filter(([key, value]) => value !== undefined && /^(HOME|USER|LOGNAME|PATH|LANG|LC_\w+|TMPDIR|XDG_\w+|COTAL_\w+|DO_NOT_TRACK|NO_COLOR|\w*_PROXY|NODE_EXTRA_CA_CERTS)$/.test(key));
    const childEnv = { ...daemonUserServiceEnv(), ...Object.fromEntries(entries) };
    await native("systemd-run", ["--quiet", "--collect", "--service-type=exec", `--unit=${where.unit}`, `--working-directory=${root}`,
      ...entries.map(([key]) => `--setenv=${key}`), "--", ...[node, ...args, "--supervised-linux-manager", where.unit].map(value => value.replaceAll("$", "$$$$"))], childEnv);
  },
  alive,
  async inactive(where) {
    const state = await native("systemctl", ["show", "--property=LoadState,ActiveState", where.unit]);
    return /^ActiveState=(inactive|failed)$/m.test(state);
  },
  reap(where) { reapUnixManagerSocket(where.socket); },
  async verify(where, id) {
    const state = await native("systemctl", ["show", "--property=MainPID,ControlGroup,Transient,InvocationID", where.unit]);
    const properties = new Map(state.split("\n").map(row => { const at = row.indexOf("="); return [row.slice(0, at), row.slice(at + 1)]; }));
    const group = properties.get("ControlGroup");
    if (!group || properties.get("Transient") !== "yes" || properties.get("MainPID") !== String(id.pid) || !alive(id) || processGroup(id.pid) !== group)
      throw new Error("systemd did not confirm the hosted Manager unit's process and cgroup");
    const invocation = properties.get("InvocationID");
    if (!invocation || !/^[a-f0-9]{32}$/.test(invocation) || /^0+$/.test(invocation)) throw new Error("systemd did not confirm the hosted Manager invocation");
    return invocation;
  },
  async signal(where, signal) { await native("systemctl", ["kill", "--kill-whom=main", `--signal=${signal}`, where.unit]); },
  async stop(where) { await native("systemctl", ["stop", where.unit], undefined, 90_000); },
  connect(where, id) { return connectUnixManager(where.socket, id.pid, () => alive(id)); },
  listen(where, receive) { return listenUnixManager(where.socket, receive); },
  ownIdentity: () => ({ invocation: process.env.INVOCATION_ID }),
};
