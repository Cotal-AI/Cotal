import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { CommandFailure, recoveryProcessStartToken } from "@cotal-ai/workspace";
import { cliPackageRoot } from "../seed/paths.js";

const RUN_FILE = "desktop-update-run.json";
const PHASES = ["starting", "downloading", "installing", "handed-off", "installed", "current", "failed"] as const;
type Phase = (typeof PHASES)[number];
const TERMINAL: readonly Phase[] = ["installed", "current", "failed", "handed-off"];

/** The record the app writes for one update. Whoever finds a live one joins it. */
interface Run { schema: 1; id: string; pid: number; start: string; phase: Phase; target?: string; reason?: string; code?: number }

export interface Launched {
  /** Set once the launched app process has ended. */
  exit(): { code: number | null; stderr: string } | undefined;
  release(): void;
}

export interface DesktopUpdateHost {
  platform: NodeJS.Platform;
  /** The app's bundled runtime folder. */
  root: string;
  /** The app's config folder, where its update records live. */
  configDir: string | undefined;
  executable: string | undefined;
  /** Windows: the installer's result file. */
  setupResult: string | undefined;
  out(line: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  launch(file: string): Launched;
  /** The start token of a process, or undefined once it has ended. */
  ownerStart(pid: number): string | undefined;
  /** The version the background service runs, null when none is set up, or undefined when it does not answer. */
  serviceVersion(): Promise<string | null | undefined>;
  limits: { start: number; run: number; service: number; poll: number };
}

export function desktopRuntimeRoot(): string | undefined {
  const root = cliPackageRoot();
  return existsSync(join(root, "desktop-runtime.json")) ? root : undefined;
}

function appConfig(platform: NodeJS.Platform): string | undefined {
  const base = platform === "win32" ? process.env.APPDATA
    : platform === "darwin" ? join(homedir(), "Library", "Application Support") : undefined;
  return base && isAbsolute(base) ? join(base, "ai.cotal.desktop") : undefined;
}

function launchApp(file: string, args: readonly string[] = ["--update"]): Launched {
  const child = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"], detached: true, windowsHide: true });
  let stderr = "", ended: { code: number | null; stderr: string } | undefined;
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (text: string) => { if (stderr.length < 2000) stderr += text; });
  child.on("error", error => { ended = { code: 1, stderr: error.message }; });
  child.on("close", code => { ended ??= { code, stderr: stderr.trim() }; });
  return { exit: () => ended, release() { child.stderr!.destroy(); child.unref(); } };
}

/** The start token of a running process. Windows still answers for an ended one while another process holds it, so ask first whether it runs. */
function runningStart(pid: number): string | undefined {
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined; }
  return recoveryProcessStartToken(pid);
}

export function desktopUpdateHost(root: string, overrides: Partial<DesktopUpdateHost> & { out: (line: string) => void }): DesktopUpdateHost {
  const platform = overrides.platform ?? process.platform;
  return {
    platform, root,
    configDir: appConfig(platform),
    executable: undefined,
    setupResult: platform === "win32" && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "CotalSetup", "result.json") : undefined,
    now: Date.now,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    launch: launchApp,
    ownerStart: runningStart,
    serviceVersion: async () => undefined,
    limits: { start: 60_000, run: 30 * 60_000, service: 120_000, poll: 250 },
    ...overrides,
  };
}

function linuxRefusal(): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", "this Cotal runtime belongs to the Linux app package, which has no updater; nothing was changed", {
    remedy: "update the app with the package manager: install the newer .deb with apt or the newer .rpm with dnf; no npm self-update was attempted",
  });
}

function appExecutable(h: DesktopUpdateHost): string {
  const file = h.executable ?? (h.platform === "darwin" ? join(dirname(dirname(h.root)), "MacOS", "cotal-desktop") : join(dirname(h.root), "cotal-desktop.exe"));
  const layout = h.platform === "darwin" ? basename(dirname(dirname(h.root))) === "Contents" : existsSync(join(dirname(h.root), "uninstall.exe"));
  try {
    if (!layout || !lstatSync(file).isFile()) throw new Error("not a file");
    if (h.platform !== "win32") accessSync(file, constants.X_OK);
  } catch {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the Cotal app program was not found at ${file}; nothing was changed`, { remedy: "reinstall the Cotal app, then run `cotal update --self` again" });
  }
  return file;
}

function damaged(path: string, why: string): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the update record ${path} cannot be read (${why}); nothing was changed`, {
    remedy: "check that no Cotal update is running, remove that file, and run `cotal update --self` again",
  });
}

