import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, win32 } from "node:path";
import { homedir, uptime } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { cpus, freemem, loadavg, platform, totalmem } from "node:os";
import { statfs } from "node:fs/promises";
import { EpEnvelopeError } from "@cotal-ai/core";

export const MANAGER_VITALS_MAX_MOUNTS = 128;
export const MANAGER_VITALS_MAX_MOUNT_BYTES = 1024;

export interface ManagerVitals {
  sampledAt: string;
  cpu: { logicalCount?: number; load1?: number; load5?: number; load15?: number; utilisationPercent?: number; intervalMs?: number };
  memory?: { totalBytes: number; availableBytes: number };
  filesystems?: Array<{ mount: string; totalBytes: number; freeBytes: number }>;
  unavailable?: Partial<Record<"cpuCount" | "cpuUtilisation" | "loadAverage" | "memory" | "filesystems", "unsupported" | "unmeasurable">>;
}

export interface ManagerVitalsDeps {
  platform(): NodeJS.Platform;
  logicalCount(): number;
  load(): [number, number, number];
  totalMemory(): number;
  freeMemory(): number;
  linuxMeminfo(): Promise<string>;
  mounts(platform: NodeJS.Platform): Promise<string[]>;
  filesystem(mount: string): Promise<{ bsize: number | bigint; blocks: number | bigint; bavail: number | bigint }>;
  now(): Date;
  cpuTimes?(): CpuTimes[];
  wait?(): Promise<void>;
  clock?(): number;
}

const refusal = (message: string, code: "unimplemented" | "resource-exhausted" = "unimplemented"): never => {
  throw new EpEnvelopeError(code, message, undefined, "not-executed");
};
const finite = (value: number, name: string): number => {
  if (!Number.isFinite(value) || value < 0) refusal(`manager vitals could not measure ${name}`);
  return value;
};
const integer = (value: number | bigint, name: string): number => {
  const n = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0) refusal(`manager vitals could not measure ${name}`);
  return n;
};
const bytes = (blocks: number | bigint, blockSize: number | bigint, name: string): number => {
  const value = BigInt(blocks) * BigInt(blockSize);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) refusal(`manager vitals ${name} exceeds the safe integer bound`, "resource-exhausted");
  return Number(value);
};
const safeMount = (mount: string): string => {
  if (!mount || Buffer.byteLength(mount, "utf8") > MANAGER_VITALS_MAX_MOUNT_BYTES || /\p{Cc}/u.test(mount))
    refusal("manager vitals found an invalid mount point");
  if (/^(?:\\\\|\/\/)/.test(mount)) refusal("manager vitals excludes remote filesystem endpoints");
  return mount;
};
const unescapeMount = (mount: string): string => mount.replace(/\\(040|011|012|134)/g, (_, code: string) =>
  code === "040" ? " " : code === "011" ? "\t" : code === "012" ? "\n" : "\\");

const LOCAL_LINUX_FILESYSTEMS = new Set(["btrfs", "exfat", "ext2", "ext3", "ext4", "f2fs", "ntfs3", "vfat", "xfs", "zfs"]);
const privateMount = (mount: string): boolean => mount === "/home" || mount.startsWith("/home/") || mount.startsWith("/run/user/");
const relevantLinuxMount = (mount: string, fsType: string): boolean =>
  mount === "/" || (LOCAL_LINUX_FILESYSTEMS.has(fsType) && mount.split("/").filter(Boolean).length <= 2);

