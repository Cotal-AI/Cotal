/** Declared agent-app updates and removals. Requests name only an installed connector; every child
 * command and removable path comes from its checked install declaration. */
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { writeSecretFileAtomic, type HarnessInstall, type HarnessRemove, type HarnessUpdate } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import { cancelled, stopIfCancelled, unlessStopped } from "./cancelled.js";
import type { DaemonPaths } from "./endpoint.js";

export type MaintainedApp = {
  readonly name: string;
  readonly requires: readonly string[];
  readonly install?: HarnessInstall;
};

/** `desktopApp` names the desktop app whose own copy is in use, because the command itself is not installed. */
type FreshApp = { readonly state: string; readonly version?: string; readonly desktopApp?: string };
type RunResult = { readonly code: number | null; readonly timedOut: boolean; readonly cancelled?: boolean };
export interface MaintenanceHost {
  readonly paths: DaemonPaths;
  readonly path: string;
  run(command: readonly string[], path: string): Promise<RunResult>;
  rerunInstaller(app: MaintainedApp, path: string): Promise<RunResult>;
  fresh(app: MaintainedApp, path: string): Promise<FreshApp>;
  runningAgents(app: string): Promise<number | undefined>;
  /** The person stopped the change. It counts until the change itself begins; `run` and `rerunInstaller` take it from there. */
  readonly signal?: AbortSignal;
}

interface InstallReceipt {
  readonly v: 1;
  readonly app: string;
  readonly method: string;
  readonly version: string;
  readonly installedAt: string;
}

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

function accountPath(raw: string, home = process.env.HOME || homedir()): string {
  if (raw.startsWith("~/")) return posix.join(home, ...raw.slice(2).split("/"));
  const match = /^%([A-Z]+)%\\(.+)$/.exec(raw);
  const root = match ? process.env[match[1]!] : undefined;
  if (!match || !root || !win32.isAbsolute(root)) throw new CommandFailure("refused", "UNSUPPORTED", "This agent app has no supported removal on this account.");
  return win32.join(root, match[2]!);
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
  return inventory.flatMap(row => row.agents ?? []).filter(agent => agent.state === "running" && agent.application === app).length;
}

async function runDeclared(app: MaintainedApp, operation: "update" | "remove", declaration: HarnessUpdate | HarnessRemove, host: MaintenanceHost): Promise<void> {
  if (declaration.kind === "paths") {
    try {
      for (const path of declaration.paths) {
        const target = accountPath(path);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (!stat) continue;
        rmSync(target, { recursive: stat.isDirectory(), force: true });
      }
    }
    catch { throw unknownOutcome(); }
    return;
  }
  let ran: RunResult;
  try { ran = declaration.kind === "installer" ? await host.rerunInstaller(app, host.path) : await host.run(declaration.argv, host.path); }
  catch { throw failed(app, operation); }
  if (ran.cancelled) throw cancelled(`You stopped the ${operation === "update" ? "update" : "removal"} of ${app.install?.title ?? app.name}.`);
  if (ran.timedOut) throw unknownOutcome();
  if (ran.code !== 0) throw failed(app, operation);
}

/** Run one checked declaration and return only after a fresh state/version read confirms it. */
export async function maintainAgentApp(app: MaintainedApp, operation: "update" | "remove", host: MaintenanceHost): Promise<FreshApp> {
  if (!system) throw unsupported(app, operation);
  const declaration = app.install?.[operation]?.[system];
  if (!declaration) throw unsupported(app, operation);
  const owned = readReceipt(host.paths, app.name);
  const readBefore = async (refusal: string): Promise<FreshApp> => {
    let before: FreshApp;
    try { before = await unlessStopped(host.fresh(app, host.path), host.signal); }
    catch { stopIfCancelled(host.signal); throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", refusal); }
    if (before.desktopApp) throw new CommandFailure("refused", "UNSUPPORTED", `This ${app.install?.title ?? app.name} comes with the ${before.desktopApp} app, which ${operation}s it. Nothing was changed.`);
    return before;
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
    if (running === undefined || running > 0)
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "Running agents must stop before this app can be removed.", { native: { code: "SEATS_ACTIVE" } });
  }
  // The last moment at which a stop means that nothing was changed.
  stopIfCancelled(host.signal);
  await runDeclared(app, operation, declaration, host);
  let fresh: FreshApp;
  try { fresh = await host.fresh(app, host.path); } catch { throw unknownOutcome(); }
  if (operation === "update" ? fresh.state === "missing" || !fresh.version : fresh.state !== "missing" && !fresh.desktopApp) throw unknownOutcome();
  if (operation === "update" && owned && fresh.version) {
    const receipt: InstallReceipt = { ...owned, version: fresh.version };
    try { writeSecretFileAtomic(agentAppReceiptFile(host.paths, app.name), `${JSON.stringify(receipt)}\n`); } catch { throw unknownOutcome(); }
  } else if (operation === "remove") {
    try { rmSync(agentAppReceiptFile(host.paths, app.name)); } catch { throw unknownOutcome(); }
  }
  return fresh;
}
