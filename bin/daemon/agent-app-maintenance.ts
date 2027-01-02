/** Declared agent-app updates and removals. Requests name only an installed connector; every child
 * command and removable path comes from its checked install declaration. */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, sep, win32 } from "node:path";
import { fileReplacer, writeSecretFileAtomic, type HarnessInstall, type HarnessRemove, type HarnessUpdate } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import { forgetRanScript } from "./agent-app-script.js";
import { cancelled, stopIfCancelled, unlessStopped } from "./cancelled.js";
import type { DaemonPaths } from "./endpoint.js";

export type MaintainedApp = {
  readonly name: string;
  readonly requires: readonly string[];
  readonly install?: HarnessInstall;
};

type FreshApp = { readonly state: string; readonly version?: string };
type RunResult = { readonly code: number | null; readonly timedOut: boolean; readonly cancelled?: boolean };
export interface MaintenanceHost {
  readonly paths: DaemonPaths;
  readonly path: string;
  run(command: readonly string[], path: string): Promise<RunResult>;
  rerunInstaller(app: MaintainedApp, path: string): Promise<RunResult>;
  /** Read the app anew. A copy that names no version is a failed read, unless `anyVersion` asks only whether there is one. */
  fresh(app: MaintainedApp, path: string, anyVersion?: true): Promise<FreshApp>;
  runningAgents(app: string): Promise<number | undefined>;
  /** The person stopped the change. It counts until the change itself begins; `run` and `rerunInstaller` take it from there. */
  readonly signal?: AbortSignal;
  readonly program?: string;
}

interface InstallReceipt {
  readonly v: 1;
  readonly app: string;
  readonly method: string;
  readonly version: string;
  readonly installedAt: string;
}

/** The native code of a removal that did nothing, because a program still runs from the app's files. */
export const APP_OPEN = "APP_OPEN";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,79}$/;
const system = process.platform === "darwin" || process.platform === "linux" || process.platform === "win32" ? process.platform : undefined;

function receipts(paths: DaemonPaths): string { return join(paths.state, "agent-apps", "installed"); }
export function agentAppReceiptFile(paths: DaemonPaths, app: string): string {
  if (!NAME.test(app)) throw new Error("invalid agent app name");
  return join(receipts(paths), `${app}.json`);
}

function validReceipt(raw: unknown, app: string): raw is InstallReceipt {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const row = raw as Record<string, unknown>;
  return Object.keys(row).every(key => ["v", "app", "method", "version", "installedAt"].includes(key))
    && row.v === 1 && row.app === app && typeof row.method === "string" && row.method.length > 0 && row.method.length <= 64
    && typeof row.version === "string" && VERSION.test(row.version) && typeof row.installedAt === "string"
    && Number.isFinite(Date.parse(row.installedAt));
}

function privateDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && (process.platform === "win32" || (stat.mode & 0o077) === 0);
  } catch { return false; }
}

function readReceipt(paths: DaemonPaths, app: string): InstallReceipt | undefined {
  const file = agentAppReceiptFile(paths, app);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || process.platform !== "win32" && (stat.mode & 0o077) !== 0) return undefined;
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    return validReceipt(data, app) ? data : undefined;
  } catch { return undefined; }
}

