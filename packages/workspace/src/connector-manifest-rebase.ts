import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { CorruptExtensionsManifestError, parseExtensionsManifestBytes } from "./extensions.js";

/**
 * A seeded entry records its spec as an absolute path into the copy it was seeded in (`<copy>/seed/store/...`), and
 * the seed checks that spec against this copy's store. Rewrite those specs to the new copy, so the copy reads as
 * its own and a later check does not take every built-in for damaged.
 *
 * The inventory is read the way the loader reads it. An unreadable file stops the write, as it stops the loader.
 * Bytes the loader would call corrupt are left exactly as they are, so the seed's repair quarantines them byte for
 * byte. Only a spec that is a strict descendant of the source copy changes: compared after normalizing, under either
 * spelling of the config folder (its protected alias or its physical path), without following any link below it.
 */
export function rebaseCopiedManifest(path: string, from: string, to: string): void {
  // Read it as the loader does, a regular file checked after a nonblocking open, and never through a link. A link
  // or a non-regular file is not read and is left exactly as copied, for the seed's repair to handle.
  if (process.platform === "win32" && !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return;
    throw error;
  }
  let bytes: Buffer | undefined;
  try { if (fstatSync(fd).isFile()) bytes = readFileSync(fd); }
  finally { closeSync(fd); }
  if (!bytes) return;
  let manifest: ReturnType<typeof parseExtensionsManifestBytes>;
  try { manifest = parseExtensionsManifestBytes(bytes, path); }
  catch (error) {
    if (error instanceof CorruptExtensionsManifestError) return;
    throw error;
  }
  const config = resolve(globalConfigDir());
  const physical = realpathSync.native(config);
  const tail = relative(config, from);
  const sources = [...new Set([from, join(physical, tail)])];
  let changed = false;
  const extensions = manifest.extensions.map(entry => {
    if (typeof entry.spec !== "string" || !isAbsolute(entry.spec)) return entry;
    const rest = sources.map(source => descendantPart(source, entry.spec as string)).find(part => part !== undefined);
    // A spec that reaches its target through a link inside the copy (a local extension linked in from elsewhere)
    // keeps its spelling: its target is not part of the copy.
    if (rest === undefined || throughLink(from, rest)) return entry;
    changed = true;
    return { ...entry, spec: join(to, rest) };
  });
  if (!changed) return;
  const pending = `${path}.${randomBytes(8).toString("hex")}`;
  writeFileSync(pending, `${JSON.stringify({ ...manifest, extensions }, null, 2)}\n`, { flag: "wx", mode: lstatSync(path).mode & 0o777 });
  renameSync(pending, path);
}

/** The part of `path` below `root` when `path` is a strict descendant of it after normalizing (no `..` escape),
 *  compared case-insensitively on Windows. No link is followed: a spec reaching outside through a link below the
 *  copy is spelled outside it and is left as it is. */
function descendantPart(root: string, path: string): string | undefined {
  const fold = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const rel = relative(fold(resolve(root)), fold(resolve(path)));
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  // Keep the spec's own spelling below the root.
  return resolve(path).slice(resolve(path).length - rel.length);
}

/** Whether a path below `root` passes through a link, or a part of it is missing, read without following links. */
function throughLink(root: string, rest: string): boolean {
  let at = root;
  for (const part of rest.split(sep).filter(Boolean)) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return true;
  }
  return false;
}
