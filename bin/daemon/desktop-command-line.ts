import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, linkSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { DaemonPaths } from "./endpoint.js";
import { readLocalRecordSource } from "@cotal-ai/workspace";
import { recordedServiceProgram, recordedSystemdArgv } from "./install-identity.js";
import { readReceipt } from "./install-receipt.js";
import { sourceEditFile } from "./install-source-edit.js";
import { servicePolicyRepairFile, serviceRepairFile, sourceDigest } from "./service-repair.js";
import { startupRecoveryParkedReceiptFile } from "./startup-recovery.js";
import { discoverDesktopApplicationPath } from "./desktop-path.js";
import { temporaryCopy } from "./temporary-copy.js";
import { launchAgentLabel } from "./install-darwin.js";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { recordedUnit } from "./install.js";

/** The first lines of the launcher the shell installer (get.cotal.ai) writes. */
const INSTALLER_LAUNCHER = "#!/bin/sh\n# Cotal launcher, written by https://get.cotal.ai\n";

export type CommandLineResult =
  | { readonly state: "app" }
  | { readonly state: "moved"; readonly launcher: string; readonly kept: string }
  | { readonly state: "moved-npm"; readonly launcher: string; readonly program: string }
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
export function observeService(paths: Pick<DaemonPaths, "state">, native = false): ServiceObservation {
  const pending = () => [serviceRepairFile(paths.state), servicePolicyRepairFile(paths.state), sourceEditFile(paths.state), startupRecoveryParkedReceiptFile(paths)]
    .some(file => lstatSync(file, { throwIfNoEntry: false }));
  if (pending()) return { busy: true };
  const receipt = readReceipt(paths);
  if (native) {
    const mechanism = process.platform === "darwin" ? "launchd-agent" : "scheduled-task";
    if (!receipt) {
      // The service source is published before its receipt. A lost receipt or a loaded job with
      // no matching source also gives us no authority to adopt a launcher.
      const label = launchAgentLabel(undefined);
      const unrecorded = mechanism === "launchd-agent"
        ? lstatSync(join(homedir(), "Library", "LaunchAgents", `${label}.plist`), { throwIfNoEntry: false }) || darwinLaunchdJob(label).state !== "absent"
        : lstatSync(join(paths.state, "service-task.xml"), { throwIfNoEntry: false });
      return unrecorded || pending() || readReceipt(paths) ? { busy: true } : undefined;
    }
    if (receipt.mechanism !== mechanism || !isAbsolute(receipt.unitPath)) return { busy: true };
    const bytes = readLocalRecordSource(receipt.unitPath, 64 * 1024, true);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== receipt.unitSha256) return { busy: true };
    try {
      const current = recordedUnit(paths, receipt.daemonHome).receipt;
      if (JSON.stringify(current) !== JSON.stringify(receipt) || pending()) return { busy: true };
      const { entry } = recordedServiceProgram(bytes, mechanism);
      // A retained npm generation may be a sibling of node_modules. Only treat a known
      // owning entry as safe to compare to the launcher's installation root.
      return isAbsolute(entry) && !entry.split(/[\\/]/).includes(".cotal-generations") ? { entry } : { busy: true };
    } catch { return { busy: true }; }
  }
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
  const child = relative(physical(root), physical(path));
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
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
  return { launchers: launcherFolders(home, pathEnv).map(dir => adoptOne(join(dir, "cotal"), appCommand, service)).filter(result => result.state !== "app") };
}

/** One launcher: the shell installer's file, or npm's link. Anything else is left. */
function adoptOne(launcher: string, appCommand: string, service: ServiceObservation): CommandLineResult {
  const own = adoptLauncher(launcher, appCommand, service);
  return own.state === "app" && !isNpmForwarder(launcher, appCommand) ? adoptNpmLink(launcher, appCommand, service) : own;
}

/** The program npm's `cotal` link leads to, when that link is npm's own for this account's `cotal-ai`: `<prefix>/bin/cotal` leading to
 *  `<prefix>/lib/node_modules/cotal-ai/dist/cotal-npm` (npm's scripts ran) or `dist/cotal.js` (they did not), the package's own name and `bin.cotal`,
 *  a folder this account owns and can write, and not the installation the service runs from. Anything else is not touched. */
