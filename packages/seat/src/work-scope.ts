import { spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertSeatId, bootToken, processStatFields, processStartToken, statRuns, writePrivate } from "./record.js";
import { flockExclusiveNb } from "./peercred.js";

const CGROUP_ROOT = "/sys/fs/cgroup";
const CGROUP2_MAGIC = 0x63677270;
const ID = /^[0-9a-f]{32}$/;
const ZERO_ID = "0".repeat(32);
const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const CGROUP_NAMESPACE = /^cgroup:\[\d+\]$/;
const DESCRIPTION = "Managed agent work";
const PAUSE = new Int32Array(new SharedArrayBuffer(4));
const closing = new Map<string, Promise<void>>();

export interface WorkScopeRunner {
  readonly program: string;
  readonly systemctl: string;
  readonly env: Readonly<Record<string, string>>;
}

type WorkScopeSupport = { runner: WorkScopeRunner; reason?: never; recovery?: never } | { runner?: never; reason: string; recovery?: WorkScopeRunner };

function systemProgram(name: string): string | undefined {
  for (const dir of ["/usr/bin", "/bin"]) {
    const path = join(dir, name);
    try { accessSync(path, constants.X_OK); if (statSync(path).isFile()) return path; }
    catch { continue; }
  }
  return undefined;
}

function commandOutput(program: string, args: string[], env: WorkScopeRunner["env"]): string | undefined {
  const result = spawnSync(program, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000, windowsHide: true });
  return result.status === 0 ? result.stdout : undefined;
}

function unifiedCgroup(): boolean {
  try {
    return statfsSync(CGROUP_ROOT).type === CGROUP2_MAGIC && readFileSync("/proc/self/mountinfo", "utf8").split("\n").some((line) => {
      const [mount, filesystem] = line.split(" - ");
      const fields = mount?.split(" ");
      return fields?.[3] === "/" && fields[4] === CGROUP_ROOT && filesystem?.startsWith("cgroup2 ");
    });
  } catch { return false; }
}

function processGroup(pid: number | "self"): string | undefined {
  try { return /^0::(\/[^\r\n]*)\n?$/.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1]; }
  catch { return undefined; }
}

/** Probe once for launches. A user manager tied to a login would end this work at logout. */
export function probeWorkScopes(env: NodeJS.ProcessEnv = process.env): WorkScopeSupport {
  if (process.platform !== "linux") return { reason: "work scopes require Linux" };
  if (!unifiedCgroup()) return { reason: "the unified cgroup v2 hierarchy is not mounted" };
  const program = systemProgram("systemd-run");
  const systemctl = systemProgram("systemctl");
  if (!program || !systemctl) return { reason: "the systemd user scope programs are unavailable" };
  const bus: Record<string, string> = {};
  for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    const value = env[key];
    if (value) bus[key] = value;
  }
  if (!commandOutput(systemctl, ["--user", "show", "--property=Version", "--value"], bus)?.trim()) {
    return { reason: "the systemd user manager did not answer" };
  }
  const runner = { program, systemctl, env: bus };
  const uid = process.getuid!();
  const userService = `/user.slice/user-${uid}.slice/user@${uid}.service`;
  const group = processGroup("self");
  if (group !== userService && !group?.startsWith(`${userService}/`)) {
    const loginctl = systemProgram("loginctl");
    if (!loginctl || commandOutput(loginctl, ["show-user", String(uid), "--property=Linger", "--value"], {})?.trim() !== "yes") {
      return { reason: "user lingering is not enabled and the manager is outside the user service", recovery: runner };
    }
  }
  return { runner };
}

interface HostIdentity { boot: string; machine: string }
interface ScopeIdentity extends HostIdentity { unit: string; invocation: string; group: string; inode: string; namespace: string }

function hostIdentity(): HostIdentity {
  const boot = bootToken();
  const machine = readFileSync("/etc/machine-id", "utf8").trim();
  if (!boot || !BOOT_ID.test(boot) || !ID.test(machine) || machine === ZERO_ID) throw new Error("the work scope's boot or machine identity is unavailable");
  return { boot, machine };
}

function cgroupNamespace(): string {
  const namespace = readlinkSync("/proc/self/ns/cgroup");
  if (!CGROUP_NAMESPACE.test(namespace)) throw new Error("the cgroup namespace identity is unavailable");
  return namespace;
}

