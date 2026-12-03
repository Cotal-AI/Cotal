import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DaemonPaths } from "./endpoint.js";
import { recordedSourceIdentity } from "./install-identity.js";
import { readReceipt } from "./install-receipt.js";
import { sourceEditFile } from "./install-source-edit.js";
import { servicePolicyRepairFile, serviceRepairFile } from "./service-repair.js";
import { startupRecoveryParkedReceiptFile } from "./startup-recovery.js";

/** The first lines of the launcher the shell installer (get.cotal.ai) writes. */
const INSTALLER_LAUNCHER = "#!/bin/sh\n# Cotal launcher, written by https://get.cotal.ai\n";

export type CommandLineResult =
  | { readonly state: "app" }
  | { readonly state: "moved"; readonly launcher: string }
  | { readonly state: "service-runs-from-copy"; readonly launcher: string }
  | { readonly state: "service-busy"; readonly launcher: string };

/** What the background service runs, observed without changing anything. */
export type ServiceObservation = { readonly entry: string } | { readonly busy: true } | undefined;

/** The Linux package's own `cotal` command when this CLI is the app's bundled runtime. */
export function linuxAppCommand(runtimeRoot = fileURLToPath(new URL("../..", import.meta.url))): string | undefined {
  if (process.platform !== "linux" || !existsSync(join(runtimeRoot, "desktop-runtime.json"))) return undefined;
  const command = join(dirname(runtimeRoot), "bin", "cotal");
  return existsSync(command) ? command : undefined;
}

/**
 * Read-only: the entry the recorded service unit runs. A repair or startup recovery in progress, or a
 * parked receipt, is "busy": the receipt may be about to change, so nothing is decided from it.
 */
export function observeService(paths: Pick<DaemonPaths, "state">): ServiceObservation {
  const pending = [serviceRepairFile(paths.state), servicePolicyRepairFile(paths.state), sourceEditFile(paths.state), startupRecoveryParkedReceiptFile(paths)];
  if (pending.some(file => lstatSync(file, { throwIfNoEntry: false }))) return { busy: true };
  const receipt = readReceipt(paths);
  if (!receipt) return undefined;
  return { entry: recordedSourceIdentity(receipt, receipt.mechanism ?? "systemd-user", [process.execPath, "", "daemon"]).installedEntry };
}

/** The installation root a shell-installer launcher names, or undefined for any other file. */
export function installerRoot(launcher: string): string | undefined {
  return readInstallerLauncher(launcher)?.root;
}

function readInstallerLauncher(launcher: string): { root: string; stat: Stats } | undefined {
  const stat = lstatSync(launcher, { throwIfNoEntry: false });
  if (!stat?.isFile()) return undefined;
  const text = readFileSync(launcher, "utf8");
  if (!text.startsWith(INSTALLER_LAUNCHER)) return undefined;
  const quoted = /^COTAL_ROOT='((?:[^']|'\\'')*)'$/m.exec(text)?.[1];
  if (quoted === undefined) throw new Error(`${launcher} is a Cotal installer launcher without its installation folder`);
  return { root: quoted.replaceAll("'\\''", "'"), stat };
}

/** The physical path, resolving the deepest existing ancestor when the leaf does not exist. */
function physical(path: string): string {
  try { return realpathSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(physical(dirname(path)), basename(path));
  }
}

function inside(path: string, root: string): boolean {
  return physical(path).startsWith(`${physical(root).replace(/\/+$/, "")}/`);
}

/**
 * One computer runs one Cotal. When the shell installer's launcher in ~/.local/bin would run its own
 * copy ahead of the app's /usr/bin/cotal, point that launcher at the app's command instead. The
 * background service keeps running from wherever it runs: a service started from that copy, or one
 * whose record is mid-change, is left as it is, because moving a running service is the live update's job.
 */
export function adoptInstallerCommand(home: string, appCommand: string, service: ServiceObservation): CommandLineResult {
  const launcher = join(home, ".local", "bin", "cotal");
  const found = readInstallerLauncher(launcher);
  if (found === undefined) return { state: "app" };
  if (service !== undefined && "busy" in service) return { state: "service-busy", launcher };
  if (service !== undefined && inside(service.entry, found.root)) return { state: "service-runs-from-copy", launcher };
  const staged = join(dirname(launcher), `.cotal-app.${process.pid}.${randomBytes(6).toString("hex")}`);
  symlinkSync(appCommand, staged);
  try {
    // Replace only the launcher inspected above; another writer's newer file is left alone.
    const now = lstatSync(launcher, { throwIfNoEntry: false });
    if (!now || now.ino !== found.stat.ino || now.dev !== found.stat.dev || now.mtimeMs !== found.stat.mtimeMs || now.size !== found.stat.size) {
      throw new Error(`${launcher} changed while Cotal was moving it onto the app; nothing was replaced`);
    }
    renameSync(staged, launcher);
  } catch (error) { rmSync(staged, { force: true }); throw error; }
  return { state: "moved", launcher };
}