export function npmLinkProgram(launcher: string): string | undefined {
  try {
    const stat = lstatSync(launcher, { throwIfNoEntry: false });
    if (!stat?.isSymbolicLink()) return undefined;
    const bin = dirname(launcher), target = resolve(bin, readlinkSync(launcher));
    const dist = dirname(target), root = dirname(dist), modules = dirname(root);
    if (basename(launcher) !== "cotal" || basename(bin) !== "bin" || basename(root) !== "cotal-ai" || basename(modules) !== "node_modules" || basename(dirname(modules)) !== "lib" || dirname(dirname(modules)) !== dirname(bin)) return undefined;
    if (basename(dist) !== "dist" || !["cotal-npm", "cotal.js"].includes(basename(target)) || !statSync(target).isFile()) return undefined;
    const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (!manifest || typeof manifest !== "object" || !("name" in manifest) || manifest.name !== "cotal-ai" || !("bin" in manifest) || !manifest.bin || typeof manifest.bin !== "object" || !("cotal" in manifest.bin) || manifest.bin.cotal !== "./dist/cotal.js") return undefined;
    const folder = statSync(bin);
    // npm makes the folder group-writable under an ordinary umask, so only a folder that anybody may write is refused.
    if (folder.uid !== process.getuid?.() || (folder.mode & 0o002) !== 0) return undefined;
    accessSync(bin, constants.W_OK | constants.X_OK);
    return target;
  } catch { return undefined; }
}

/** The app's command while the app is installed, and npm's own program otherwise. Nothing is kept: npm's link is not a file anybody wrote, and
 *  `npm uninstall -g` takes the forwarder away with the package, which is what the person expects. */
function npmForwarder(appCommand: string, program: string): string {
  return `#!/bin/sh\n# Cotal app command\n# Runs the app's command while the app is installed, and npm's copy otherwise.\n` +
    `if [ -x ${shellLiteral(appCommand)} ]; then exec ${shellLiteral(appCommand)} "$@"; fi\nexec ${shellLiteral(program)} "$@"\n`;
}

/** Whether `launcher` is this app's forwarder over npm's program. A later opening finds it and changes nothing. */
function isNpmForwarder(launcher: string, appCommand: string): boolean {
  const stat = lstatSync(launcher, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4096) return false;
  const text = readFileSync(launcher, "utf8");
  const program = /\nexec '((?:[^']|'\\'')*)' "\$@"\n$/.exec(text)?.[1]?.replaceAll("'\\''", "'");
  return program !== undefined && text === npmForwarder(appCommand, program);
}

/**
 * Point npm's `cotal` link at the app's command, with npm's own program as the fallback while the app is gone. The background service keeps
 * running from wherever it runs: one that runs from npm's copy, or whose record is mid-change, leaves the link as it is. After an npm update
 * puts its link back, the next opening puts the forwarder back.
 */
export function adoptNpmLink(launcher: string, appCommand: string, service: ServiceObservation): CommandLineResult {
  const program = npmLinkProgram(launcher);
  if (program === undefined) return { state: "app" };
  if (service !== undefined && "busy" in service) return { state: "service-busy", launcher };
  if (service !== undefined && inside(service.entry, dirname(dirname(program)))) return { state: "service-runs-from-copy", launcher };
  const staged = join(dirname(launcher), `.cotal-app.${process.pid}.${randomBytes(6).toString("hex")}`);
  writeFileSync(staged, npmForwarder(appCommand, program), { flag: "wx", mode: 0o755 });
  try {
    // npm's link could be run by every account; a stricter umask must not take that away.
    chmodSync(staged, 0o755);
    // Replace only the link inspected above; another writer's newer file is left alone.
    if (npmLinkProgram(launcher) !== program) throw new Error(`${launcher} changed while Cotal was moving it onto the app; nothing was replaced`);
    renameSync(staged, launcher);
  } catch (error) { rmSync(staged, { force: true }); throw error; }
  return { state: "moved-npm", launcher, program };
}