/** Record a verified install made through Cotal's declared installer. */
export function recordAgentAppInstall(paths: DaemonPaths, app: string, version: string): void {
  if (!NAME.test(app) || !VERSION.test(version) || !system) throw unknownOutcome();
  const root = join(paths.state, "agent-apps"), folder = receipts(paths);
  try {
    // Two apps can finish at the same moment, so a folder the other one just made is fine.
    for (const dir of [root, folder]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch { throw unknownOutcome(); }
  if (!privateDirectory(root) || !privateDirectory(folder)) throw unknownOutcome();
  const receipt: InstallReceipt = { v: 1, app, method: `installer-${system}`, version, installedAt: new Date().toISOString() };
  try { writeSecretFileAtomic(agentAppReceiptFile(paths, app), `${JSON.stringify(receipt)}\n`); }
  catch { throw unknownOutcome(); }
}

function accountLocation(raw: string): { root: string; parts: string[] } {
  if (raw.startsWith("~/")) return { root: process.env.HOME || homedir(), parts: raw.slice(2).split("/") };
  const match = /^%([A-Z]+)%\\(.+)$/.exec(raw);
  const root = match ? process.env[match[1]!] : undefined;
  if (!match || !root || !win32.isAbsolute(root)) throw new CommandFailure("refused", "UNSUPPORTED", "This agent app has no supported removal on this account.");
  return { root, parts: match[2]!.split("\\") };
}

const accountPath = (raw: string): string => {
  const { root, parts } = accountLocation(raw);
  return join(root, ...parts);
};

/** Resolve the account root, but never follow a link below it except when checking a maker's launcher. */
function removalPath(raw: string): string {
  const { root, parts } = accountLocation(raw);
  let parent = realpathSync.native(root);
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    if (!lstatSync(parent).isDirectory()) throw new Error("redirected installation folder");
  }
  return join(parent, parts.at(-1)!);
}

/** Whether the program that PATH finds lies in what the removal deletes, and so does what it leads to. */
function inDeclaredPaths(paths: readonly string[], program: string): boolean {
  const fold = (path: string) => system === "win32" ? path.toLowerCase() : path;
  const own = paths.flatMap(raw => { try { return [fold(removalPath(raw))]; } catch { return []; } });
  const within = (path: string) => own.some(item => fold(path) === item || fold(path).startsWith(item + sep));
  try { return within(join(realpathSync.native(dirname(program)), basename(program))) && within(realpathSync.native(program)); }
  catch { return false; }
}

/** These fixed paths cover only the maker's default standalone installation. OpenCode's own copy is removed although another one comes first on PATH. */
function matchesRemovalProgram(app: string, paths: readonly string[], program: string | undefined): boolean {
  if (app === "opencode") return true;
  if (!program || !paths[0]) return false;
  if (app !== "codex" && app !== "claude") return inDeclaredPaths(paths, program);
  try {
    const first = accountPath(paths[0]);
    const expected = app === "codex" && system === "win32" ? join(first, "codex.exe") : first;
    const same = (a: string, b: string) => system === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!same(program, expected)) return false;
    const launcher = removalPath(paths[0]);
    const store = removalPath(paths.at(-1)!);
    const launcherStat = lstatSync(launcher);
    if (!lstatSync(store).isDirectory()) return false;
    if (app === "claude" && system === "win32" && launcherStat.isFile()) return true;
    if (!launcherStat.isSymbolicLink()) return false;
    if (app === "codex") {
      const defaultHome = accountPath(system === "win32" ? "%USERPROFILE%\\.codex" : "~/.codex");
      const installDir = process.env.CODEX_INSTALL_DIR?.trim();
      const codexHome = process.env.CODEX_HOME?.trim();
      const defaultBin = system === "win32" ? first : dirname(first);
      if ((codexHome && !same(join(codexHome), defaultHome)) || (installDir && !same(join(installDir), defaultBin))) return false;
    }
    const standalone = realpathSync.native(store);
    const target = realpathSync.native(program);
    const relative = (system === "win32" ? win32 : posix).relative(standalone, target);
    if (app === "claude") return /^[^\\/]+$/.test(relative) && lstatSync(target).isFile();
    if (!/^releases[\\/][^\\/]+[\\/](?:bin[\\/])?codex(?:\.exe)?$/i.test(relative)) return false;
    if (system === "darwin" && paths.length === 3) {
      const helper = removalPath(paths[1]!);
      const stat = lstatSync(helper, { throwIfNoEntry: false });
      if (stat && (!stat.isSymbolicLink() || !/^releases\/[^/]+\/bin\/codex-code-mode-host$/.test(posix.relative(standalone, realpathSync.native(helper))))) return false;
    }
    return true;
  } catch { return false; }
}

export function maintenanceOffers(app: MaintainedApp, paths: DaemonPaths, version: string | undefined, program: string | undefined): { update?: true; remove?: true; removeAfterUpdate?: true } {
  if (!system) return {};
  const update = app.install?.update?.[system] !== undefined, remove = app.install?.remove?.[system];
  const receipt = remove && version ? readReceipt(paths, app.name) : undefined;
  const standard = receipt && remove && (remove.kind !== "paths" || matchesRemovalProgram(app.name, remove.paths, program));
  return {
    ...(update ? { update: true } : {}),
    ...(!standard ? {} : receipt?.version === version ? { remove: true } : update ? { removeAfterUpdate: true } : {}),
  };
}

