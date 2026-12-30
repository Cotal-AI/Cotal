import { lstatSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writePrivateRecord, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { DEFAULT_AGENT, migrateDefaultPersonaFile, personaDir } from "@cotal-ai/workspace";
import { mkdirPrivate } from "./private-directory.js";

export { DEFAULT_AGENT, DEFAULT_AGENT_NAME, LEGACY_DEFAULT_AGENT } from "@cotal-ai/workspace";

export function reconcileDefaultAgent(path: string, { existingOnly = false } = {}): "seeded" | "migrated" | "unchanged" {
  if (existingOnly) return migrateDefaultPersonaFile(path, { keepExistingOnWriteFailure: true }) ? "migrated" : "unchanged";
  // Before the first look at the file: when something else stands in the folder's place, the error names the folder.
  mkdirPrivate(dirname(path));
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    writePrivateRecord(path, DEFAULT_AGENT);
    return "seeded";
  }
  if (statSync(path, { throwIfNoEntry: false })?.isFile() !== true)
    throw Object.assign(new Error(`default persona is not a readable regular file: ${path}`), { code: "EPERM", path });
  return migrateDefaultPersonaFile(path) ? "migrated" : "unchanged";
}

/** Seed the default persona into `<root>/.cotal/agents`: write it when the root has none, and upgrade
 *  only byte-exact legacy templates. `cotal setup`, `cotal space create` and a local `cotal up`
 *  all call this, so a space has its default however it was prepared. Returns the write, or
 *  nothing when the file stands as it was. */
export function seedDefaultPersona(root: string, options?: { existingOnly?: boolean }): { what: string; path: string } | undefined {
  const path = join(personaDir(root), "default.md");
  const seeded = reconcileDefaultAgent(path, options);
  if (seeded === "unchanged") return undefined;
  return { what: seeded === "seeded" ? "default persona" : "updated default persona permissions", path };
}

/** Write the shipped default persona into `<root>/.cotal/agents/default.md` for a launch of the
 *  implicit default that found none there, as a catalog no setup or up prepared has none. Create-only:
 *  a file that appears meanwhile is kept and loaded as it stands. Returns the path written, or
 *  undefined when the file was already there. */
export function writeDefaultPersonaForLaunch(root: string): string | undefined {
  const path = join(personaDir(root), "default.md");
  mkdirPrivate(dirname(path));
  try {
    writeSecretFileCreateOnly(path, DEFAULT_AGENT);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw e;
  }
  return path;
}

/** The command that puts a missing default persona back into a space's catalog. A space this
 *  machine started gets it from `up` run in its root, named as `cwd`; any other space needs the
 *  file created in its catalog. */
export function defaultPersonaFix(space: { space: string; root: string; origin?: string | null }, cmd = "cotal"): { command: string; cwd?: string } {
  return space.origin === "up"
    ? { command: `${cmd} up`, cwd: space.root }
    : { command: `${cmd} persona create default --space ${space.space} --file <persona.md>` };
}