function readRun(path: string): Run | undefined {
  let text: string;
  try {
    if (!lstatSync(path).isFile()) throw damaged(path, "not a regular file");
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error instanceof CommandFailure ? error : damaged(path, (error as Error).message);
  }
  let run: Partial<Run>;
  try { run = JSON.parse(text); } catch { throw damaged(path, "invalid JSON"); }
  const optionalText = (value: unknown) => value === undefined || typeof value === "string";
  if (text.length > 8192 || run.schema !== 1 || typeof run.id !== "string" || !Number.isSafeInteger(run.pid) || run.pid! <= 0 || typeof run.start !== "string"
    || !PHASES.includes(run.phase as Phase) || !optionalText(run.target) || !optionalText(run.reason) || !(run.code === undefined || Number.isSafeInteger(run.code))) throw damaged(path, "unexpected contents");
  return run as Run;
}

function alive(h: DesktopUpdateHost, run: Run): boolean {
  try { return h.ownerStart(run.pid) === run.start; } catch { return true; }
}

/** Remembers that the end of this run was told, so the next call starts a new update. Only the app moves a record aside: it does that alone,
 *  behind a lock, and a rename here could take away a run that the app began meanwhile. */
function told(path: string, run: Run): void {
  try { writeFileSync(`${path}.reported`, JSON.stringify(run), { mode: 0o600 }); } catch { /* the next call tells it once more */ }
}

function unconfirmed(message: string, remedy?: string): CommandFailure {
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", message, remedy ? { remedy } : {});
}

function failedRun(run: Run): CommandFailure {
  const reason = run.reason ?? "the app update did not finish";
  if (run.code === 20 || run.code === 21)
    return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${reason} Nothing was changed.`, { remedy: "stop the named agents or close the named program, then run `cotal update --self` again" });
  return new CommandFailure("failed", "OPERATION_FAILED", `the app update failed: ${reason}`);
}

function handedOff(h: DesktopUpdateHost, run: Run): void {
  h.out(`The installer is replacing Cotal${run.target ? ` with ${run.target}` : ""}. The result is not confirmed yet; run \`cotal update --self\` again to see it.`);
}

async function confirmService(h: DesktopUpdateHost, target: string | undefined): Promise<void> {
  if (!target) throw unconfirmed("the app reported an installed update without naming its version");
  const deadline = h.now() + h.limits.service;
  for (;;) {
    const seen = await h.serviceVersion();
    if (seen === null) return h.out(`Updated Cotal to ${target}. No background service is set up.`);
    if (seen === target) break;
    if (h.now() >= deadline) throw unconfirmed(`Cotal ${target} is installed, but the background service ${seen ? `still runs ${seen}` : "did not answer"}; the update is not confirmed`,
      "run `cotal daemon status`; a service that waits for running agents switches to the new version when they stop");
    await h.sleep(h.limits.poll);
  }
  h.out(`Updated Cotal to ${target}. The background service runs ${target}.`);
}

async function finish(h: DesktopUpdateHost, run: Run): Promise<void> {
  if (run.phase === "current") h.out("Cotal is up to date.");
  else if (run.phase === "handed-off") handedOff(h, run);
  else if (run.phase === "failed") throw failedRun(run);
  else await confirmService(h, run.target);
}

function readJson(path: string, limit: number): Record<string, unknown> | undefined {
  try { const text = readFileSync(path, "utf8"); return text.length <= limit ? JSON.parse(text) : undefined; } catch { return undefined; }
}

function installerResult(h: DesktopUpdateHost, run: Run): Run | undefined {
  const result = h.setupResult ? readJson(h.setupResult, 65_536) : undefined;
  if (!result || result.schema !== 1 || result.toVersion !== run.target) return undefined;
  const message = typeof result.message === "string" ? result.message : `Setup code ${String(result.code)}`;
  const code = typeof result.code === "number" ? result.code : undefined;
  const done = code === 0 && result.outcome === "updated" || code === 23 && (result.outcome === "started-unconfirmed" || result.outcome === "updated-with-loss");
  return { ...run, phase: done ? "installed" : "failed", reason: message, ...(code === undefined ? {} : { code }) };
}