function unitName(id: string): string {
  if (!id.startsWith("work-")) throw new Error("the reference does not identify a work scope");
  return `cotal-work-${assertSeatId(id.slice(5))}.scope`;
}

function identityDirectory(root: string, id: string): string {
  unitName(id);
  return resolve(root, "work-closure", id);
}

function showScope(runner: WorkScopeRunner, unit: string): { invocation: string; group: string } | undefined {
  const text = commandOutput(runner.systemctl, ["--user", "show", "--property=Id,LoadState,ControlGroup,InvocationID", "--", unit], runner.env);
  const invocation = /^InvocationID=([0-9a-f]{32})$/m.exec(text ?? "")?.[1];
  const group = /^ControlGroup=(\/[^\r\n]+)$/m.exec(text ?? "")?.[1];
  if (!text?.split("\n").includes(`Id=${unit}`) || !/^LoadState=loaded$/m.test(text) || !invocation || invocation === ZERO_ID ||
      !group || posix.normalize(group) !== group || posix.basename(group) !== unit) {
    return undefined;
  }
  return { invocation, group };
}

// The command cannot run until its parent has recorded the scope. Bus values added for scope
// creation are restored before exec. The description is fixed because arguments can contain private text.
const START_GATE = `
record=$1
shift
tries=0
while [ ! -f "$record" ]; do
  if [ "$tries" -ge 400 ]; then
    printf '%s\\n' 'The agent work scope was not recorded.' >&2
    exit 125
  fi
  tries=$((tries + 1))
  /bin/sleep 0.025
done
if [ "\${COTAL_SCOPE_ORIGINAL_RUNTIME+x}" ]; then export XDG_RUNTIME_DIR="$COTAL_SCOPE_ORIGINAL_RUNTIME"; else unset XDG_RUNTIME_DIR; fi
if [ "\${COTAL_SCOPE_ORIGINAL_BUS+x}" ]; then export DBUS_SESSION_BUS_ADDRESS="$COTAL_SCOPE_ORIGINAL_BUS"; else unset DBUS_SESSION_BUS_ADDRESS; fi
unset COTAL_SCOPE_ORIGINAL_RUNTIME COTAL_SCOPE_ORIGINAL_BUS
exec "$@"
`;

export function reserveWorkScope(root: string, id: string): void {
  const unit = unitName(id);
  const directory = identityDirectory(root, id);
  const identity = { ...hostIdentity(), namespace: cgroupNamespace(), unit };
  mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
  // An ID is single-use, even if opening its start gate fails.
  mkdirSync(directory, { mode: 0o700 });
  publishIdentity(join(directory, "reservation.json"), identity);
  syncDirectory(dirname(directory));
}

/** The switch that makes `systemd-run` pass a command on as it is given. From systemd 258 on, `systemd-run --scope` replaces `$`
 *  expressions in the command by default, which changes the start gate, the launch wrapper and every argument with a dollar sign.
 *  Releases before 254 do no such replacement and refuse the switch. It is read for each launch, because systemd can be updated
 *  while a Manager runs. */
function literalSwitch(runner: WorkScopeRunner): string[] {
  const help = commandOutput(runner.program, ["--help"], runner.env);
  if (!help?.includes("--scope")) throw new Error("systemd-run did not answer, so it is unknown whether it would change the launch command");
  return help.includes("--expand-environment=") ? ["--expand-environment=no"] : [];
}

