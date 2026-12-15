import { realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { CommandFailure } from "@cotal-ai/workspace";
import { cliPackageRoot } from "../seed/paths.js";
import type { CommandResult } from "./update-process.js";

/** The system updater's units, one instance per mode. The CLI starts only these two. */
const UNIT = (mode: "install" | "check") => `cotal-package-update@${mode}.service`;

/** What `cotal update` finds about the installation it runs from. */
export type PackageInstall =
  | { readonly kind: "none" }
  | { readonly kind: "worker-absent" }
  | { readonly kind: "package"; readonly worker: string };

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/**
 * Whether the installation this CLI runs from belongs to the Linux package. The package puts the bundled runtime at `<root>/runtime`
 * and `package-format` and the system updater's `package-update` beside it. A CLI from npm has neither beside its package root. The
 * test reads only that folder and runs nothing.
 */
export function packageInstall(platform: NodeJS.Platform = process.platform): PackageInstall {
  if (platform !== "linux") return { kind: "none" };
  let root: string;
  try { root = cliPackageRoot(); } catch { return { kind: "none" }; }
  if (!isFile(join(root, "desktop-runtime.json"))) return { kind: "none" };
  const beside = dirname(root);
  if (!isFile(join(beside, "package-format"))) return { kind: "none" };
  const worker = join(beside, "package-update");
  return isFile(worker) ? { kind: "package", worker: realpathSync(worker) } : { kind: "worker-absent" };
}

/** The worker path in the `argv[]=` form `systemctl show --property=ExecStart --value` prints, or undefined when there is none. The form
 *  is assumed until a real systemd is read; any other shape reads as undefined. */
export function workerOf(shown: string): string | undefined {
  const argv = /argv\[\]=([^;]*?)\s*(?:;|\})/.exec(shown);
  const [, worker, ...mode] = argv?.[1]?.trim().split(/\s+/) ?? [];
  return worker !== undefined && worker.startsWith("/") && mode.length === 1 ? worker : undefined;
}

interface UpdaterRuntime {
  spawn(file: string, args: string[], env: NodeJS.ProcessEnv, inherit?: boolean): CommandResult;
  readonly env: NodeJS.ProcessEnv;
}

/** Whose updater the unit is, from its own effective definition, which a drop-in can change where the unit file does not. */
function unitOwner(rt: UpdaterRuntime, worker: string): "this" | "other" | "unreadable" {
  const shown = rt.spawn("systemctl", ["--system", "--no-pager", "show", "--property=ExecStart", "--value", UNIT("install")], rt.env);
  const named = shown.status === 0 ? workerOf(shown.stdout) : undefined;
  return named === undefined ? "unreadable" : named === worker ? "this" : "other";
}

const noUpdateStarted = "no update was started";

/** The unit names another installation's worker. */
function notThisInstallation(): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", "this Cotal installation is not the one the system updater updates", { remedy: noUpdateStarted });
}

/** The unit's definition could not be read, or systemctl refused to start it. Nothing ran. */
function notStarted(): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the system updater did not start", { remedy: noUpdateStarted });
}

/** A package that has the runtime and its format marker but not its updater is damaged. */
export function workerAbsent(): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", "this Cotal package is missing its system updater", { remedy: "install the Cotal package again" });
}

/** The unit was started and its result is not read. This ends every accepted start until the receipt is read, and no released build
 *  reaches it: the entry ships with that reading, which replaces this outcome. */
function startedResultNotRead(): CommandFailure {
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", "the system updater was started; its result was not read");
}

/**
 * Update through the system updater the desktop's Update button uses. The unit's own definition is read before any start, and only the
 * install and check instances are started, with `--system --no-ask-password`. The start's exit status is not the result. Nothing is
 * written, and none of the CLI's locks is taken.
 */
export function updateThroughSystemUpdater(rt: UpdaterRuntime, mode: "install" | "check", worker: string): never {
  const owner = unitOwner(rt, worker);
  if (owner === "other") throw notThisInstallation();
  if (owner === "unreadable") throw notStarted();
  const started = rt.spawn("systemctl", ["--system", "--no-ask-password", "start", UNIT(mode)], rt.env);
  throw started.status === 0 ? startedResultNotRead() : notStarted();
}