async function linuxMounts(): Promise<string[]> {
  const text = await readFile("/proc/self/mountinfo", "utf8");
  return text.trim().split("\n").flatMap((line) => {
    const fields = line.split(" ");
    const separator = fields.indexOf("-");
    if (separator < 6) refusal("manager vitals could not parse /proc/self/mountinfo");
    const source = fields[separator + 2] ?? "";
    const fsType = fields[separator + 1] ?? "";
    const mount = unescapeMount(fields[4]!);
    if (!relevantLinuxMount(mount, fsType) || source.startsWith("//") || source.startsWith("\\\\") || privateMount(mount)) return [];
    return [mount];
  });
}
async function darwinMounts(): Promise<string[]> {
  return ["/"];
}
const systemDeps: ManagerVitalsDeps = {
  platform,
  logicalCount: () => cpus().length,
  load: () => loadavg() as [number, number, number],
  totalMemory: totalmem,
  freeMemory: freemem,
  linuxMeminfo: () => readFile("/proc/meminfo", "utf8"),
  mounts: (os) => os === "linux" ? linuxMounts() : os === "darwin" ? darwinMounts() : windowsMounts(),
  filesystem: (mount) => statfs(mount, { bigint: true }),
  now: () => new Date(),
};

const systemCpu = {
  cpuTimes: () => cpus().map(cpu => cpu.times),
  wait: async () => { await delay(250); },
  clock: () => performance.now(),
};
type CpuTimes = ReturnType<typeof cpus>[number]["times"];

export async function measureManagerVitals(deps: ManagerVitalsDeps = systemDeps): Promise<ManagerVitals> {
  const os = deps.platform();
  if (os !== "linux" && os !== "darwin" && os !== "win32") refusal(`manager vitals is unsupported on ${os}`);
  // Start the counter window concurrently with capacity reads. No timers run between requests.
  const cpu = measureCpu({ cpuTimes: deps.cpuTimes ?? systemCpu.cpuTimes, clock: deps.clock ?? systemCpu.clock, wait: deps.wait ?? systemCpu.wait });
  const resources: Promise<Omit<ManagerVitals, "sampledAt">> = os === "win32" ? readWindowsVitals(deps) : measureResources(deps, os);
  const [usage, value] = await Promise.all([cpu.catch(() => undefined), resources]);
  if (usage) {
    value.cpu = { ...value.cpu, ...usage };
  } else {
    const unavailable = value.unavailable ??= {};
    unavailable.cpuUtilisation = "unmeasurable";
    try {
      const count = integer(deps.logicalCount(), "CPU count");
      if (count < 1) refusal("manager vitals found no logical CPUs");
      value.cpu.logicalCount = count;
    } catch {
      unavailable.cpuCount = "unmeasurable";
    }
  }
  return { sampledAt: deps.now().toISOString(), ...value };
}

type Resources = Required<Pick<ManagerVitals, "memory" | "filesystems">>;
type LoadAverages = { load1: number; load5: number; load15: number };

async function measureResources(deps: ManagerVitalsDeps, os: NodeJS.Platform): Promise<Resources & { cpu: LoadAverages }> {
  const cpu = readLoad(deps);
  const memory = await measureMemory(deps, os);
  const filesystems = await measureFilesystems(deps, os);
  return { cpu, memory, filesystems };
}

function readLoad(deps: ManagerVitalsDeps): LoadAverages {
  const [load1, load5, load15] = deps.load();
  return { load1: finite(load1, "CPU load1"), load5: finite(load5, "CPU load5"), load15: finite(load15, "CPU load15") };
}

async function measureMemory(deps: ManagerVitalsDeps, os: NodeJS.Platform): Promise<Resources["memory"]> {
  const totalBytes = integer(deps.totalMemory(), "total memory");
  let availableBytes = integer(deps.freeMemory(), "available memory");
  if (os === "linux") {
    const hit = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(await deps.linuxMeminfo());
    const kb = hit?.[1];
    if (kb === undefined) refusal("manager vitals could not read MemAvailable from /proc/meminfo");
    availableBytes = integer(Number(kb) * 1024, "available memory");
  }
  if (availableBytes > totalBytes) refusal("manager vitals available memory exceeds total memory");
  return { totalBytes, availableBytes };
}

