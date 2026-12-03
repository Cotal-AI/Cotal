import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, linkSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DaemonPaths } from "./endpoint.js";
import { readLocalRecordSource } from "@cotal-ai/workspace";
import { recordedSystemdArgv } from "./install-identity.js";
import { readReceipt } from "./install-receipt.js";
import { sourceEditFile } from "./install-source-edit.js";
import { servicePolicyRepairFile, serviceRepairFile, sourceDigest } from "./service-repair.js";
import { startupRecoveryParkedReceiptFile } from "./startup-recovery.js";

/** The first lines of the launcher the shell installer (get.cotal.ai) writes. */
const INSTALLER_LAUNCHER = "#!/bin/sh\n# Cotal launcher, written by https://get.cotal.ai\n";

export type CommandLineResult =
  | { readonly state: "app" }
  | { readonly state: "moved"; readonly launcher: string; readonly kept: string }
  | { readonly state: "service-runs-from-copy"; readonly launcher: string }
  | { readonly state: "service-busy"; readonly launcher: string };

/** What the background service runs, observed without changing anything. */
export type ServiceObservation = { readonly entry: string } | { readonly busy: true } | undefined;

/** The Linux package's own `cotal` command when this CLI is the app's bundled runtime. */
export function linuxAppCommand(runtimeRoot = fileURLToPath(new URL("../..", import.meta.url))): string | undefined {
  if (process.platform !== "linux" || !existsSync(join(runtimeRoot, "desktop-runtime.json"))) return undefined;
  const command = join(dirname(runtimeRoot), "bin", "cotal");
  try {
    if (!statSync(command).isFile()) throw new Error("not a file");
    accessSync(command, constants.X_OK);
  } catch { throw new Error("This app's cotal command is missing or can't run. Reinstall the Cotal app."); }
  return command;
}

/**
 * Read-only: the entry the recorded systemd unit runs. Anything that may be changing, or that does not
 * match its record, is "busy" and decides nothing: a repair, source edit or startup recovery in
 * progress (checked before and after the read), a unit that is not systemd's, or unit bytes that
 * differ from the digest the install recorded (an edit the running service may not have loaded).
 */
export function observeService(paths: Pick<DaemonPaths, "state">): ServiceObservation {
  const pending = () => [serviceRepairFile(paths.state), servicePolicyRepairFile(paths.state), sourceEditFile(paths.state), startupRecoveryParkedReceiptFile(paths)]
    .some(file => lstatSync(file, { throwIfNoEntry: false }));
  if (pending()) return { busy: true };
  const receipt = readReceipt(paths);
  const source = receipt && (receipt.mechanism ?? "systemd-user") === "systemd-user" ? readLocalRecordSource(receipt.unitPath, 64 * 1024, true)?.toString("utf8") : undefined;
  if (pending()) return { busy: true };
  if (!receipt) return undefined;
  if (source === undefined || sourceDigest(source) !== receipt.unitSha256) return { busy: true };
  const argv = recordedSystemdArgv(source);
  const daemon = argv.indexOf("daemon");
  return { entry: daemon >= 2 ? argv[daemon - 1]! : argv[0]! };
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
 * Folders where a launcher could run ahead of the app: the installer's default, then each absolute PATH
 * folder, as the physical folders the kernel would search (so `link/../bin` is where the link leads, not
 * a textual tidy-up). A folder this user cannot search cannot run a launcher either, so it is skipped.
 */
export function launcherFolders(home: string, pathEnv: string): string[] {
  const folders = new Set<string>();
  for (const dir of [join(home, ".local", "bin"), ...pathEnv.split(":").filter(entry => entry.startsWith("/"))]) {
    // The kernel's own search check on the entry as PATH spells it: libc realpath can resolve
    // `locked/../bin` that the kernel refuses to search.
    try { accessSync(dir, constants.X_OK); folders.add(realpathSync.native(dir)); } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return [...folders];
}

/**
 * One computer runs one Cotal. Every shell-installer launcher that would run its own copy ahead of the
 * app's /usr/bin/cotal (in ~/.local/bin or a COTAL_BIN_DIR folder on PATH) is pointed at the app's
 * command instead. Only the installer's own launchers are reported or touched.
 */
export function adoptInstallerCommands(home: string, appCommand: string, service: ServiceObservation, pathEnv: string): { readonly launchers: readonly CommandLineResult[] } {
  return { launchers: launcherFolders(home, pathEnv).map(dir => adoptLauncher(join(dir, "cotal"), appCommand, service)).filter(result => result.state !== "app") };
}

/**
 * Point one installer launcher at the app's command. The background service keeps running from wherever
 * it runs: a service started from that copy, or one whose record is mid-change, is left as it is,
 * because moving a running service is the live update's job.
 */
export function adoptLauncher(launcher: string, appCommand: string, service: ServiceObservation): CommandLineResult {
  const found = readInstallerLauncher(launcher);
  if (found === undefined) return { state: "app" };
  if (service !== undefined && "busy" in service) return { state: "service-busy", launcher };
  if (service !== undefined && inside(service.entry, found.root)) return { state: "service-runs-from-copy", launcher };
  const suffix = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const staged = join(dirname(launcher), `.cotal-app.${suffix}`);
  // The replaced launcher is kept beside it, edits and all, so nothing the person wrote is lost.
  const kept = join(dirname(launcher), `.cotal-before-app.${suffix}`);
  symlinkSync(appCommand, staged);
  try {
    linkSync(launcher, kept);
    // Replace only the launcher inspected above; another writer's newer file is left alone.
    const now = lstatSync(launcher, { throwIfNoEntry: false });
    if (!now || now.ino !== found.stat.ino || now.dev !== found.stat.dev || now.mtimeMs !== found.stat.mtimeMs || now.size !== found.stat.size) {
      throw new Error(`${launcher} changed while Cotal was moving it onto the app; nothing was replaced`);
    }
    renameSync(staged, launcher);
  } catch (error) { rmSync(staged, { force: true }); rmSync(kept, { force: true }); throw error; }
  return { state: "moved", launcher, kept };
}
