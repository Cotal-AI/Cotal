import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeCotalDir, isDiskFull, readUpdateSettings, saveUpdateSettings } from "@cotal-ai/workspace";
import { DAEMON_PROTOCOL_VERSION } from "./endpoint.js";
import type { DaemonStatus } from "./protocol.js";
import type { ObserveWrite } from "./write-observation.js";

function deviceOf(folder: string): bigint | undefined {
  try { return statSync(folder, { bigint: true }).dev; } catch { return undefined; }
}

function destinationDevice(folder: string): bigint | undefined {
  const stat = statSync(folder, { bigint: true, throwIfNoEntry: false });
  if (stat) return stat.dev;
  const parent = dirname(folder);
  return parent === folder ? undefined : destinationDevice(parent);
}

function makeProbeDirectory(folder: string, device: bigint): string {
  const current = statSync(folder, { bigint: true, throwIfNoEntry: false });
  if (current && current.dev !== device) throw new Error("disk probe crossed a filesystem boundary");
  if (!current) {
    const parent = dirname(folder);
    if (parent === folder) throw new Error("disk probe destination is unavailable");
    return makeProbeDirectory(parent, device);
  }
  try { return mkdtempSync(join(folder, ".disk-full-probe-")); }
  catch (error) {
    // A failed mkdir can leave part of the record path absent. Probe its nearest parent.
    const parent = dirname(folder);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === folder) throw error;
    return makeProbeDirectory(parent, device);
  }
}

function probeWrite(folder: string, device: bigint): void {
  const probe = makeProbeDirectory(folder, device);
  try {
    if (deviceOf(probe) !== device) throw new Error("disk probe crossed a filesystem boundary");
    writeFileSync(join(probe, "probe"), "1", { mode: 0o600, flag: "wx" });
  }
  finally { rmSync(probe, { recursive: true, force: true }); }
}

/** One flag on the wire, backed by the destinations that could not be written. An unrelated
 * successful write, free-space estimate or read is not evidence that a destination recovered. */
export function createDiskFullState(notify: () => void) {
  const pending = new Map<string, bigint | undefined>();
  const full = () => pending.size > 0;
  const observe: ObserveWrite = (error, folder) => {
    if (!isDiskFull(error)) return;
    const wasFull = full();
    if (!pending.has(folder)) {
      let device: bigint | undefined;
      try { device = destinationDevice(folder); } catch { /* No probe without a known device. */ }
      pending.set(folder, device);
    }
    if (!wasFull) notify();
  };
  const clear = (folder: string) => { if (pending.delete(folder) && !full()) notify(); };
  const wrote = (folder: string) => {
    const device = pending.get(folder);
    if (device !== undefined && deviceOf(folder) !== device) return;
    clear(folder);
  };
  const recheck = () => {
    for (const [folder, device] of pending) {
      if (device === undefined) continue; // Only an actual destination write can prove recovery.
      try { probeWrite(folder, device); }
      catch { continue; }
      clear(folder);
    }
  };
  return {
    full, observe, wrote, recheck,
    guard<T>(folder: string, write: () => T): T {
      try {
        const result = write();
        wrote(folder);
        return result;
      } catch (error) {
        observe(error, folder);
        throw error;
      }
    },
    startRecheck(): () => void {
      const timer = setInterval(recheck, 60_000);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

type DiskFullState = ReturnType<typeof createDiskFullState>;

/** One atomic publication for a request that changes either or both preferences. */
export function updateDaemonSettings(disk: DiskFullState, { auto, notify }: { auto?: boolean; notify?: boolean }): void {
  const settings = readUpdateSettings();
  if (auto === undefined && notify === undefined) return;
  disk.guard(homeCotalDir(), () => saveUpdateSettings({ v: 1, auto: auto ?? settings.auto, notify: notify ?? settings.notify }));
}

export function diskFullRefusal(op: string) {
  const message = op === "name" || op === "update-settings"
    ? "The disk is full, so this change wasn't saved. Free up space on this computer, then try again."
    : ["status", "manager-status", "service-status", "update-check", "connect-check"].includes(op)
      ? "Cotal couldn't complete this because the disk is full. Free up space on this computer, then try again."
      : "The disk is full, so Cotal can't tell whether this change was saved. Free up space on this computer, then try again.";
  return { code: "OPERATION_FAILED" as const, message, remedy: "free up space on this computer, then run the same command again" };
}

/** Assemble the one DaemonStatus frame every surface reads, keeping the disk-full field with the
 *  rest of the shared state so no caller computes it separately. */
export function daemonStatusFrame(parts: {
  diskFull: boolean;
  update: (() => NonNullable<DaemonStatus["update"]>) | undefined;
  version: string;
  startedAt: Date;
  generation: DaemonStatus["generation"];
  vitals: DaemonStatus["vitals"];
  vitalsError: string | undefined;
  computer: string | undefined;
  computerNameWarning: string | undefined;
  managers: NonNullable<DaemonStatus["managers"]>;
  account: DaemonStatus["account"];
}): DaemonStatus {
  return {
    vitals: parts.vitals,
    vitalsError: parts.vitalsError,
    computer: parts.computer,
    ...(parts.computerNameWarning ? { computerNameWarning: parts.computerNameWarning } : {}),
    ...(parts.diskFull ? { diskFull: true } : {}),
    state: "ready",
    protocol: DAEMON_PROTOCOL_VERSION,
    version: parts.version,
    pid: process.pid,
    startedAt: parts.startedAt.toISOString(),
    uptimeMs: Date.now() - parts.startedAt.getTime(),
    managers: parts.managers,
    account: parts.account,
    ...(parts.update ? { update: parts.update() } : {}),
    ...(parts.generation ? { generation: parts.generation } : {}),
  };
}
