import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The first lines of the launcher the shell installer (get.cotal.ai) writes. */
const INSTALLER_LAUNCHER = "#!/bin/sh\n# Cotal launcher, written by https://get.cotal.ai\n";

export type CommandLineResult =
  | { readonly state: "app" }
  | { readonly state: "moved"; readonly launcher: string }
  | { readonly state: "service-runs-from-copy"; readonly launcher: string };

/** The Linux package's own `cotal` command when this CLI is the app's bundled runtime. */
export function linuxAppCommand(runtimeRoot = fileURLToPath(new URL("../..", import.meta.url))): string | undefined {
  if (process.platform !== "linux" || !existsSync(join(runtimeRoot, "desktop-runtime.json"))) return undefined;
  const command = join(dirname(runtimeRoot), "bin", "cotal");
  return existsSync(command) ? command : undefined;
}

/** The installation root a shell-installer launcher names, or undefined for any other file. */
export function installerRoot(launcher: string): string | undefined {
  let stat;
  try { stat = lstatSync(launcher); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!stat.isFile()) return undefined;
  const text = readFileSync(launcher, "utf8");
  if (!text.startsWith(INSTALLER_LAUNCHER)) return undefined;
  const quoted = /^COTAL_ROOT='((?:[^']|'\\'')*)'$/m.exec(text)?.[1];
  if (quoted === undefined) throw new Error(`${launcher} is a Cotal installer launcher without its installation folder`);
  return quoted.replaceAll("'\\''", "'");
}

function inside(path: string, root: string): boolean {
  const real = (value: string) => { try { return realpathSync(value); } catch { return value; } };
  const base = real(root).replace(/\/+$/, "");
  return real(path).startsWith(`${base}/`);
}

/**
 * One computer runs one Cotal. When the shell installer's launcher in ~/.local/bin would run its own
 * copy ahead of the app's /usr/bin/cotal, point that launcher at the app's command instead. The
 * background service keeps running from wherever it runs: a service started from that copy is left
 * as it is and reported, because moving a running service is the live update's job.
 */
export function adoptInstallerCommand(home: string, appCommand: string, serviceEntry: string | undefined): CommandLineResult {
  const launcher = join(home, ".local", "bin", "cotal");
  const root = installerRoot(launcher);
  if (root === undefined) return { state: "app" };
  if (serviceEntry !== undefined && inside(serviceEntry, root)) return { state: "service-runs-from-copy", launcher };
  const staged = join(dirname(launcher), `.cotal-app.${process.pid}`);
  rmSync(staged, { force: true });
  symlinkSync(appCommand, staged);
  try { renameSync(staged, launcher); } catch (error) { rmSync(staged, { force: true }); throw error; }
  return { state: "moved", launcher };
}
