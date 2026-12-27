import { closeSync, constants, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isatty } from "node:tty";
import { setTimeout as sleep } from "node:timers/promises";
import { darwinProcessBinding } from "./darwin-process.js";
import { publish, readIdentity, readReservation, readWork, verifyWorkLocation, withWorkLock, workSocketDirectory } from "./darwin-work-record.js";

async function waitFor<T>(directory: string, read: () => T | undefined): Promise<T> {
  const end = Date.now() + 15_000;
  for (;;) {
    if (existsSync(join(directory, "closed"))) throw new Error("the macOS work launch was cancelled");
    const data = read();
    if (data !== undefined) return data;
    if (Date.now() >= end) throw new Error("the macOS work launch was not recorded");
    await sleep(20);
  }
}

export async function relayingWork(directory: string, terminal: string | undefined): Promise<never> {
  const spec = readReservation(directory);
  verifyWorkLocation(directory, spec);
  const native = darwinProcessBinding();
  const self = native.coalitionIdentity(process.pid);
  if (!self) throw new Error("the macOS work relay could not read its own identity");
  const socket = join(workSocketDirectory(spec.label), "io");
  const fd = withWorkLock(directory, () => {
    if (existsSync(join(directory, "closed")) || existsSync(join(directory, "relay"))) throw new Error("the macOS work relay may only start once");
    const fd = native.workListen(socket);
    try { publish(directory, "relay", self); }
    catch (error) { closeSync(fd); throw error; }
    return fd;
  });
  let status: number;
  let terminalFd = -1;
  try {
    const target = await waitFor(directory, () => readWork(directory, "ready") ? readIdentity(directory, spec) : undefined);
    if (target.relayPid !== self.pid || target.relayVersion !== self.version) throw new Error("the macOS work relay did not match the recorded relay");
    if (terminal) terminalFd = openSync(terminal, constants.O_RDWR | constants.O_NOCTTY | constants.O_NOFOLLOW);
    else if (isatty(0)) throw new Error("macOS work requires a terminal pair opened without a child process");
    status = native.workRelay(fd, target.pid, target.version, terminalFd);
  } finally {
    if (terminalFd !== -1) closeSync(terminalFd);
    closeSync(fd);
  }
  return native.workExit(status);
}

function strings(data: unknown): data is string[] {
  return Array.isArray(data) && data.every((value: unknown) => typeof value === "string" && !value.includes("\0"));
}

export async function launchingWork(directory: string): Promise<void> {
  const spec = readReservation(directory);
  verifyWorkLocation(directory, spec);
  const native = darwinProcessBinding();
  const self = native.coalitionIdentity(process.pid);
  if (!self || !self.version || self.coalition === "0") throw new Error("launchd did not supply the macOS work identity");
  // An accidental second kickstart cannot replace this witness or consume the payload.
  mkdirSync(join(directory, "launcher-claimed"), { mode: 0o700 });
  publish(directory, "launcher", self);
  const target = await waitFor(directory, () => readWork(directory, "ready") ? readIdentity(directory, spec) : undefined);
  if (target.pid !== self.pid || target.unique !== self.unique || target.version !== self.version || target.coalition !== self.coalition) {
    throw new Error("the macOS work launcher did not match the recorded job");
  }
  const payload = withWorkLock(directory, () => {
    if (existsSync(join(directory, "closed"))) throw new Error("the macOS work launch was cancelled");
    const data = readWork(directory, "payload");
    rmSync(join(directory, "payload"));
    return data;
  });
  if (!payload || typeof payload.cwd !== "string" || !strings(payload.argv) || !strings(payload.env) || !strings(payload.paths)) {
    throw new Error("the macOS work command is missing or damaged");
  }
  native.workLaunch(join(workSocketDirectory(spec.label), "io"), payload.cwd, payload.argv, payload.env, payload.paths, target.relayPid, target.relayVersion);
}
