import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { darwinProcessBinding, type DarwinCoalitionProcess } from "./darwin-process.js";
import { publish, readIdentity, readProcess, readReservation, readWork, reserve, verifyWorkLocation, withWorkLock, workDirectory, workHost, workSocketDirectory, type WorkReservation } from "./darwin-work-record.js";

interface WorkRef { root: string; id: string }
interface WorkCommand extends WorkRef {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Slave device of a terminal pair opened without a child process. */
  terminal?: string;
}
type Support = { supported: true; domain: string } | { supported: false; reason: string };

const pause = new Int32Array(new SharedArrayBuffer(4));
const pendingClosures = new Map<string, Promise<void>>();
/** How long a relay may take to report the end of work whose processes are all gone. */
const RELAY_GRACE_MS = 1_000;
const launchctl = (...args: string[]) => spawnSync("/bin/launchctl", args, { encoding: "utf8", timeout: 4_000, windowsHide: true });
const explain = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Ordinary descendants stay in the launchd resource coalition. Work handed to an independent
 * service, a scheduled task, a program opened by the desktop, or another computer is outside it. */
export function probe(): Support {
  if (process.platform !== "darwin") return { supported: false, reason: "macOS work closure requires macOS" };
  try {
    const native = darwinProcessBinding();
    workHost();
    native.coalitionCapabilities();
    const self = native.coalitionIdentity(process.pid);
    if (!self?.version || self.coalition === "0") throw new Error("macOS did not report this process's coalition identity");
    const uid = process.getuid!();
    const domain = `gui/${uid}`;
    if (launchctl("print", domain).status === 0) return { supported: true, domain };
    throw new Error("there is no graphical sign-in on this Mac");
  } catch (error) { return { supported: false, reason: explain(error) }; }
}

function entryArgs(directory: string, entry: "launchingWork" | "relayingWork"): string[] {
  const module = new URL("./darwin-work-launcher.js", import.meta.url).href;
  return ["--input-type=module", "-e", `import { ${entry} } from ${JSON.stringify(module)}; await ${entry}(process.argv[1], process.argv[2]);`, directory];
}

function commandPayload(spec: WorkCommand) {
  const cwd = resolve(spec.cwd);
  const env = Object.entries(spec.env ?? process.env).filter((pair): pair is [string, string] => pair[1] !== undefined);
  if (!spec.command || [spec.command, cwd, ...spec.args].some((value) => value.includes("\0")) ||
      env.some(([key, value]) => key.includes("=") || key.includes("\0") || value.includes("\0"))) {
    throw new Error("the macOS work command contains an invalid argument or environment entry");
  }
  const path = env.find(([key]) => key === "PATH")?.[1] ?? "/usr/bin:/bin";
  const paths = spec.command.includes("/") ? [spec.command] : path.split(":").map((dir) => dir ? `${dir}/${spec.command}` : spec.command);
  return { cwd, argv: [spec.command, ...spec.args], env: env.map(([key, value]) => `${key}=${value}`), paths };
}

export function prepare(spec: WorkCommand) {
  const support = probe();
  if (!support.supported) throw new Error(support.reason);
  if (spec.terminal !== undefined && !/^\/dev\/ttys[0-9a-f]+$/.test(spec.terminal)) throw new Error("invalid macOS terminal slave device");
  const directory = workDirectory(spec.root, spec.id);
  const reservation = reserve(directory, support.domain);
  const socketDirectory = workSocketDirectory(reservation.label);
  let createdSocketDirectory = false;
  try {
    withWorkLock(directory, () => {
      if (existsSync(join(directory, "closed"))) throw new Error("the macOS work launch was cancelled");
      mkdirSync(socketDirectory, { mode: 0o700 });
      createdSocketDirectory = true;
      publish(directory, "payload", commandPayload(spec));
    });
  } catch (error) {
    rmSync(join(directory, "payload"), { force: true });
    if (createdSocketDirectory) removeSocketDirectory(reservation.label);
    throw error;
  }
  return {
    command: process.execPath,
    args: [...entryArgs(directory, "relayingWork"), ...(spec.terminal ? [spec.terminal] : [])],
    cwd: resolve(spec.cwd),
    env: { PATH: "/usr/bin:/bin" },
    record: (pid: number | undefined): void => recordStart(directory, reservation, pid),
  };
}