export function prepareWorkScope(runner: WorkScopeRunner, root: string, id: string, spec: { command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }, reserved = false) {
  const unit = unitName(id);
  const directory = identityDirectory(root, id);
  const record = join(directory, "record.json");
  const release = join(directory, "released");
  const host = { ...hostIdentity(), namespace: cgroupNamespace() };
  const env = { ...spec.env, ...runner.env };
  for (const [key, saved] of [["XDG_RUNTIME_DIR", "COTAL_SCOPE_ORIGINAL_RUNTIME"], ["DBUS_SESSION_BUS_ADDRESS", "COTAL_SCOPE_ORIGINAL_BUS"]] as const) {
    if (env[saved] !== undefined) throw new Error("the launch environment uses a reserved work-scope variable");
    const value = spec.env?.[key];
    if (value !== undefined) env[saved] = value;
    if (runner.env[key] === undefined) delete env[key];
  }
  const literal = literalSwitch(runner);
  if (!reserved) reserveWorkScope(root, id);
  return {
    command: runner.program,
    args: ["--user", "--scope", "--quiet", "--collect", ...literal, `--unit=${unit}`, `--description=${DESCRIPTION}`, "--",
      "/bin/sh", "-c", START_GATE, "agent-work", release, spec.command, ...spec.args],
    env,
    record: (pid: number | undefined): void => {
      if (pid === undefined) throw new Error("the agent work scope launcher did not start");
      withReservationLock(directory, () => {
        if (hasWorkScope(root, id) || statSync(join(directory, "cancelled"), { throwIfNoEntry: false }) ||
            statSync(join(directory, "starting"), { throwIfNoEntry: false }))
          throw new Error("this work run already has a start decision");
        const data = recordIdentity(runner, host, unit, pid);
        // This witness makes losing a published launch record a refusal, never a cancellation.
        writeFileSync(join(directory, "starting"), unit, { flag: "wx", mode: 0o600, flush: true });
        publishIdentity(record, data);
        // The visible rename is not the start gate: the directory flush must succeed first.
        writeFileSync(release, "", { flag: "wx", mode: 0o600 });
      });
    },
  };
}

