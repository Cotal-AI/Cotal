import { randomBytes } from "node:crypto";
import { lstatSync, opendirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

type ReadRecord = (path: string, limit: number) => Buffer | undefined;

const VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const record = (sets: string) => join(sets, "sizes.json");

export function formatBytes(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

/** Bytes a private tree uses on disk. `step` runs before each entry and throws to stop the walk. */
export function setBytes(path: string, step: () => void): number {
  step();
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return stat.blocks * 512;
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) throw new Error("connector size is unavailable");
  let size = stat.blocks * 512;
  const dir = opendirSync(path);
  try {
    for (let child = dir.readSync(); child; child = dir.readSync()) size += setBytes(join(path, child.name), step);
  } finally { dir.closeSync(); }
  return size;
}

/** Sizes the cleanup recorded for older sets, by version. A missing or unreadable record has none. */
function recordedSetSizes(sets: string, read: ReadRecord): Map<string, number> {
  try {
    const bytes = read(record(sets), 64 * 1024);
    const value: unknown = bytes && JSON.parse(bytes.toString("utf8"));
    const sizes = (value as { v?: unknown; sizes?: unknown } | undefined)?.v === 1 ? (value as { sizes: unknown }).sizes : undefined;
    if (!sizes || typeof sizes !== "object" || Array.isArray(sizes)) return new Map();
    return new Map(Object.entries(sizes).filter((row): row is [string, number] => VERSION.test(row[0]) && Number.isSafeInteger(row[1]) && row[1] >= 0));
  } catch { return new Map(); }
}

/**
 * Record the size of each set that stayed, beside the selection record and never inside a set, so a later
 * report needs neither a walk nor a process scan. A recorded size is reused, since a replaced set does not
 * change; a removed set drops out. The caller holds the update closure.
 */
export function recordSetSizes(sets: string, stayed: readonly string[], read: ReadRecord, step: () => void): ReadonlyMap<string, number> {
  const previous = recordedSetSizes(sets, read), sizes = new Map<string, number>();
  for (const path of stayed) {
    const version = basename(path);
    try { sizes.set(version, previous.get(version) ?? setBytes(path, step)); }
    catch { /* The next cleanup measures it again. */ }
  }
  if (!sizes.size) { rmSync(record(sets), { force: true }); return sizes; }
  const pending = join(sets, `.sizes-${randomBytes(8).toString("hex")}`);
  try {
    writeFileSync(pending, JSON.stringify({ v: 1, sizes: Object.fromEntries(sizes) }), { flag: "wx", mode: 0o600 });
    renameSync(pending, record(sets));
  } finally { rmSync(pending, { force: true }); }
  return sizes;
}

/** One line for this installation's older sets: how many, how much disk they use, and what to do about them. */
export function olderSetsSummary(sets: string, versions: readonly string[], read: ReadRecord, step: () => void, next: string): string | undefined {
  if (!versions.length) return;
  const recorded = recordedSetSizes(sets, read);
  let total = 0, measured = 0;
  for (const version of versions) {
    try { total += recorded.get(version) ?? setBytes(join(sets, version), step); measured++; }
    catch { /* Reported as a lower bound. */ }
  }
  const one = versions.length === 1;
  const size = !measured ? `${one ? "is" : "are"} kept on disk`
    : `${one ? "uses" : "use"} ${measured < versions.length ? "at least " : ""}${formatBytes(total)} on disk`;
  return `${versions.length} older connector ${one ? "set" : "sets"} ${size}. ${next}`;
}
