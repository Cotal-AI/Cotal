import { createHash } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { rejectionText } from "./cleanup.js";
import { assertDerivedOwnerToken, assertLifecycleToken, DEV_OWNER, LIFECYCLE_TOKEN } from "./subject-grammar.js";

const SEAT_HOME_SUBDIR = /^[a-z0-9-]+$/;

/** `<dataRoot>/.cotal/<subdir>/<slug>-<key>`. Refuses symlinked managed path components before anything reads or
 *  writes beneath it. */
function seatHome(dataRoot: string, subdir: string, space: string, name: string, key: string): string {
  if (!SEAT_HOME_SUBDIR.test(subdir)) throw new Error(`invalid seat home subdir: ${subdir}`);
  const slug = `${space}-${name}`.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const cotal = resolve(dataRoot, ".cotal");
  const root = join(cotal, subdir);
  const agentHome = join(root, `${slug || "agent"}-${key}`);
  if (!agentHome.startsWith(root + sep)) throw new Error(`seat home ${agentHome} escapes ${root}`);
  for (const path of [cotal, root, agentHome]) {
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error(`refusing symlinked managed path: ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return agentHome;
}

/** The private per-seat home `<dataRoot>/.cotal/<subdir>/<slug>-<key>`, keyed by space and agent name. */
export function namedSeatHomeDir(dataRoot: string, subdir: string, space: string, name: string): string {
  return seatHome(dataRoot, subdir, space, name, createHash("sha256").update(`${space}\0${name}`).digest("hex").slice(0, 12));
}

/** The private per-seat home of one owner's agent, keyed by space, agent name and owner with 128 bits, so agents of two
 *  owners never share one. `owner` is the one the launch's checked sign-in names, never a value from a request or from a
 *  file. A space without user sign-in has the one owner {@link DEV_OWNER} and keeps {@link namedSeatHomeDir}. */
export function ownedSeatHomeDir(dataRoot: string, subdir: string, space: string, name: string, owner: string): string {
  if (owner === DEV_OWNER) return namedSeatHomeDir(dataRoot, subdir, space, name);
  const key = createHash("sha256").update(JSON.stringify([space, name, assertDerivedOwnerToken(owner)])).digest("hex").slice(0, 32);
  return seatHome(dataRoot, subdir, space, name, key);
}

/** The directory a connector keeps one seat lifecycle's harness store in, such as its database.
 *  Keyed by the lifecycle, not the name: a restart, a wake or a resume of that lifecycle finds it
 *  again, and no later seat of the same name ever opens it. Whoever ends the lifecycle removes it
 *  with {@link removeSeatStore}: the manager when it retires the seat, a foreground spawn when its
 *  agent exits. */
export function seatStoreDir(root: string, lifecycleUid: string): string {
  return join(resolve(root), ".cotal", "seat-stores", assertLifecycleToken(lifecycleUid));
}

/** Remove a lifecycle's store once the lifecycle has ended for good. A store that cannot be removed
 *  is reported and left in place, because the rest of the lifecycle's cleanup must still run. */
export function removeSeatStore(root: string, lifecycleUid: string): void {
  // A uid that is not a lifecycle token never had a store: seatStoreDir refuses to name one.
  if (!LIFECYCLE_TOKEN.test(lifecycleUid)) return;
  const dir = seatStoreDir(root, lifecycleUid);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.error(`could not remove the seat store ${dir}: ${rejectionText(error)}`);
  }
}
