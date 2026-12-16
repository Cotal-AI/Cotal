import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseHoldDisplay } from "./hold.js";
import { unsupportedTransport } from "./protocol.js";
import { bootToken, isSeatId, parseSeatRecord, recordPath, type SeatRecord } from "./record.js";
import { fromEarlierBoot, identityVerdict, unprovedIdentity } from "./reap.js";

/** One held seat as a display reader sees it: the Manager instance it waits for, its lifecycle, and the identity of the child it holds (its pid and the start token read for it). */
export interface HeldSeat { readonly instanceId: string; readonly lifecycleUid: string; readonly childPid: number; readonly childStart: string }

/** What the census says. `read` is a complete answer: every record was read, none was refused, and the held seats are listed
 *  once per record. `unknown` is never a lower count: the answer is whatever could not be read, in one closed word. */
export type HeldSeatsRead =
  | { readonly state: "read"; readonly held: readonly HeldSeat[] }
  | { readonly state: "unknown"; readonly why: "over-records" | "over-size" | "over-time" | "unreadable" | "unproved" };

/** Every bound is required. This package picks no number for its caller. */
export interface HeldSeatsLimits {
  /** At most this many custody records are read; more than this is `over-records`. */
  readonly maxRecords: number;
  /** At most this many bytes of one file are read; a larger file is `over-size`. */
  readonly maxFileBytes: number;
  /** The whole census races a real timer of this many milliseconds. A read that hangs is abandoned, not cancelled. */
  readonly timeoutMs: number;
}

type FileRead = { readonly kind: "text"; readonly text: string } | { readonly kind: "absent" } | { readonly kind: "over-size" } | { readonly kind: "refused" };

/** One file of the custody root, opened without following a link and without waiting on a FIFO, and read only if it is this
 *  user's regular file with no group or other permission and at most `maxBytes` long. The checks run on the open descriptor. */
async function readFileBounded(path: string, maxBytes: number): Promise<FileRead> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "refused" };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) return { kind: "refused" };
    if (info.size > maxBytes) return { kind: "over-size" };
    const buffer = Buffer.alloc(info.size);
    let got = 0;
    while (got < info.size) {
      const { bytesRead } = await handle.read(buffer, got, info.size - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return { kind: "text", text: buffer.subarray(0, got).toString("utf8") };
  } catch {
    return { kind: "refused" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function census(root: string, limits: HeldSeatsLimits, expired: () => boolean): Promise<HeldSeatsRead> {
  let ids: string[];
  try {
    ids = (await readdir(root)).filter(isSeatId).sort();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { state: "read", held: [] } : { state: "unknown", why: "unreadable" };
  }
  if (ids.length > limits.maxRecords) return { state: "unknown", why: "over-records" };
  const boot = bootToken();
  const held: HeldSeat[] = [];
  for (const id of ids) {
    if (expired()) return { state: "unknown", why: "over-time" };
    const file = await readFileBounded(recordPath(root, id), limits.maxFileBytes);
    if (file.kind === "over-size") return { state: "unknown", why: "over-size" };
    if (file.kind !== "text") return { state: "unknown", why: "unreadable" };
    let record: SeatRecord;
    try { record = parseSeatRecord(file.text); } catch { return { state: "unknown", why: "unreadable" }; }
    if (unprovedIdentity(id, record, boot) !== undefined) return { state: "unknown", why: "unproved" };
    if (fromEarlierBoot(record, boot!)) continue;
    const childStart = record.childStart;
    if (childStart === undefined || identityVerdict(record.childPid, childStart) !== "live") continue;
    const hold = await readFileBounded(join(root, id, "hold.json"), limits.maxFileBytes);
    if (hold.kind === "absent") continue;
    if (hold.kind === "over-size") return { state: "unknown", why: "over-size" };
    if (hold.kind !== "text") return { state: "unknown", why: "unreadable" };
    const shown = parseHoldDisplay(hold.text);
    if (shown === undefined) return { state: "unknown", why: "unreadable" };
    if (!shown.ended) held.push({ instanceId: shown.instanceId, lifecycleUid: shown.lifecycleUid, childPid: record.childPid, childStart });
  }
  return { state: "read", held };
}

/**
 * The seats under a custody root that a custodian still holds for the next claim, read for display only: no record is changed, no
 * process is signalled and nothing is decided from the answer. A record that cannot be read, a seat whose identity proves nothing, a file
 * over `maxFileBytes`, more than `maxRecords` records, or a census that runs past `timeoutMs` answers `unknown`, never a lower count.
 * The liveness check of a seat's child is the same synchronous read of its `/proc` entry that {@link drainSeats} makes, so it runs on the
 * caller's event loop and the timer cannot cut it short.
 */
export async function readHeldSeats(root: string, limits: HeldSeatsLimits): Promise<HeldSeatsRead> {
  if (process.platform !== "linux") throw unsupportedTransport();
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`readHeldSeats needs a positive whole number for ${name}`);
  }
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<HeldSeatsRead>((resolve) => {
    timer = setTimeout(() => { expired = true; resolve({ state: "unknown", why: "over-time" }); }, limits.timeoutMs);
  });
  try {
    return await Promise.race([census(root, limits, () => expired), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