function unsupported(app: MaintainedApp, operation: "update" | "remove"): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", `${app.install?.title ?? app.name} has no declared ${operation} for this operating system.`);
}

function failed(app: MaintainedApp, operation: "update" | "remove"): CommandFailure {
  return new CommandFailure("failed", "OPERATION_FAILED", `${app.install?.title ?? app.name} ${operation} could not finish.`);
}

function unknownOutcome(): CommandFailure {
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", "The agent app changed, but Cotal could not confirm its current state. Check again before trying another change.");
}

/** Refuse removal while any hosted Manager inventory is unreadable or still runs the app. */
export function runningAgentCount(inventory: readonly { readonly state: string; readonly agents?: readonly { readonly state: string; readonly application: string }[] }[], app: string): number | undefined {
  if (inventory.some(row => row.state !== "read" || !Array.isArray(row.agents))) return undefined;
  return inventory.flatMap(row => row.agents ?? []).filter(agent => agent.state === "running" && (agent.application === app || app === "claude" && agent.application === "claude-code")).length;
}

async function runDeclared(app: MaintainedApp, operation: "update" | "remove", declaration: HarnessUpdate | HarnessRemove, host: MaintenanceHost): Promise<void> {
  if (declaration.kind === "paths") {
    removeDeclaredPaths(app, declaration.paths);
    return;
  }
  let ran: RunResult;
  try { ran = declaration.kind === "installer" ? await host.rerunInstaller(app, host.path) : await host.run(declaration.argv, host.path); }
  catch { throw failed(app, operation); }
  if (ran.cancelled) throw cancelled(`You stopped the ${operation === "update" ? "update" : "removal"} of ${app.install?.title ?? app.name}.`);
  if (ran.timedOut) throw unknownOutcome();
  if (ran.code !== 0) throw failed(app, operation);
}

function notRemoved(app: MaintainedApp, why: "open" | "refused"): CommandFailure {
  const title = app.install?.title ?? app.name;
  return why === "open" ? new CommandFailure("failed", "OPERATION_FAILED", `${title} is still open. Close it, then try again. Nothing was removed.`, { native: { code: APP_OPEN } })
    : new CommandFailure("failed", "OPERATION_FAILED", `Cotal couldn't remove ${title}. Nothing was removed.`);
}

/** One copy of an app as it is now: its file, the version that was read, and the record of Cotal's own installation of it. */
export function appCopyIdentity(paths: DaemonPaths, app: string, program: string, version: string | undefined): string {
  const file = realpathSync.native(program), { dev, ino, size, mtimeNs } = lstatSync(file, { bigint: true });
  return createHash("sha256").update(JSON.stringify([program, file, String(dev), String(ino), String(size), String(mtimeNs), version ?? null, readReceipt(paths, app) ?? null])).digest("hex");
}

