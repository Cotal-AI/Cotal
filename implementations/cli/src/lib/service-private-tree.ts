import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { join } from "node:path";
import { CommandFailure, protectedLocalDirectory } from "@cotal-ai/workspace";

/** Each connector set, and everything else in the private home taken together, is bounded on its own; the whole home
 *  is bounded again. The bounds keep the walk and its inventory finite; they are not a disk quota. */
const PART = { entries: 20_000, bytes: 1024 * 1024 * 1024 };
const TOTAL = { entries: 160_000, bytes: 8 * 1024 * 1024 * 1024 };
/** A connector set's directory under the private home, as the walk names it. Only a directory at this name opens a
 *  set; a link or file there, like everything else, counts toward the outside part. */
const SET_DIRECTORY = /^\.\/config\/cotal\/installs\/[0-9a-f]{64}\/sets\/\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const ENTRY_CENSUS = "the private unit store exceeds its bounded entry census";
const BYTE_CENSUS = "the private unit store exceeds its bounded byte census";

/** Entry and byte counts per part and for the whole home. Each add refuses past either bound, except that `exempt`, a
 *  part a recovery names, is held only to the total: its walk and every other check still run over all of it. */
function census(exempt?: string) {
  const parts = new Map<string, { entries: number; bytes: number }>(), total = { entries: 0, bytes: 0 };
  const of = (part: string) => parts.get(part) ?? parts.set(part, { entries: 0, bytes: 0 }).get(part)!;
  return {
    entry(part: string): void {
      const counts = of(part);
      if (++counts.entries > PART.entries && part !== exempt || ++total.entries > TOTAL.entries) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", ENTRY_CENSUS);
    },
    fits(part: string, size: number): void {
      if (size > PART.bytes - of(part).bytes && part !== exempt || size > TOTAL.bytes - total.bytes) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", BYTE_CENSUS);
    },
    add(part: string, count: number): void { of(part).bytes += count; total.bytes += count; },
    /** Whether one more set as large as the largest present would still fit the total. */
    roomForLargestSet(): boolean {
      const sets = [...parts].filter(([part]) => part !== "").map(([, counts]) => counts);
      const largest = { entries: Math.max(0, ...sets.map(row => row.entries)), bytes: Math.max(0, ...sets.map(row => row.bytes)) };
      return total.entries + largest.entries <= TOTAL.entries && total.bytes + largest.bytes <= TOTAL.bytes;
    },
  };
}

/** Bind a private seed tree without following package-manager symlinks. This is an ownership
 *  fingerprint for later removal, not a claim that seeded code or external link targets are safe. */
function scanPrivateSystemdTree(root: string, recovering?: { key: string; version: string }) {
  if (process.platform !== "linux" || process.getuid === undefined || constants.O_NOFOLLOW === undefined || constants.O_NONBLOCK === undefined) throw new CommandFailure("refused", "UNSUPPORTED", "private unit tree inspection requires Linux no-follow file reads");
  protectedLocalDirectory(root);
  const owner = process.getuid();
  const digest = createHash("sha256");
  const inventory: { path: string; stat: Stats; kind: "directory" | "file" | "link" }[] = [];
  const counts = census(recovering && `./config/cotal/installs/${recovering.key}/sets/${recovering.version}`);
  const visit = (path: string, name: string, outer: string): void => {
    const before = lstatSync(path);
    const part = before.isDirectory() && SET_DIRECTORY.test(name) ? name : outer;
    counts.entry(part);
    if (before.uid !== owner || !before.isSymbolicLink() && (before.mode & 0o022) !== 0) throw new CommandFailure("refused", "PERMISSION_DENIED", "the private unit store includes an unowned or group-writable physical entry");
    digest.update(name).update("\0").update(String(before.mode & 0o777)).update("\0");
    if (before.isSymbolicLink()) {
      const target = readlinkSync(path);
      if (target.length > 4096) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "a private unit store link exceeds its bounded source");
      digest.update("link\0").update(target).update("\0");
    } else if (before.isDirectory()) {
      digest.update("directory\0");
      for (const child of readdirSync(path).sort()) visit(join(path, child), `${name}/${child}`, part);
    } else if (before.isFile()) {
      counts.fits(part, before.size);
      let fd: number;
      try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch { throw new CommandFailure("refused", "CONFLICT", "a private unit source could not be opened as an unchanged regular file"); }
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new CommandFailure("refused", "CONFLICT", "a private unit file changed before its exact read");
        const content = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024);
        let count = 0;
        for (;;) {
          const read = readSync(fd, buffer, 0, buffer.length, null);
          if (!read) break;
          count += read;
          if (count > before.size) throw new CommandFailure("refused", "CONFLICT", "a private unit file grew during its bounded read");
          content.update(buffer.subarray(0, read));
        }
        const after = fstatSync(fd);
        if (count !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new CommandFailure("refused", "CONFLICT", "a private unit file changed during its exact read");
        counts.add(part, count);
        digest.update("file\0").update(String(count)).update("\0").update(content.digest("hex")).update("\0");
      } finally { closeSync(fd); }
    } else throw new CommandFailure("refused", "SCHEMA_INVALID", "the private unit store includes an unsupported filesystem entry");
    const after = lstatSync(path);
    if (after.dev !== before.dev || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.mode !== before.mode || after.size !== before.size) throw new CommandFailure("refused", "CONFLICT", "the private unit store changed during its ownership census");
    inventory.push({ path, stat: after, kind: before.isDirectory() ? "directory" : before.isSymbolicLink() ? "link" : "file" });
  };
  visit(root, ".", "");
  return { sha256: digest.digest("hex"), inventory, roomForLargestSet: counts.roomForLargestSet() };
}

export function fingerprintPrivateSystemdTree(root: string): string {
  return scanPrivateSystemdTree(root).sha256;
}

/** The fingerprint, and whether the store can take one more connector set as large as its largest within the total.
 *  `recovering` names the set a retained reseed is finishing, from that action's generation and the seed's key, never from
 *  the tree; only that set's own bound is lifted, and only for this inspection. */
export function inspectPrivateSystemdTree(root: string, recovering?: { key: string; version: string }): { sha256: string; roomForLargestSet: boolean } {
  const { sha256, roomForLargestSet } = scanPrivateSystemdTree(root, recovering);
  return { sha256, roomForLargestSet };
}

/** Delete only an unchanged bounded owned tree, child first. Symlinks are unlinked, never
 *  traversed. A failure after the first unlink is an unknown partial effect for the caller's
 *  retained uninstall intent; there is no automatic recursive retry. */
export function removePrivateSystemdTree(root: string, expectedSha256: string): void {
  const captured = scanPrivateSystemdTree(root);
  if (captured.sha256 !== expectedSha256) throw new CommandFailure("refused", "CONFLICT", "the private unit store differs from its saved source digest; no child was removed");
  for (const { path, stat, kind } of captured.inventory) {
    const current = lstatSync(path);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.mode !== stat.mode || current.uid !== stat.uid || kind !== "directory" && (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the private unit tree changed during removal; later entries were not touched");
    if (kind === "directory") rmdirSync(path);
    else unlinkSync(path);
  }
}