async function measureFilesystems(deps: ManagerVitalsDeps, os: NodeJS.Platform): Promise<Resources["filesystems"]> {
  const mounts = [...new Set((await deps.mounts(os)).map(safeMount))].sort();
  if (mounts.length > MANAGER_VITALS_MAX_MOUNTS) refusal(`manager vitals found ${mounts.length} mounts (maximum ${MANAGER_VITALS_MAX_MOUNTS})`, "resource-exhausted");
  const filesystems: Resources["filesystems"] = [];
  for (const mount of mounts) {
    const fs = await deps.filesystem(mount);
    const bsize = integer(fs.bsize, "filesystem block size");
    const total = bytes(integer(fs.blocks, "filesystem blocks"), bsize, `${mount} total bytes`);
    const free = bytes(integer(fs.bavail, "filesystem available blocks"), bsize, `${mount} free bytes`);
    if (free > total) refusal(`manager vitals free bytes exceed total bytes at ${mount}`);
    filesystems.push({ mount, totalBytes: total, freeBytes: free });
  }
  return filesystems;
}

async function readWindowsVitals(deps: ManagerVitalsDeps): Promise<Omit<ManagerVitals, "sampledAt">> {
  const [memory, filesystems] = await Promise.allSettled([measureMemory(deps, "win32"), measureFilesystems(deps, "win32")]);
  const unavailable: NonNullable<ManagerVitals["unavailable"]> = { loadAverage: "unsupported" };
  if (memory.status === "rejected") unavailable.memory = "unmeasurable";
  if (filesystems.status === "rejected") unavailable.filesystems = "unmeasurable";
  return {
    cpu: {}, unavailable,
    ...(memory.status === "fulfilled" ? { memory: memory.value } : {}),
    ...(filesystems.status === "fulfilled" ? { filesystems: filesystems.value } : {}),
  };
}

export interface ComputerVitals extends Resources {
  sampledAt: string;
  cpu: { logicalCount: number; utilisationPercent: number; intervalMs: number; load1?: number; load5?: number; load15?: number };
  uptimeSeconds: number;
}

export interface ComputerVitalsDeps {
  resources: ManagerVitalsDeps;
  cpuTimes(): CpuTimes[];
  wait(): Promise<void>;
  clock(): number;
  uptime(): number;
}

