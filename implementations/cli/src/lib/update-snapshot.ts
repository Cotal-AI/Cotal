import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensureDirNoSymlink, globalConfigDir } from "@cotal-ai/core";
import { assertUpdateRecoveryFits, claimExtensionMutationLock, connectorConfigDir, copyConnectorTree, protectedResolvedDirectory, readUpdateRecovery, updateSnapshotConfig, updateSnapshotEntries, writeUpdateRecovery } from "@cotal-ai/workspace";
import { claimExtensionMutation } from "./ext-mutation.js";
import { acquireReconcileLock } from "../seed/lock.js";

export interface UpdateSnapshot {
  readonly path: string;
  restore(): void;
  discard(): void;
}

/** Capture the seed and operator prefix under their native writer barriers. */
export function snapshotUpdateClosure(existing?: string): UpdateSnapshot {
  const recovery = existing ? readUpdateRecovery() : undefined;
  const config = recovery && recovery.snapshot === existing ? updateSnapshotConfig(recovery)
    : existing && dirname(resolve(existing)) === resolve(globalConfigDir()) ? globalConfigDir() : connectorConfigDir();
  if (config === undefined) throw new Error("invalid update snapshot directory");
  const missing: string[] = [];
  let ancestor = config;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    missing.unshift(basename(ancestor));
    ancestor = dirname(ancestor);
  }
  if (missing.length) {
    ancestor = protectedResolvedDirectory(ancestor, "the Cotal config folder");
    ensureDirNoSymlink(ancestor, ...missing);
  }
  protectedResolvedDirectory(config, "the Cotal config folder");
  const recordedConfig = () => resolve(config) === resolve(connectorConfigDir()) ? undefined : config;
  const claimWriter = (root: string | undefined) => root === undefined ? claimExtensionMutation({ waitMs: 30000 }) : claimExtensionMutationLock({ waitMs: 30000 }, root);
  const snapshotRoot = recordedConfig();
  const lock = acquireReconcileLock(snapshotRoot);
  let release = () => {};
  let path: string;
  let created: string | undefined;
  const present = new Set<string>();
  const copied = new Set<string>();
  try {
    if (existing && (dirname(resolve(existing)) !== resolve(config) || !basename(existing).startsWith(".update-snapshot-") || !lstatSync(existing).isDirectory() || lstatSync(existing).isSymbolicLink())) throw new Error("invalid update snapshot directory");
    release = claimWriter(snapshotRoot);
    path = existing ?? (created = mkdtempSync(join(config, ".update-snapshot-")));
    chmodSync(path, 0o700);
    for (const name of ["seed", "extensions"]) {
      if (existing) { if (existsSync(join(existing, name))) present.add(name); continue; }
      const source = join(config, name);
      if (!existsSync(source)) continue;
      if (!lstatSync(source).isDirectory() || lstatSync(source).isSymbolicLink()) throw new Error(`cannot snapshot non-directory ${source}`);
      present.add(name);
      copyConnectorTree(source, join(path, name), 0, candidate => {
        const keep = !candidate.split(/[\\/]/).at(-1)!.startsWith("reconcile.lock");
        if (keep) copied.add(candidate);
        return keep;
      });
    }
  } catch (error) {
    if (process.platform === "win32" && created) try { rmSync(created, { recursive: true, force: true }); }
    catch { /* Preserve the original snapshot failure. */ }
    throw error;
  } finally { release(); lock.release(); }
  if (!existing) updateSnapshotEntries(copied.size);
  let restored = false;
  return {
    path,
    restore() {
      if (restored) throw new Error("update snapshot was already restored");
      // On Windows a retained snapshot is only a source for the new copy. The old
      // root is still in place and may be in use; never move its connectors away.
      if (process.platform === "win32" && resolve(config) !== resolve(globalConfigDir())) {
        const recovery = readUpdateRecovery();
        if (!recovery || recovery.snapshot !== path || updateSnapshotConfig(recovery) !== config || recovery.renames)
          throw new Error("update snapshot does not match its recovery journal");
        restored = true;
        return;
      }
      // Keep the lock's original directory in place until its holder releases it.
      const restoreRoot = recordedConfig();
      const seedLock = acquireReconcileLock(restoreRoot);
      let releaseWriter = () => {};
      try {
        releaseWriter = claimWriter(restoreRoot);
        const recovery = readUpdateRecovery();
        if (!recovery || recovery.snapshot !== path) throw new Error("update snapshot does not match its recovery journal");
        const renames = recovery.renames ? [...recovery.renames] : [];
        if (!recovery.renames) {
          const destination = join(config, "extensions");
          if (existsSync(destination)) renames.push({ from: destination, to: join(path, "failed-extensions"), done: false });
          if (present.has("extensions")) renames.push({ from: join(path, "extensions"), to: destination, done: false });
          const seed = join(config, "seed");
          const previousSeed = join(path, "seed");
          const failedSeed = join(path, "failed-seed");
          for (const entry of readdirSync(seed)) {
            if (entry.startsWith("reconcile.lock")) continue;
            renames.push({ from: join(seed, entry), to: join(failedSeed, entry), done: false });
          }
          if (present.has("seed")) for (const entry of readdirSync(previousSeed)) {
            if (entry.startsWith("reconcile.lock")) continue;
            renames.push({ from: join(previousSeed, entry), to: join(seed, entry), done: false });
          }
          // The journal as first written has every entry not done, and each later write turns one entry done, which is one byte shorter. So this is the
          // largest the record gets: measure that object, before anything is created, and write the same one. A refusal leaves the record on disk and
          // every entry in place.
          const journal = { ...recovery, phase: "restoring" as const, renames };
          assertUpdateRecoveryFits(journal);
          mkdirSync(failedSeed, { mode: 0o700, recursive: true });
          writeUpdateRecovery(journal);
        }
        for (let index = 0; index < renames.length; index++) {
          const entry = renames[index]!;
          const contained = (candidate: string) => [config, path].some(root => {
            const child = relative(resolve(root), resolve(candidate));
            return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
          });
          if (!contained(entry.from) || !contained(entry.to)) throw new Error("invalid update rename path");
          if (entry.done) continue;
          if (existsSync(entry.from)) {
            if (existsSync(entry.to)) throw new Error(`restore destination already exists: ${entry.to}`);
            renameSync(entry.from, entry.to);
          } else if (!existsSync(entry.to)) throw new Error(`restore entry is missing: ${entry.from}`);
          renames[index] = { ...entry, done: true };
          writeUpdateRecovery({ ...recovery, phase: "restoring", renames });
        }
        restored = true;
      } finally { releaseWriter(); seedLock.release(); }
    },
    discard() { rmSync(path, { recursive: true, force: true }); },
  };
}