function appReceipt(h: DesktopUpdateHost, run: Run): Run | undefined {
  for (const name of ["desktop-apply.json", "desktop-handover.json"]) {
    const receipt = h.configDir ? readJson(join(h.configDir, name), 8192) : undefined;
    if (!receipt || receipt.target !== run.target || (receipt.phase !== "installed" && receipt.phase !== "failed")) continue;
    return { ...run, phase: receipt.phase, ...(typeof receipt.reason === "string" ? { reason: receipt.reason } : {}) };
  }
  return undefined;
}

/** A run the installer took over: its result comes from the installer's and the app's own records. */
async function reportHandedOff(h: DesktopUpdateHost, path: string, run: Run): Promise<void> {
  if (alive(h, run)) return handedOff(h, run);
  const settled = installerResult(h, run) ?? appReceipt(h, run);
  told(path, run);
  if (!settled) throw unconfirmed(`the installer was started for Cotal${run.target ? ` ${run.target}` : ""} but no result was recorded; the update is not confirmed`, "open the Cotal app to see its update result");
  await finish(h, settled);
}

function shown(h: DesktopUpdateHost, run: Run, last: Phase | undefined): void {
  if (run.phase === last) return;
  const version = run.target ? ` ${run.target}` : "";
  if (run.phase === "starting") h.out("Starting the Cotal app update...");
  else if (run.phase === "downloading") h.out(`Downloading Cotal${version}...`);
  else if (run.phase === "installing") h.out(`Installing Cotal${version}...`);
}

async function waitForRecord(h: DesktopUpdateHost, path: string, joined: Run | undefined, staleId: string | undefined, launched: Launched | undefined): Promise<Run> {
  const began = h.now();
  let follow = joined, last: Phase | undefined;
  for (;;) {
    const run = readRun(path);
    if (!follow && run && run.id !== staleId) follow = run;
    if (!follow) {
      const ended = launched?.exit();
      if (ended && ended.code !== 0) throw ended.code === 2
        ? new CommandFailure("refused", "UNSUPPORTED", ended.stderr || "this Cotal app cannot update itself")
        : new CommandFailure("failed", "OPERATION_FAILED", `the Cotal app could not start the update${ended.stderr ? `: ${ended.stderr}` : ""}`);
      if (h.now() - began > h.limits.start) throw unconfirmed("the Cotal app did not start an update, so nothing is confirmed");
    } else {
      if (run?.id !== follow.id) throw unconfirmed("the update record changed while waiting, so the outcome is not confirmed");
      shown(h, run, last);
      last = run.phase;
      if (TERMINAL.includes(run.phase)) return run;
      if (!alive(h, run)) { told(path, run); throw unconfirmed("the update stopped before it finished, so its outcome is unconfirmed; nothing restarted it", "run `cotal update --self` again to start a new update"); }
      if (h.now() - began > h.limits.run) throw unconfirmed("the update is still running after 30 minutes; it is not confirmed");
    }
    await h.sleep(h.limits.poll);
  }
}

/** `cotal update --self` on an app-owned runtime: the app runs the update, this command joins or starts it and reports its result. */
export async function updateDesktopApp(h: DesktopUpdateHost, stopAgents: boolean): Promise<void> {
  if (h.platform === "linux") throw linuxRefusal();
  if (h.platform !== "darwin" && h.platform !== "win32") throw new CommandFailure("refused", "UNSUPPORTED", `the Cotal app has no updater on ${h.platform}; nothing was changed`);
  if (stopAgents) throw new CommandFailure("refused", "UNSUPPORTED", "the app update never stops agents, so --stop-agents does not apply; nothing was changed");
  if (!h.configDir) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the Cotal app config folder cannot be located; nothing was changed");
  const path = join(h.configDir, RUN_FILE);
  const found = readRun(path), prior = found && readJson(`${path}.reported`, 8192)?.id === found.id ? undefined : found;
  if (prior?.phase === "handed-off") return reportHandedOff(h, path, prior);
  const live = prior !== undefined && !TERMINAL.includes(prior.phase) ? prior : undefined;
  if (live && !alive(h, live)) {
    told(path, live);
    throw unconfirmed("the update that was running stopped before it finished, so its outcome is unconfirmed; nothing restarted it", "run `cotal update --self` again to start a new update");
  }
  const launched = live ? undefined : h.launch(appExecutable(h));
  try { await finish(h, await waitForRecord(h, path, live, found?.id, launched)); }
  finally { launched?.release(); }
}