const fixedWindowsRoots = new Map<string, Promise<void>>();
async function requireFixedWindowsRoot(root: string): Promise<void> {
  const key = root.toUpperCase();
  let check = fixedWindowsRoots.get(key);
  if (!check) {
    check = (async () => {
      const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[int]([System.IO.DriveInfo]::new('${root}').DriveType)`], { timeout: 5000, maxBuffer: 1024, windowsHide: true });
      if (stdout.trim() !== "3") refusal("computer vitals excludes non-fixed Windows volumes");
    })().catch((error: unknown) => { fixedWindowsRoots.delete(key); throw error; });
    fixedWindowsRoots.set(key, check);
  }
  await check;
}

async function windowsMounts(): Promise<string[]> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return refusal("computer vitals cannot locate the Windows system volume");
  const home = await realpath(homedir());
  const roots = [...new Set([systemRoot, home].map(path => safeMount(win32.parse(path).root).toUpperCase().replaceAll("/", "\\")))];
  if (roots.some(root => !/^[A-Z]:\\$/.test(root))) refusal("computer vitals requires a local Windows drive root");
  await Promise.all(roots.map(requireFixedWindowsRoot));
  return roots;
}

async function homeMount(): Promise<string[]> {
  if (process.platform === "win32") return windowsMounts();
  const home = await realpath(homedir());
  let mount = home;
  const device = (await stat(home)).dev;
  while (dirname(mount) !== mount && (await stat(dirname(mount))).dev === device) mount = dirname(mount);
  if (process.platform === "darwin") {
    const { stdout } = await promisify(execFile)("/sbin/mount", [], { timeout: 5000, maxBuffer: 1024 * 1024 });
    for (const point of new Set(["/", mount])) {
      const row = stdout.split("\n").find(line => line.includes(` on ${point} (`));
      if (!row || !/\((?:apfs|hfs),/.test(row) || !row.includes(", local")) refusal("computer vitals requires local macOS volumes");
    }
  }
  if (process.platform === "linux") {
    const rows = (await readFile("/proc/self/mountinfo", "utf8")).trim().split("\n");
    const row = rows.map(line => line.split(" ")).find(fields => unescapeMount(fields[4] ?? "") === mount);
    const separator = row?.indexOf("-") ?? -1;
    const fsType = row?.[separator + 1];
    const source = row?.[separator + 2];
    if (!row || separator < 6 || !fsType || !source || (!LOCAL_LINUX_FILESYSTEMS.has(fsType) && fsType !== "overlay" && fsType !== "tmpfs") || source.startsWith("/dev/loop") || mount.startsWith("/run/user/")) refusal("computer vitals excludes remote or transient home volumes");
  }
  return [...new Set(["/", mount === home || mount.startsWith("/home/") || mount.startsWith("/Users/") ? "~" : safeMount(mount)])];
}

const computerDeps: ComputerVitalsDeps = {
  resources: { ...systemDeps, mounts: homeMount, filesystem: mount => systemDeps.filesystem(mount === "~" ? homedir() : mount) },
  ...systemCpu,
  uptime,
};

/** Sample the computer using the same memory and filesystem measurements as Manager vitals. */
export function measureComputerVitals(deps: ComputerVitalsDeps = computerDeps): Promise<ComputerVitals> {
  return sampleComputer(deps, os => measureFilesystems(deps.resources, os));
}

/** One sample for somebody who is looking at this computer now: CPU over the interval that ends with it, and fresh memory and load. The disks are given,
 *  so no program runs and no volume is read for it. */
export function measureWatchedVitals(filesystems: ComputerVitals["filesystems"], intervalMs: number, signal: AbortSignal, deps: ComputerVitalsDeps = computerDeps): Promise<ComputerVitals> {
  return sampleComputer({ ...deps, wait: async () => { await delay(intervalMs, undefined, { signal }); } }, async () => filesystems);
}

async function sampleComputer(deps: ComputerVitalsDeps, disks: (os: NodeJS.Platform) => Promise<ComputerVitals["filesystems"]>): Promise<ComputerVitals> {
  const os = deps.resources.platform();
  if (!(["linux", "darwin", "win32"] as NodeJS.Platform[]).includes(os)) refusal(`computer vitals is unsupported on ${os}`);
  const cpu = await measureCpu(deps);
  const memory = await measureMemory(deps.resources, os);
  const filesystems = await disks(os);
  return { sampledAt: deps.resources.now().toISOString(), cpu: os === "win32" ? cpu : { ...cpu, ...readLoad(deps.resources) },
    memory, filesystems, uptimeSeconds: integer(Math.floor(deps.uptime()), "system uptime") };
}

async function measureCpu(deps: Pick<ComputerVitalsDeps, "cpuTimes" | "wait" | "clock">): Promise<Pick<ComputerVitals["cpu"], "logicalCount" | "utilisationPercent" | "intervalMs">> {
  const start = deps.clock();
  const before = deps.cpuTimes();
  await deps.wait();
  const after = deps.cpuTimes();
  const intervalMs = integer(Math.round(deps.clock() - start), "CPU interval");
  if (!intervalMs || !before.length || before.length > 4096 || before.length !== after.length) refusal("computer vitals CPU observation changed topology or has no interval");
  let total = 0, idle = 0;
  for (let i = 0; i < before.length; i++) {
    for (const key of ["user", "nice", "sys", "idle", "irq"] as const) {
      const delta = integer(after[i]![key], "CPU counter") - integer(before[i]![key], "CPU counter");
      if (delta < 0) refusal("computer vitals CPU counters reset");
      total += delta;
      if (key === "idle") idle += delta;
    }
  }
  if (!Number.isSafeInteger(total) || total <= 0) refusal("computer vitals CPU counters did not advance");
  return { logicalCount: after.length, utilisationPercent: ((total - idle) / total) * 100, intervalMs };
}
