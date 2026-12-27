import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { darwinProcessBinding, type DarwinCoalitionProcess } from "./darwin-process.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const COUNTER = /^[1-9]\d{0,19}$/;
const fdRead = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const pause = new Int32Array(new SharedArrayBuffer(4));

export interface WorkReservation { id: string; label: string; machine: string; boot: string; domain: string; directory: string; inode: string }
export interface WorkIdentity extends DarwinCoalitionProcess { relayPid: number; relayVersion: number; label: string }
export const workSocketDirectory = (label: string) => `/private/tmp/${label}`;

export function workHost() {
  const { machine, boot } = darwinProcessBinding().hostIdentity();
  if (!hostId(machine) || !hostId(boot)) throw new Error("macOS did not report this computer's machine and boot identity");
  return { machine: machine.toLowerCase(), boot: boot.toLowerCase() };
}

export function workDirectory(root: string, id: string): string {
  if (!ID.test(id)) throw new Error("invalid macOS work ID");
  return resolve(root, "darwin-work-closure", id);
}

function verifyPrivate(stat: Stats, directory: boolean): void {
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) {
    throw new Error("the macOS work record is not private to this user");
  }
}

export function reserve(directory: string, domain: string): WorkReservation {
  const host = workHost();
  const parent = dirname(directory);
  mkdirSync(parent, { mode: 0o700, recursive: true });
  verifyPrivate(lstatSync(parent), true);
  // Keep the reservation even if some later step fails. A launch reference is never reused.
  mkdirSync(directory, { mode: 0o700 });
  const reservation = { ...host, ...directoryIdentity(directory), id: basename(directory), domain, label: `ai.cotal.work.${randomUUID()}` };
  publish(directory, "reservation", reservation);
  syncDirectory(parent);
  return reservation;
}

function directoryIdentity(path: string) {
  return { directory: realpathSync.native(path), inode: lstatSync(path, { bigint: true }).ino.toString() };
}

const hostId = (value: unknown) => typeof value === "string" && UUID.test(value) && value !== "00000000-0000-0000-0000-000000000000";

function syncDirectory(directory: string): void {
  const fd = openSync(directory, fdRead | constants.O_DIRECTORY);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

export function publish(directory: string, filename: string, value: unknown): void {
  const path = join(directory, filename);
  const pending = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(value)}\n`);
    fsyncSync(fd);
    renameSync(pending, path);
    syncDirectory(directory);
    // The launcher waits for a separate marker. An identity rename alone cannot release work.
    if (filename === "identity" || filename === "reservation") darwinProcessBinding().workFlush(fd);
  } finally {
    closeSync(fd);
    try { unlinkSync(pending); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

export function readWork(directory: string, filename: string): Record<string, unknown> | undefined {
  let fd: number;
  try { fd = openSync(join(directory, filename), fdRead); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const stat = fstatSync(fd);
    verifyPrivate(stat, false);
    if (stat.size > 4 * 1024 * 1024) throw new Error("record is too large");
    const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("record is not an object");
    return data as Record<string, unknown>;
  } catch (cause) { throw new Error(`the macOS work ${filename} record is damaged or unreadable`, { cause }); }
  finally { closeSync(fd); }
}

export function readReservation(directory: string): WorkReservation {
  const data = readWork(directory, "reservation");
  if (data?.id !== basename(directory) || typeof data.label !== "string" || !data.label.startsWith("ai.cotal.work.") ||
      typeof data.directory !== "string" || !counter(data.inode) ||
      !UUID.test(data.label.slice("ai.cotal.work.".length)) || !hostId(data.machine) || !hostId(data.boot) ||
      String(data.machine).toLowerCase() !== data.machine || String(data.boot).toLowerCase() !== data.boot ||
      (data.domain !== `gui/${process.getuid!()}` && data.domain !== `user/${process.getuid!()}`)) {
    throw new Error("the macOS work reservation is missing, damaged, or belongs to another user");
  }
  return data as unknown as WorkReservation;
}

export function verifyWorkLocation(directory: string, reservation: WorkReservation): void {
  const saved = directoryIdentity(directory);
  if (saved.directory !== reservation.directory || saved.inode !== reservation.inode) {
    throw new Error("the macOS work record was copied from another location");
  }
}

const processNumber = (n: unknown, limit: number) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= limit;
const counter = (s: unknown) => typeof s === "string" && COUNTER.test(s) && BigInt(s) <= 0xffffffffffffffffn;

export function readProcess(directory: string, name: "launcher" | "relay"): DarwinCoalitionProcess | undefined {
  const data = readWork(directory, name);
  if (!data) return undefined;
  if (!processNumber(data.pid, 0x7fffffff) || !processNumber(data.version, 0xffffffff) || !counter(data.unique) || !counter(data.coalition)) {
    throw new Error(`the macOS work ${name} record is damaged`);
  }
  return data as unknown as DarwinCoalitionProcess;
}

export function readIdentity(directory: string, reservation: WorkReservation): WorkIdentity | undefined {
  const data = readWork(directory, "identity");
  if (data === undefined) return undefined;
  if (data.label !== reservation.label || data.machine !== reservation.machine || data.boot !== reservation.boot ||
      data.id !== reservation.id || data.domain !== reservation.domain || data.directory !== reservation.directory || data.inode !== reservation.inode ||
      !processNumber(data.pid, 0x7fffffff) || !counter(data.unique) || !counter(data.coalition) ||
      !processNumber(data.version, 0xffffffff) || !processNumber(data.relayPid, 0x7fffffff) || !processNumber(data.relayVersion, 0xffffffff)) {
    throw new Error("the macOS work identity is damaged or belongs to another run");
  }
  return data as unknown as WorkIdentity;
}

export function withWorkLock<T>(directory: string, operation: () => T): T {
  verifyPrivate(lstatSync(dirname(directory)), true);
  verifyPrivate(lstatSync(directory), true);
  const fd = openSync(join(directory, "reservation"), fdRead);
  try {
    verifyPrivate(fstatSync(fd), false);
    const end = Date.now() + 8_000;
    while (!darwinProcessBinding().workLock(fd)) {
      if (Date.now() >= end) throw new Error("another process is still updating the macOS work record");
      Atomics.wait(pause, 0, 0, 20);
    }
    return operation();
  } finally { closeSync(fd); }
}