function publishIdentity(path: string, identity: HostIdentity): void {
  const pending = `${path}.pending`;
  writePrivate(pending, `${JSON.stringify(identity)}\n`);
  const fd = openSync(pending, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(pending, path);
  syncDirectory(dirname(path));
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function withReservationLock<T>(directory: string, operation: () => T): T {
  const fd = openSync(join(directory, "reservation.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!flockExclusiveNb(fd)) throw new Error("another process is recording this run");
    return operation();
  } finally { closeSync(fd); }
}

function recordIdentity(runner: WorkScopeRunner, host: Pick<ScopeIdentity, "boot" | "machine" | "namespace">, unit: string, pid: number): ScopeIdentity {
  const start = processStartToken(pid);
  const deadline = Date.now() + 4_000;
  while (start && Date.now() < deadline) {
    const stat = processStatFields(pid);
    if (!stat || stat[19] !== start || !statRuns(stat)) break;
    const group = processGroup(pid);
    if (group && posix.basename(group) === unit) {
      const shown = showScope(runner, unit);
      const path = join(CGROUP_ROOT, group);
      if (shown) {
        if (shown.group !== group || !readFileSync(join(path, "cgroup.procs"), "utf8").split("\n").includes(String(pid)) || processStartToken(pid) !== start) break;
        try { accessSync(join(path, "cgroup.kill"), constants.W_OK); }
        catch { throw new Error(`work scope ${unit} does not provide a writable cgroup kill control`); }
        return { ...host, unit, invocation: shown.invocation, group, inode: statSync(path, { bigint: true }).ino.toString() };
      }
    }
    Atomics.wait(PAUSE, 0, 0, 25);
  }
  throw new Error(`work scope ${unit} did not contain its launch process`);
}

export function hasWorkScope(root: string, id: string): boolean {
  return statSync(join(identityDirectory(root, id), "record.json"), { throwIfNoEntry: false }) !== undefined;
}

function loadIdentity(root: string, id: string): ScopeIdentity {
  const unit = unitName(id);
  let record: ScopeIdentity;
  try { record = JSON.parse(readFileSync(join(identityDirectory(root, id), "record.json"), "utf8")) as ScopeIdentity; }
  catch { throw new Error(`work scope ${unit} has no readable launch record`); }
  if (!record || record.unit !== unit || typeof record.invocation !== "string" || !ID.test(record.invocation) || record.invocation === ZERO_ID ||
      typeof record.group !== "string" || !record.group.startsWith("/") || posix.normalize(record.group) !== record.group || posix.basename(record.group) !== unit ||
      typeof record.inode !== "string" || !/^[1-9]\d*$/.test(record.inode) ||
      typeof record.boot !== "string" || !BOOT_ID.test(record.boot) ||
      typeof record.machine !== "string" || !ID.test(record.machine) || record.machine === ZERO_ID ||
      typeof record.namespace !== "string" || !CGROUP_NAMESPACE.test(record.namespace)) {
    throw new Error(`work scope ${unit} has an incomplete or invalid launch record`);
  }
  return record;
}

function isEmpty(path: string, fdPath: string): boolean {
  try {
    const populated = /^populated ([01])$/m.exec(readFileSync(join(fdPath, "cgroup.events"), "utf8"))?.[1];
    if (populated !== undefined) return populated === "0";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && statSync(path, { throwIfNoEntry: false }) === undefined) return true;
    throw error;
  }
  throw new Error("the work scope did not report whether it is populated");
}

/** Descendants stay in the scope across detachment. Work handed to an independent local service
 *  or remote machine is outside it. This proof is available only on Linux. */
export function reapWorkScope(root: string, id: string, runner: WorkScopeRunner | undefined): Promise<void> {
  const key = JSON.stringify([resolve(root), id]);
  const inFlight = closing.get(key);
  if (inFlight) return inFlight;
  const proof = closeWorkScope(root, id, runner).finally(() => closing.delete(key));
  closing.set(key, proof);
  return proof;
}

async function closeWorkScope(root: string, id: string, runner: WorkScopeRunner | undefined): Promise<void> {
  if (process.platform !== "linux") throw new Error("work scopes require Linux");
  const directory = identityDirectory(root, id);
  if (!hasWorkScope(root, id) && cancelledBeforeStart(directory, unitName(id))) return;
  const record = loadIdentity(root, id);
  const host = hostIdentity();
  if (record.machine !== host.machine) throw new Error(`work scope ${record.unit} was recorded on a different machine`);
  if (record.boot !== host.boot) return;
  if (!unifiedCgroup()) throw new Error("the unified cgroup v2 hierarchy is not mounted");
  if (record.namespace !== cgroupNamespace()) throw new Error(`work scope ${record.unit} was recorded in a different cgroup namespace`);
  const path = join(CGROUP_ROOT, record.group);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    if (fstatSync(fd, { bigint: true }).ino.toString() !== record.inode) throw new Error(`work scope ${record.unit} is not the recorded cgroup`);
    // Pin the directory so neither the kill nor the proof can address a replacement at this name.
    const pinned = `/proc/self/fd/${fd}`;
    if (isEmpty(path, pinned)) return;
    if (!runner) throw new Error(`cannot verify work scope ${record.unit}: the systemd user manager is unavailable`);
    const shown = showScope(runner, record.unit);
    if (!shown) {
      if (isEmpty(path, pinned)) return;
      throw new Error(`the systemd user manager did not confirm the identity of work scope ${record.unit}`);
    }
    if (shown.invocation !== record.invocation || shown.group !== record.group) throw new Error(`work scope ${record.unit} has a different invocation or cgroup`);
    if (isEmpty(path, pinned)) return;
    try { writeFileSync(join(pinned, "cgroup.kill"), "1", { flag: "w" }); }
    catch (error) { if (isEmpty(path, pinned)) return; throw error; }
    const deadline = Date.now() + 6_000;
    while (!isEmpty(path, pinned)) {
      if (Date.now() >= deadline) throw new Error(`work scope ${record.unit} is still populated`);
      await delay(25);
    }
  } finally { closeSync(fd); }
}

function cancelledBeforeStart(directory: string, unit: string): boolean {
  const reservation = join(directory, "reservation.json");
  if (!statSync(reservation, { throwIfNoEntry: false })) return false;
  const saved = JSON.parse(readFileSync(reservation, "utf8")) as Partial<ScopeIdentity>;
  const host = hostIdentity();
  if (saved.unit !== unit || saved.machine !== host.machine || typeof saved.boot !== "string" || !BOOT_ID.test(saved.boot) ||
      typeof saved.namespace !== "string" || !CGROUP_NAMESPACE.test(saved.namespace))
    throw new Error("the run's reservation cannot be verified");
  if (saved.boot !== host.boot) return true;
  if (saved.namespace !== cgroupNamespace()) throw new Error("the run was recorded outside this process's view");
  return withReservationLock(directory, () => {
    if (statSync(join(directory, "record.json"), { throwIfNoEntry: false }) ||
        statSync(join(directory, "starting"), { throwIfNoEntry: false })) return false;
    writeFileSync(join(directory, "cancelled"), unit, { mode: 0o600, flush: true });
    syncDirectory(directory);
    return true;
  });
}
