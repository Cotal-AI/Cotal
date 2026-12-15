import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { acquireLock } from "./advisory-lock.js";
import { assertExtensionPrefixIdle, claimExtensionMutationLock } from "./extension-mutation.js";

export function claimDowngradeSource(root: string, ownedAncestors: (path: string) => void): () => void {
  ownedAncestors(root);
  const seed = acquireLock(join(root, "seed", "reconcile.lock"), { waitMs: 0 });
  try {
    const writer = claimExtensionMutationLock({ waitMs: 0 }, root);
    try { assertExtensionPrefixIdle(root); }
    catch (error) { writer(); throw error; }
    return () => { try { writer(); } finally { seed.release(); } };
  } catch (error) { seed.release(); throw error; }
}

export function sameConnectorTree(left: string, right: string, exclude: (name: string) => boolean): boolean {
  const a = lstatSync(left, { throwIfNoEntry: false }), b = lstatSync(right, { throwIfNoEntry: false });
  if (!a || !b) return a === b;
  if (a.mode !== b.mode) return false;
  if (a.isSymbolicLink() && b.isSymbolicLink()) return readlinkSync(left) === readlinkSync(right);
  if (a.isFile() && b.isFile()) return a.size === b.size && readFileSync(left).equals(readFileSync(right));
  if (!a.isDirectory() || !b.isDirectory()) return false;
  const names = (path: string) => readdirSync(path).filter(name => !exclude(name)).sort();
  const first = names(left), second = names(right);
  return first.length === second.length && first.every((name, i) => name === second[i] && sameConnectorTree(join(left, name), join(right, name), exclude));
}