/**
 * Point one installer launcher at the app's command. The background service keeps running from wherever
 * it runs: a service started from that copy, or one whose record is mid-change, is left as it is,
 * because moving a running service is the live update's job.
 */
export function adoptLauncher(launcher: string, appCommand: string, service: ServiceObservation): CommandLineResult {
  const found = readInstallerLauncher(launcher);
  if (found === undefined) return fallbackToKeptLauncher(launcher, appCommand);
  return replaceLauncher(launcher, found, service, (staged, kept) =>
    writeFileSync(staged, appCommandWithFallback(appCommand, kept), { flag: "wx", mode: 0o755 }));
}

const shellLiteral = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** The app's command while the app is installed, otherwise the launcher it replaced. */
function appCommandWithFallback(appCommand: string, kept: string): string {
  return `#!/bin/sh\n# Cotal app command\n# Runs the app's command while the app is installed, and the launcher it replaced otherwise.\n` +
    `if [ -x ${shellLiteral(appCommand)} ]; then exec ${shellLiteral(appCommand)} "$@"; fi\nexec ${shellLiteral(kept)} "$@"\n`;
}

/**
 * An earlier release used a symlink on Linux or a plain wrapper on macOS. Heal only the exact old
 * launcher for this app when there is one recognizable kept installer launcher beside it.
 */
function fallbackToKeptLauncher(launcher: string, appCommand: string): CommandLineResult {
  const old = `#!/bin/sh\n# Cotal app command\nexec ${shellLiteral(appCommand)} "$@"\n`;
  const matches = (stat: Stats) => stat.isSymbolicLink() ? readlinkSync(launcher) === appCommand : exactLauncher(launcher, stat, old);
  const stat = lstatSync(launcher, { throwIfNoEntry: false });
  if (!stat || !matches(stat)) return { state: "app" };
  const kept = keptLaunchers(dirname(launcher))
    .filter(file => { try { return readInstallerLauncher(file) !== undefined; } catch { return false; } });
  if (kept.length !== 1) return { state: "app" };
  return updateForwarder(launcher, stat, matches, kept[0]!, appCommandWithFallback(appCommand, kept[0]!), 0o755);
}

function keptLaunchers(dir: string): string[] {
  return readdirSync(dir).filter(name => /^\.cotal-before-app\.\d+\.[0-9a-f]{12}$/.test(name)).map(name => join(dir, name));
}

function exactLauncher(launcher: string, stat: Stats, text: string): boolean {
  return stat.isFile() && stat.size === Buffer.byteLength(text) && readFileSync(launcher).equals(Buffer.from(text));
}

function updateForwarder(launcher: string, stat: Stats, matches: (now: Stats) => boolean, kept: string, text: string, mode?: number): CommandLineResult {
  const staged = join(dirname(launcher), `.cotal-app.${process.pid}.${randomBytes(6).toString("hex")}`);
  writeFileSync(staged, text, { flag: "wx", mode });
  try {
    const now = lstatSync(launcher, { throwIfNoEntry: false });
    if (!now || now.ino !== stat.ino || now.dev !== stat.dev || !matches(now)) {
      throw new Error(`${launcher} changed while Cotal was moving it onto the app; nothing was replaced`);
    }
    renameSync(staged, launcher);
  } catch (error) { rmSync(staged, { force: true }); throw error; }
  return { state: "moved", launcher, kept };
}

function replaceLauncher(launcher: string, found: { root: string; stat: Stats }, service: ServiceObservation, stage: (file: string, kept: string) => void, extension = ""): CommandLineResult {
  if (service !== undefined && "busy" in service) return { state: "service-busy", launcher };
  if (service !== undefined && inside(service.entry, found.root)) return { state: "service-runs-from-copy", launcher };
  const suffix = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const staged = join(dirname(launcher), `.cotal-app.${suffix}`);
  // The replaced launcher is kept beside it, edits and all, so nothing the person wrote is lost.
  const kept = join(dirname(launcher), `.cotal-before-app.${suffix}${extension}`);
  stage(staged, kept);
  let linked = false;
  try {
    linkSync(launcher, kept);
    linked = true;
    // Replace only the launcher inspected above; another writer's newer file is left alone.
    const now = lstatSync(launcher, { throwIfNoEntry: false });
    if (!now || !now.isFile() || now.ino !== found.stat.ino || now.dev !== found.stat.dev || now.mtimeMs !== found.stat.mtimeMs || now.size !== found.stat.size) {
      throw new Error(`${launcher} changed while Cotal was moving it onto the app; nothing was replaced`);
    }
    renameSync(staged, launcher);
  } catch (error) { rmSync(staged, { force: true }); if (linked) rmSync(kept, { force: true }); throw error; }
  return { state: "moved", launcher, kept };
}