const escapeXml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function register(directory: string, spec: WorkReservation): void {
  const path = join(directory, "job.plist");
  const args = [process.execPath, ...entryArgs(directory, "launchingWork")].map((arg) => `<string>${escapeXml(arg)}</string>`).join("");
  try {
    writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${spec.label}</string><key>ProgramArguments</key><array>${args}</array><key>AbandonProcessGroup</key><true/></dict></plist>\n`, { flag: "wx", mode: 0o600 });
    const bootstrapped = launchctl("bootstrap", spec.domain, path);
    if (bootstrapped.status !== 0) throw new Error(`launchd did not register the macOS work job: ${bootstrapped.stderr.trim() || explain(bootstrapped.error)}`);
  } finally { rmSync(path, { force: true }); }
}

function unregister(spec: WorkReservation): void {
  const target = `${spec.domain}/${spec.label}`;
  const removed = launchctl("bootout", target);
  if (removed.status === 0) return;
  const queried = launchctl("print", target);
  if (queried.status === 113 || queried.stderr.includes("Could not find service") || queried.stderr.includes("Could not find domain")) return;
  throw new Error(`launchd did not confirm removal of the macOS work job: ${removed.stderr.trim() || explain(removed.error)}`);
}

function waitForProcess(directory: string, file: "launcher" | "relay", pid: number): DarwinCoalitionProcess {
  const native = darwinProcessBinding();
  const end = Date.now() + 4_000;
  while (Date.now() < end) {
    const ready = readProcess(directory, file);
    const live = native.coalitionIdentity(pid);
    if (!live || (ready && (ready.pid !== pid || ready.unique !== live.unique || ready.version !== live.version || ready.coalition !== live.coalition))) break;
    if (ready && live.version && live.coalition !== "0") return live;
    Atomics.wait(pause, 0, 0, 20);
  }
  throw new Error(`macOS did not confirm the work ${file} process`);
}

function recordStart(directory: string, spec: WorkReservation, pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) throw new Error("the macOS work relay did not start");
  const relay = waitForProcess(directory, "relay", pid);
  withWorkLock(directory, () => {
    verifyWorkLocation(directory, spec);
    if (existsSync(join(directory, "closed")) || existsSync(join(directory, "attempt"))) throw new Error("this macOS work launch reference has already been used");
    publish(directory, "attempt", { label: spec.label });
    try { startJob(directory, spec, relay); }
    catch (error) {
      if (!existsSync(join(directory, "ready"))) {
        publish(directory, "closed", { label: spec.label });
        rmSync(join(directory, "payload"), { force: true });
      }
      throw error;
    }
  });
}

function startJob(directory: string, spec: WorkReservation, relay: DarwinCoalitionProcess): void {
  register(directory, spec);
  const target = `${spec.domain}/${spec.label}`;
  const started = launchctl("kickstart", "-p", target);
  if (started.status !== 0) {
    throw new Error(`launchd did not start the macOS work job: ${started.stderr.trim() || explain(started.error)}`);
  }
  const launcherPid = Number(/^\d+$/.test(started.stdout.trim()) ? started.stdout.trim() :
    /^\s*pid\s*=\s*(\d+)\s*$/m.exec(launchctl("print", target).stdout)?.[1]);
  if (!Number.isInteger(launcherPid) || launcherPid <= 0 || launcherPid > 0x7fffffff) {
    throw new Error("launchd did not report the PID of the macOS work job");
  }
  const launcher = waitForProcess(directory, "launcher", launcherPid);
  const native = darwinProcessBinding();
  const members = native.coalitionMembers(launcher.coalition);
  if (launcher.coalition === relay.coalition || members?.length !== 1 || members[0]?.unique !== launcher.unique) {
    throw new Error("launchd did not provide a new verifiable resource coalition for the macOS work job");
  }
  publish(directory, "identity", { ...launcher, ...spec, relayPid: relay.pid, relayVersion: relay.version });
  publish(directory, "ready", { label: spec.label });
}

function preflight(directory: string) {
  const native = darwinProcessBinding();
  const spec = readReservation(directory);
  const host = workHost();
  if (spec.machine !== host.machine) throw new Error("the macOS work was recorded on a different computer");
  const identity = readIdentity(directory, spec);
  const attempted = readWork(directory, "attempt");
  const ready = readWork(directory, "ready");
  const cancelled = readWork(directory, "closed");
  const witness = readProcess(directory, "launcher");
  const relay = readProcess(directory, "relay");
  if ((attempted && attempted.label !== spec.label) || (cancelled && cancelled.label !== spec.label) || (identity && !attempted) ||
      (ready && (!identity || ready.label !== spec.label))) throw new Error("the macOS work start record is damaged");
  verifyWorkLocation(directory, spec);
  if (host.boot !== spec.boot) return { spec, identity: undefined, attempted: undefined, relay: undefined };
  if (identity) {
    const live = native.coalitionIdentity(identity.pid);
    // Another process may hold an exited launcher's PID. The coalition's number is never used twice in one boot.
    if (live?.unique === identity.unique && (live.version !== identity.version || live.coalition !== identity.coalition)) {
      throw new Error("the recorded macOS launcher does not match its coalition");
    }
    if (!witness || witness.pid !== identity.pid || witness.unique !== identity.unique || witness.version !== identity.version || witness.coalition !== identity.coalition ||
        !relay || relay.pid !== identity.relayPid || relay.version !== identity.relayVersion || relay.coalition === identity.coalition) {
      throw new Error("the macOS work identity does not match the launcher's record");
    }
  }
  if (!identity && witness && !attempted) throw new Error("the macOS work launcher record has no matching start attempt");
  return { spec, identity, attempted, relay };
}

export async function close({ root, id }: WorkRef): Promise<void> {
  if (process.platform !== "darwin") throw new Error("macOS work closure requires macOS");
  const directory = workDirectory(root, id);
  const pending = pendingClosures.get(directory);
  if (pending) return pending;
  const closure = closeWork(directory).finally(() => pendingClosures.delete(directory));
  pendingClosures.set(directory, closure);
  return closure;
}

async function closeWork(directory: string): Promise<void> {
  const { spec, identity, attempted, relay } = withWorkLock(directory, () => {
    const verified = preflight(directory);
    publish(directory, "closed", { label: verified.spec.label });
    rmSync(join(directory, "payload"), { force: true });
    rmSync(join(directory, "job.plist"), { force: true });
    return verified;
  });
  if (identity) {
    const native = darwinProcessBinding();
    const end = Date.now() + 6_000;
    for (;;) {
      const members = native.coalitionMembers(identity.coalition);
      if (members?.length === 0) break;
      if (Date.now() >= end) throw new Error(members === undefined
        ? "macOS did not provide a complete census of the recorded work coalition"
        : "macOS still reports processes in the recorded work coalition");
      if (members?.every((member) => native.signalIdentity(member.pid, member.version, false))) {
        for (const member of members) native.signalIdentity(member.pid, member.version, true);
      }
      await delay(25);
    }
  }
  if (attempted) unregister(spec);
  if (attempted && !identity) {
    const launcher = readProcess(directory, "launcher");
    if (launcher) await waitForProcessExit(launcher, "launcher");
  }
  if (relay && !await exitedWithin(relay, RELAY_GRACE_MS)) {
    // Its launcher ended before it connected, and the relay would wait out its own connection limit.
    darwinProcessBinding().signalIdentity(relay.pid, relay.version, true);
    await waitForProcessExit(relay, "relay");
  }
  removeSocketDirectory(spec.label);
}

async function waitForProcessExit(process: DarwinCoalitionProcess, name: string): Promise<void> {
  if (!await exitedWithin(process, 3_000)) throw new Error(`the macOS work ${name} has not yet exited`);
}

async function exitedWithin(process: DarwinCoalitionProcess, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    const live = darwinProcessBinding().coalitionIdentity(process.pid);
    if (!live || live.unique !== process.unique || live.version !== process.version) return true;
    if (Date.now() >= end) return false;
    await delay(25);
  }
}

function removeSocketDirectory(label: string): void {
  const socketDirectory = workSocketDirectory(label);
  const stat = lstatSync(socketDirectory, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) {
    throw new Error("the macOS work socket directory is not private to this user");
  }
  rmSync(join(socketDirectory, "io"), { force: true });
  try { rmdirSync(socketDirectory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