/** Windows lets a running program be renamed and refuses only its deletion, so look for one before the first change. Opening writes nothing. */
function heldOpen(path: string): boolean {
  const stat = lstatSync(path);
  if (stat.isDirectory()) return readdirSync(path).some(name => heldOpen(join(path, name)));
  if (!stat.isFile()) return false;
  try { closeSync(openSync(path, "r+")); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EBUSY"; }
}

function removeDeclaredPaths(app: MaintainedApp, paths: readonly string[]): void {
  if (system === "win32" && paths.some(raw => {
    // A path that can't be looked at is left to the removal below, which names what happened.
    try { return heldOpen(removalPath(raw)); } catch { return false; }
  })) throw notRemoved(app, "open");
  let changed = false;
  for (const raw of paths) {
    let staging: string | undefined;
    let moved = false;
    let removing = false;
    try {
      // Do not traverse a redirected install parent. The leaf itself may be a maker link/junction.
      const target = removalPath(raw);
      const parent = dirname(target);
      const stat = lstatSync(target, { throwIfNoEntry: false });
      if (!stat) continue;
      removing = true;
      if (stat.isDirectory() && system === "win32") {
        // Recursive deletion can partly empty a directory before returning a sharing violation.
        staging = mkdtempSync(join(parent, ".cotal-remove-"));
        const staged = join(staging, basename(target));
        // A folder can't be renamed while a virus scanner reads a file in it, for example right after its program ended.
        fileReplacer(2_000)(target, staged);
        moved = true;
        changed = true;
        rmSync(staging, { recursive: true });
      } else if (stat.isDirectory()) {
        changed = true;
        rmSync(target, { recursive: true });
      } else {
        unlinkSync(target);
        changed = true;
      }
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (staging && !moved) {
        try { rmSync(staging, { recursive: true }); } catch { throw unknownOutcome(); }
      }
      if (code === "ENOENT" && !removing) continue;
      if (!changed) throw notRemoved(app, "refused");
      throw unknownOutcome();
    }
  }
}

/** Whether every declared path is really gone. One that can't be looked at isn't. */
function declaredPathsGone(paths: readonly string[]): boolean {
  return paths.every(raw => {
    try { return lstatSync(removalPath(raw), { throwIfNoEntry: false }) === undefined; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  });
}

/** Run one checked declaration and return only after a fresh state/version read confirms it.
 *  `otherCopy` says that Cotal's own copy was removed and the app found now is another one. */
export async function maintainAgentApp(app: MaintainedApp, operation: "update" | "remove", host: MaintenanceHost): Promise<FreshApp & { readonly otherCopy?: true }> {
  if (!system) throw unsupported(app, operation);
  const declaration = app.install?.[operation]?.[system];
  if (!declaration) throw unsupported(app, operation);
  const owned = readReceipt(host.paths, app.name);
  const readBefore = async (refusal: string): Promise<FreshApp> => {
    try { return await unlessStopped(host.fresh(app, host.path), host.signal); }
    catch { stopIfCancelled(host.signal); throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", refusal); }
  };
  if (operation === "update") {
    const before = await readBefore("Cotal could not read this agent app before updating it. Nothing was changed.");
    if (before.state === "missing" || !before.version)
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "Cotal could not verify an installed version before updating it. Nothing was changed.");
  }
  if (operation === "remove") {
    const receipt = owned;
    if (!receipt)
      throw new CommandFailure("refused", "UNSUPPORTED", `This copy of ${app.install?.title ?? app.name} was not installed by Cotal, so Cotal will not remove it.`);
    const before = await readBefore("Cotal could not read this agent app before removing it. Nothing was changed.");
    if (before.state === "missing" || before.version !== receipt.version)
      throw new CommandFailure("refused", "CONFLICT", "This agent app no longer matches the copy Cotal installed. Nothing was removed.");
    const running = await unlessStopped(host.runningAgents(app.name), host.signal);
    if (running === undefined)
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "Cotal can't confirm which agents are running. Nothing was removed. Choose Check again.");
    if (running > 0)
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "Running agents must stop before this app can be removed.", { native: { code: "SEATS_ACTIVE" } });
    if (declaration.kind === "paths" && !matchesRemovalProgram(app.name, declaration.paths, host.program))
      throw new CommandFailure("refused", "UNSUPPORTED", `Cotal can't remove this copy of ${app.install?.title ?? app.name}. Nothing was removed.`);
  }
  // The last moment at which a stop means that nothing was changed.
  stopIfCancelled(host.signal);
  await runDeclared(app, operation, declaration, host);
  // PATH can find another copy afterwards, so the declared paths say whether Cotal's own is gone.
  if (operation === "remove" && declaration.kind === "paths") {
    if (!declaredPathsGone(declaration.paths)) throw unknownOutcome();
    try {
      rmSync(agentAppReceiptFile(host.paths, app.name));
      forgetRanScript(host.paths, app.name);
      const left = await host.fresh(app, host.path, true);
      return left.state === "missing" ? left : { ...left, otherCopy: true };
    } catch { throw unknownOutcome(); }
  }
  let fresh: FreshApp;
  try { fresh = await host.fresh(app, host.path); } catch { throw unknownOutcome(); }
  if (operation === "update" ? fresh.state === "missing" || !fresh.version : fresh.state !== "missing") throw unknownOutcome();
  if (operation === "update" && owned && fresh.version) {
    const receipt: InstallReceipt = { ...owned, version: fresh.version };
    try { writeSecretFileAtomic(agentAppReceiptFile(host.paths, app.name), `${JSON.stringify(receipt)}\n`); } catch { throw unknownOutcome(); }
  } else if (operation === "remove") {
    try { rmSync(agentAppReceiptFile(host.paths, app.name)); } catch { throw unknownOutcome(); }
    forgetRanScript(host.paths, app.name);
  }
  return fresh;
}