const windowsShims = ["cotal.cmd", "cotal.ps1", "cotal"] as const;
type WindowsShim = typeof windowsShims[number];

/** npm creates all three shims with these headers and a relative command targeting its own prefix. */
function npmShim(dir: string, name: WindowsShim, launcher = join(dir, name)): { root: string; stat: Stats } | undefined {
  const stat = lstatSync(launcher, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 64 * 1024) return undefined;
  const text = readFileSync(launcher, "utf8").replaceAll("\r\n", "\n");
  const owned = name === "cotal.cmd"
    ? /^@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\n/i.test(text) && /"%dp0%\\node_modules\\cotal-ai\\dist\\cotal\.js" %\*$/im.test(text)
    : name === "cotal.ps1"
      ? text.startsWith("#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n") && /"\$basedir\/node_modules\/cotal-ai\/dist\/cotal\.js" \$args$/m.test(text)
      : text.startsWith('#!/bin/sh\nbasedir=$(dirname ') && /"\$basedir\/node_modules\/cotal-ai\/dist\/cotal\.js" "\$@"$/m.test(text);
  if (!owned) return undefined;
  const root = join(dir, "node_modules", "cotal-ai");
  const entry = join(root, "dist", "cotal.js");
  if (!existsSync(entry) || !inside(entry, root)) return undefined;
  const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (!manifest || typeof manifest !== "object" || !("name" in manifest) || manifest.name !== "cotal-ai" ||
      !("bin" in manifest) || !manifest.bin || typeof manifest.bin !== "object" ||
      !("cotal" in manifest.bin) || manifest.bin.cotal !== "./dist/cotal.js") return undefined;
  return { root, stat };
}

function windowsForwarder(name: WindowsShim, node: string, entry: string, kept?: string): string {
  if (name === "cotal.cmd") return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n` +
    (kept ? `if not exist "${node}" goto kept\r\n` : "") + `"${node}" "${entry}" %*\r\nexit /b %errorlevel%\r\n` +
    (kept ? `:kept\r\n"%~dp0${basename(kept)}" %*\r\n` : "");
  if (name === "cotal.ps1") {
    const quote = (path: string) => `'${path.replaceAll("'", "''")}'`;
    const invoke = `& ${quote(node)} ${quote(entry)} @args`;
    const withInput = (command: string) => `if ($MyInvocation.ExpectingInput) { $input | ${command} } else { ${command} }`;
    if (!kept) return `${withInput(invoke)}\r\nexit $LASTEXITCODE\r\n`;
    const fallback = `& (Join-Path $PSScriptRoot ${quote(basename(kept))}) @args`;
    return `if (Test-Path -LiteralPath ${quote(node)} -PathType Leaf) {\r\n  ${withInput(invoke)}\r\n` +
      `} else {\r\n  ${withInput(fallback)}\r\n}\r\nexit $LASTEXITCODE\r\n`;
  }
  const shellPath = (file: string) => shellLiteral(file.replaceAll("\\", "/"));
  const invoke = `exec ${shellPath(node)} ${shellPath(entry)} "$@"`;
  return kept ? `#!/bin/sh\nif [ -f ${shellPath(node)} ]; then ${invoke}; fi\nexec ${shellPath(kept)} "$@"\n` : `#!/bin/sh\n${invoke}\n`;
}

