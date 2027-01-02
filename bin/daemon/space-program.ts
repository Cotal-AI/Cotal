import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { acquireLockAsync, registry } from "@cotal-ai/core";
import { daemonArgv, type SpaceProgram } from "@cotal-ai/cli/self-exec";
import { CommandFailure, executionIdentity, homeCotalDir, privateManagerLauncher } from "@cotal-ai/workspace";
import { daemonPaths, ensureStateDir } from "./endpoint.js";
import { managerProgram, programCopies } from "./manager-program.js";

/** An installation, a repair or an update of the background service can take minutes. A start doesn't wait that long. */
const LOCK_WAIT_MS = 15_000;

/** The runtime that the Cotal app brought, where this process runs from it on the app's own Node, or from a private copy of both. */
function appRuntime(): string | undefined {
  const source = dirname(dirname(executionIdentity()?.loadedEntry ?? daemonArgv().at(-1)!));
  if (!existsSync(join(source, "desktop-runtime.json"))) return undefined;
  const node = join(dirname(source), "node.exe");
  return existsSync(node) && realpathSync.native(process.execPath) === realpathSync.native(node) ? realpathSync.native(source) : undefined;
}

function refused(whole: boolean, code: "DEPENDENCY_UNAVAILABLE" | "LIFECYCLE_BLOCKED", before: string, reason: string, until: string): CommandFailure {
  return new CommandFailure("refused", code, whole
    ? `${before}, so the space was not started${reason}. Nothing else was changed. Try \`cotal up\` again when ${until}.`
    : `${before}, so this part of the space was not started${reason}. Try again when ${until}.`);
}

/** The start line of the copy that this command has made and checked. */
let made: string[] | undefined;

/** The start line of this version's private copy, which is made where it isn't there yet and compared with the installation in full. */
async function copied(whole: boolean): Promise<string[]> {
  const said = setTimeout(() => process.stderr.write("Getting Cotal's own copy of the program ready\n"), 1_000);
  try {
    ensureStateDir(daemonPaths());
    return await managerProgram(true, programCopies(realpathSync.native(homeCotalDir())));
  }
  catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
    throw refused(whole, "DEPENDENCY_UNAVAILABLE", "Cotal couldn't get its own copy of the program ready", `: ${reason}`, "that is fixed");
  } finally { clearTimeout(said); }
}

/** Windows can't replace a program while it runs. What `cotal up` leaves running would therefore stop every later update of the app that it was
 *  started from. It runs from the private copy of Cotal that the Managers of the background service run from too. */
const spaceProgram: SpaceProgram = {
  kind: "space-program",
  name: "private-copy",
  async hold(whole) {
    const source = appRuntime();
    if (!source) return undefined;
    // Made without the lock, because that can take minutes. Copies are only ever removed under it, so once it is held this one is looked at again.
    made ??= await copied(whole);
    const lock = await acquireLockAsync(join(daemonPaths().state, "service-repair.lock"), {
      label: "service-repair", waitMs: LOCK_WAIT_MS,
      onTimeout: () => refused(whole, "LIFECYCLE_BLOCKED", "Cotal is being installed, updated or repaired on this computer", "", "that has finished"),
    });
    try {
      if (!privateManagerLauncher(homeCotalDir(), made.at(-1)!) || !existsSync(made[0]!)) made = await copied(whole);
      const argv = made, root = join(dirname(argv.at(-1)!), "runtime");
      return {
        argv,
        file: (path) => {
          const part = relative(source, realpathSync.native(path));
          if (isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`)) throw new Error(`${path} is not a part of the installed program`);
          return join(root, part);
        },
        release: () => lock.release(),
      };
    } catch (error) { lock.release(); throw error; }
  },
};
registry.register(spaceProgram);
