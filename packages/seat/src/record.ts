import { chmodSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export const RECORD_VERSION = 1;

export interface SeatRecord {
  version: number;
  id: string;
  name: string;
  socket: string;
  token: string;
  custodianPid: number;
  childPid: number;
  /** The custodian's process start identity (`/proc/<pid>/stat` starttime), so a later reader can
   *  tell this custodian from an unrelated process that inherited its pid. Absent on a record a
   *  custodian wrote before identity pinning; such a record is never signalled. */
  custodianStart?: string;
  /** The child's process start identity, same rule. Absent on a pinned record when the child had
   *  already exited before the custodian could read it (a failed exec); a reader takes that as gone. */
  childStart?: string;
  /** The boot this record's pids belong to (`/proc/sys/kernel/random/boot_id`). A start token counts
   *  clock ticks SINCE BOOT, so it is only unique within one boot, and custody records outlive a
   *  reboot on disk. Without this, a surviving record could match an unrelated process that reached
   *  the same pid at the same tick after a reboot, and be signalled for it. Absent on a record
   *  written before boot binding; such a record is never signalled. */
  bootId?: string;
  /** Private temporary directories the launch wrote for this seat's child to read (a persona
   *  carrier, an MCP config file). The custodian removes them when its child exits and drops from the
   *  record the ones it removed; any still listed belong to a custodian killed first or could not be
   *  removed, and the reap that proves the seat gone removes them, keeping the record until it has. */
  artifacts?: string[];
  /** The temp dir of the launcher that wrote `artifacts`, which every entry must sit directly under.
   *  Recorded because a reap may run in a successor whose own temp dir differs. */
  artifactRoot?: string;
  /** The space and Manager instance this seat was launched for. Both or neither; a seat without
   *  them refuses a protocol v2 `hello`. */
  space?: string;
  managerInstanceId?: string;
  /** The managed lifecycle passed to this custodian at launch. Older records have no lifecycle pin. */
  lifecycleUid?: string;
}

export function seatId(): string {
  return randomBytes(16).toString("hex");
}

const SEAT_ID = /^[0-9a-f]{32}$/;

/** Every seat id names a directory under the custody root, so it is checked against the shape
 *  {@link seatId} mints before it is ever joined to a path. A reference reaches `reapSeat` and
 *  `loadSeat` from a durable slot row, and an id carrying `..` or a separator would address a
 *  record outside the root. Refuse rather than resolve: an unaddressable reference must not be
 *  reported as a seat that is already forgotten. */
export function assertSeatId(id: string): string {
  if (!isSeatId(id)) throw new Error(`seat id ${JSON.stringify(id)} is not 32 lowercase hex characters; it names a directory under the custody root`);
  return id;
}

/** Whether `id` has the shape {@link seatId} mints, so a directory entry can be told from a seat. */
export function isSeatId(id: string): boolean {
  return SEAT_ID.test(id);
}

export function capabilityToken(): string {
  return randomBytes(32).toString("hex");
}

export function recordPath(root: string, id: string): string {
  return join(root, assertSeatId(id), "record.json");
}

/** Where a custodian records how its child ended, beside the custody record it names. */
export function exitPath(recordFile: string): string {
  return join(dirname(recordFile), "exit.json");
}

export function socketPath(root: string, id: string): string {
  return join(root, assertSeatId(id), "seat.sock");
}

/** This boot's identity. Read at the moment a record is written and again when it is read back: a
 *  start token is ticks since THIS boot, so two records from different boots share a namespace they
 *  cannot distinguish on their own. Undefined where the kernel does not publish it: a record written
 *  then is unbound, and a record read then cannot be tied to this boot, so both are refused rather
 *  than wrongly signalled. */
export function bootToken(): string | undefined {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a failed read below Linux `/proc/<pid>` says that the process or thread has ended: its
 *  folder is gone, or it ended after the file was opened. */
export function processEnded(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

/** Read one Linux `/proc/<pid>/stat` snapshot. The returned fields start at field 3 (`state`)
 *  after the final `) `, because `comm` may contain spaces and parentheses. Undefined when the
 *  entry is absent, unreadable, or malformed. */
export function processStatFields(pid: number): string[] | undefined {
  const read = readStat(pid);
  return read.kind === "fields" ? read.fields : undefined;
}

/** Whether a process with these {@link processStatFields} still runs. Linux lists one as a zombie as soon as its main
 *  thread has ended, also while another of its threads goes on. With one thread left, or none, it only waits for its
 *  parent to collect it. */
export function statRuns(fields: readonly string[]): boolean {
  return !/^[ZX]$/.test(fields[0] ?? "") || Number(fields[17]) > 1;
}

/** The one read of `/proc/<pid>/stat`: its parsed fields, a read that failed, or an entry that does not parse. */
function readStat(pid: number): { kind: "fields"; fields: string[] } | { kind: "unread" } | { kind: "malformed" } {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return { kind: "malformed" };
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return { kind: "unread" };
  }
  const fields = statFields(pid, stat);
  return fields ? { kind: "fields", fields } : { kind: "malformed" };
}

function statFields(pid: number, stat: string): string[] | undefined {
  if (stat.includes("\0")) return undefined;
  const prefix = `${pid} (`;
  if (!stat.startsWith(prefix)) return undefined;
  const after = stat.lastIndexOf(") ");
  if (after < prefix.length) return undefined;
  const rest = stat.slice(after + 2).trim();
  if (rest.length === 0 || /[\r\n]/.test(rest)) return undefined;
  const fields = rest.split(/[ \t]+/);
  if (
    fields.length < 20 ||
    !/^[A-Za-z]$/.test(fields[0]!) ||
    !/^\d+$/.test(fields[1]!) ||
    !/^\d+$/.test(fields[2]!) ||
    !/^\d+$/.test(fields[19]!) ||
    !fields.slice(3, 19).every((f) => /^-?\d+$/.test(f))
  ) {
    return undefined;
  }
  return fields;
}

/** Whether `/proc` is this process's own view: `/proc/self` names this process. */
function ownProcView(): boolean {
  try { return readlinkSync("/proc/self") === String(process.pid); } catch { return false; }
}

/** A process's start token, and whether it was read through this process's own `/proc` view. The view is checked
 *  before and after the read, so a token counts as comparable only when both checks held around it. */
export interface ProcessStart { readonly token: string; readonly comparable: boolean }

/** Read `pid`'s start token, or undefined when its entry cannot be read and parsed. */
export function observeProcessStart(pid: number): ProcessStart | undefined {
  const before = ownProcView();
  const read = readStat(pid);
  if (read.kind !== "fields") return undefined;
  const token = read.fields[19];
  if (token === undefined) return undefined;
  return { token, comparable: before && ownProcView() };
}

/** Whether the process recorded as `pid` with `recorded` start is the same living occurrence, is gone, or cannot be
 *  told. "gone" only on positive evidence: the kernel answering that no such process exists when its entry cannot be
 *  read, or, through this process's own view held before and after the read, a zombie with no thread left running or a
 *  start token that differs from a comparable recorded one. "same" only when a comparable recorded token equals one
 *  read the same way.
 *  Everything else is "unknown". */
export function processIdentity(pid: number, recorded: ProcessStart): "same" | "gone" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  if (!ownProcView()) return "unknown";
  const read = readStat(pid);
  if (read.kind === "unread") {
    try { process.kill(pid, 0); return "unknown"; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown"; }
  }
  if (read.kind !== "fields" || !ownProcView()) return "unknown";
  if (!statRuns(read.fields)) return "gone";
  if (!recorded.comparable) return "unknown";
  return read.fields[19] === recorded.token ? "same" : "gone";
}

/** The Linux process start token: `/proc/<pid>/stat` field 22 (starttime, in clock ticks since
 *  boot), parsed after the final `)` because comm may hold spaces and parentheses. A zombie still
 *  reports it, so a child that exited before its custodian reaped it is still readable. Undefined
 *  when the pid has no `/proc` entry. */
export function processStartToken(pid: number): string | undefined {
  return processStatFields(pid)?.[19];
}

export function writeRecord(path: string, record: SeatRecord): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writePrivate(path, `${JSON.stringify(record)}\n`);
  chmodSync(dirname(path), 0o700);
}

/**
 * Open `path` as this user's private file, mode 0o600 when the open creates it. The open never follows
 * a final symlink and never waits on a FIFO. Anything but this user's regular file is refused with
 * code `EPERM` and left unchanged; an owned file is set to 0o600 through the descriptor. This package
 * depends on nothing else in the repo, so it keeps its own copy of core's private open.
 */
function openPrivate(path: string, flags: number): number {
  let fd: number;
  try {
    fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw notPrivate(path, "is a symlink");
    throw e;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw notPrivate(path, "is not a regular file");
    if (info.uid !== process.getuid!()) throw notPrivate(path, `is owned by uid ${info.uid}, not this user`);
    fchmodSync(fd, 0o600);
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

function notPrivate(path: string, why: string): NodeJS.ErrnoException {
  const refused: NodeJS.ErrnoException = new Error(`refusing to write "${path}": it ${why}; it was left unchanged`);
  refused.code = "EPERM";
  return refused;
}

/** Replace a private file's bytes under {@link openPrivate}'s rule. */
export function writePrivate(path: string, data: string): void {
  const fd = openPrivate(path, constants.O_WRONLY | constants.O_CREAT);
  try {
    ftruncateSync(fd);
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** Append to a private log under {@link openPrivate}'s rule. */
export function appendPrivate(path: string, data: string): void {
  const fd = openPrivate(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

export function readRecord(path: string): SeatRecord {
  return parseSeatRecord(readFileSync(path, "utf8"));
}

/** The record a custody file's text holds, or a throw naming the first field that is wrong. */
export function parseSeatRecord(text: string): SeatRecord {
  const raw = JSON.parse(text) as Partial<SeatRecord>;
  if (raw.version !== RECORD_VERSION) throw new Error(`unsupported seat record version ${String(raw.version)}`);
  if (typeof raw.id !== "string" || raw.id.length === 0) throw new Error("seat record missing id");
  if (typeof raw.name !== "string" || raw.name.length === 0) throw new Error("seat record missing name");
  if (typeof raw.socket !== "string" || raw.socket.length === 0) throw new Error("seat record missing socket");
  if (typeof raw.token !== "string" || raw.token.length === 0) throw new Error("seat record missing token");
  if (typeof raw.custodianPid !== "number" || !Number.isInteger(raw.custodianPid)) throw new Error("seat record missing custodianPid");
  if (typeof raw.childPid !== "number" || !Number.isInteger(raw.childPid)) throw new Error("seat record missing childPid");
  if (raw.custodianStart !== undefined && (typeof raw.custodianStart !== "string" || raw.custodianStart.length === 0))
    throw new Error("seat record custodianStart is not a start token");
  if (raw.childStart !== undefined && (typeof raw.childStart !== "string" || raw.childStart.length === 0))
    throw new Error("seat record childStart is not a start token");
  if (raw.bootId !== undefined && (typeof raw.bootId !== "string" || raw.bootId.length === 0))
    throw new Error("seat record bootId is not a boot identity");
  if (raw.artifacts !== undefined && (!Array.isArray(raw.artifacts) || raw.artifacts.some((a) => typeof a !== "string" || a.length === 0)))
    throw new Error("seat record artifacts is not a list of paths");
  if (raw.artifactRoot !== undefined && (typeof raw.artifactRoot !== "string" || raw.artifactRoot.length === 0))
    throw new Error("seat record artifactRoot is not a path");
  if ((raw.space === undefined) !== (raw.managerInstanceId === undefined)) throw new Error("seat record carries half an assignment");
  if (raw.space !== undefined && (typeof raw.space !== "string" || raw.space.length === 0)) throw new Error("seat record space is not a name");
  if (raw.managerInstanceId !== undefined && (typeof raw.managerInstanceId !== "string" || raw.managerInstanceId.length === 0))
    throw new Error("seat record managerInstanceId is not an instance id");
  if (raw.lifecycleUid !== undefined && (raw.managerInstanceId === undefined || typeof raw.lifecycleUid !== "string" || !/^[a-z0-9]{26,32}$/.test(raw.lifecycleUid)))
    throw new Error("seat record lifecycleUid is not a lifecycle of an assigned seat");
  return {
    version: RECORD_VERSION,
    id: raw.id,
    name: raw.name,
    socket: raw.socket,
    token: raw.token,
    custodianPid: raw.custodianPid,
    childPid: raw.childPid,
    ...(raw.custodianStart !== undefined ? { custodianStart: raw.custodianStart } : {}),
    ...(raw.childStart !== undefined ? { childStart: raw.childStart } : {}),
    // Carried, not re-read from this process: a record read on another boot must still say which
    // boot its pids came from, which is the whole point of the stamp.
    ...(raw.bootId !== undefined ? { bootId: raw.bootId } : {}),
    ...(raw.artifacts !== undefined ? { artifacts: raw.artifacts } : {}),
    ...(raw.artifactRoot !== undefined ? { artifactRoot: raw.artifactRoot } : {}),
    ...(raw.space !== undefined && raw.managerInstanceId !== undefined ? { space: raw.space, managerInstanceId: raw.managerInstanceId } : {}),
    ...(raw.lifecycleUid === undefined ? {} : { lifecycleUid: raw.lifecycleUid }),
  };
}