function healWindowsForwarder(dir: string, name: WindowsShim, node: string, entry: string): CommandLineResult {
  const launcher = join(dir, name);
  const old = windowsForwarder(name, node, entry);
  const matches = (stat: Stats) => exactLauncher(launcher, stat, old);
  const stat = lstatSync(launcher, { throwIfNoEntry: false });
  if (!stat || !matches(stat)) return { state: "app" };
  let candidates: { file: string; stat: Stats }[];
  try {
    candidates = keptLaunchers(dir).flatMap(file => {
      const found = npmShim(dir, name, file);
      return found ? [{ file, stat: found.stat }] : [];
    });
  } catch { return { state: "app" }; }
  if (candidates.length !== 1) return { state: "app" };
  const original = candidates[0]!;
  const extension = extname(name);
  if (!extension) {
    return updateForwarder(launcher, stat, matches, original.file, windowsForwarder(name, node, entry, original.file));
  }
  // Keep the original until the new forwarder is installed. Each attempt owns its runnable
  // name, so rolling back a failed attempt cannot delete another attempt's fallback.
  const kept = join(dir, `.cotal-before-app.${process.pid}.${randomBytes(6).toString("hex")}${extension}`);
  linkSync(original.file, kept);
  let result: CommandLineResult;
  try {
    const linked = lstatSync(kept);
    if (linked.ino !== original.stat.ino || linked.dev !== original.stat.dev || !npmShim(dir, name, kept)) {
      throw new Error(`${original.file} changed while Cotal was restoring the kept launcher; nothing was replaced`);
    }
    result = updateForwarder(launcher, stat, matches, kept, windowsForwarder(name, node, entry, kept));
  } catch (error) { rmSync(kept, { force: true }); throw error; }
  const now = lstatSync(original.file, { throwIfNoEntry: false });
  if (now?.ino === original.stat.ino && now.dev === original.stat.dev) rmSync(original.file, { force: true });
  return result;
}

/** Adopt npm's Windows shims in the folders the terminal searches. */
export function adoptWindowsInstallerCommands(folders: readonly string[], node: string, entry: string, service: ServiceObservation): { launchers: readonly CommandLineResult[] } {
  if (/[\r\n%]/.test(node) || /[\r\n%]/.test(entry)) throw new Error("This app's folder cannot be written safely into a Windows command launcher.");
  const dirs = new Map<string, string>();
  for (const dir of folders) {
    const real = lstatSync(dir, { throwIfNoEntry: false }) && realpathSync.native(dir);
    if (real && statSync(real).isDirectory()) dirs.set(real.toLowerCase(), real);
  }
  const launchers = [...dirs.values()].flatMap(dir => windowsShims.map(name => {
    const launcher = join(dir, name);
    return { dir, name, launcher, found: npmShim(dir, name) };
  }));
  const results = launchers.map(({ dir, name, launcher, found }) => found
    ? replaceLauncher(launcher, found, service,
      (staged, kept) => writeFileSync(staged, windowsForwarder(name, node, entry, kept), { flag: "wx" }), extname(name))
    : healWindowsForwarder(dir, name, node, entry));
  return { launchers: results.filter(result => result.state !== "app") };
}

/** Repoint owned launchers only when this app and both native observations are usable. */
export async function adoptNativeInstallerCommands(home: string, paths: () => Pick<DaemonPaths, "state">, runtime = fileURLToPath(new URL("../..", import.meta.url))): Promise<{ launchers: readonly CommandLineResult[] } | { state: "app" }> {
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") return { state: "app" };
  if (!existsSync(join(runtime, "desktop-runtime.json")) || (!windows && temporaryCopy(runtime))) return { state: "app" };
  const resources = realpathSync(dirname(runtime));
  const app = join(resources, "bin", windows ? "cotal.cmd" : "cotal");
  if (!statSync(app).isFile()) throw new Error("This app's cotal command is missing. Reinstall the Cotal app.");
  accessSync(app, constants.X_OK);
  const { path } = await discoverDesktopApplicationPath(5_000, true, false);
  const service = observeService(paths(), true);
  if (!windows) return adoptInstallerCommands(home, app, service, path);

  return adoptWindowsInstallerCommands(path.split(";"), join(resources, "node.exe"), join(resources, "runtime", "dist", "cotal.js"), service);
}
