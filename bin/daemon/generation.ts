/** Validate an installed replacement before releasing the daemon to its recorded supervisor. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { claimUpdateClosureAccess, codeSpan, connectorConfigDir, deferredUpdateActivation, executionIdentity, extensionProvides, hasCurrentConnectorSelection, installationWriter, installedExtensionVersion, isReleaseExtension, isWorkflowUpdateWait, linuxUpdateActivationFenced, loadExtensionsManifest, logicalExecutionEntry, readUpdateRecovery, recordUpdateActivation, recoveryDisposition, updateActivationBlocked } from "@cotal-ai/workspace";
import { observeExecutionVersion, selectExecutionProgram } from "../cotal.js";
import { appNode } from "./app-node.js";
import { accountApplicationPath } from "./desktop-path.js";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { ManagerStartupError } from "./manager-start-failure.js";
import { windowsActivationDeferral, windowsActivationDeferred } from "./update-windows-result.js";
import { daemonCommandCopy } from "./guidance.js";
import type { DaemonGenerationMeta } from "./protocol.js";

const AGENTS_WAIT_PREFIX = /^(?:waiting for \d+ seat\(s\) on |The new Cotal version is waiting for the running agents to finish\.|The background service will switch to the new version after the running agents finish\.)/;

/** The version that a start of the installed Cotal runs now. A program that was not started through Cotal's start file names the installed entry. */
export function installedGenerationVersion(entry?: string): string {
  const selected = selectExecutionProgram(entry ? dirname(dirname(entry)) : dirname(packageFile()));
  const pkg = JSON.parse(readFileSync(join(selected.root, "package.json"), "utf8"));
  if (typeof pkg.version !== "string" || !pkg.version) throw new Error("the daemon's CLI version is not identifiable");
  return pkg.version;
}

export class ReplacedDaemonGeneration extends Error {
  constructor(readonly loaded: string, readonly installed: string) {
    super(`daemon loaded CLI ${loaded}, but the installed CLI is ${installed}; refusing to launch a hosted Manager from the replaced installation`);
    this.name = "ReplacedDaemonGeneration";
  }
}

export function hasDeferredWindowsManagerStart(installed: string): boolean {
  if (process.platform !== "win32") return false;
  try { return !updateActivationBlocked() && windowsActivationDeferral(installed) === windowsActivationDeferred; }
  catch { return false; }
}

export function deferredWindowsManagerStart(installed: string, home?: string): { reason: string; next: string } | undefined {
  if (!hasDeferredWindowsManagerStart(installed)) return;
  return {
    reason: windowsActivationDeferred,
    next: `Choose Restart in Background service in the app, or run ${codeSpan(daemonCommandCopy("stop", home))} and then ${codeSpan(daemonCommandCopy("start", home))}. Review which agents will stop before confirming.`,
  };
}

/** Refuse connector work while an update is unfinished. A running update ends by itself. One that stopped
 *  stays until the command that finishes it runs. */
function assertUpdateFinished(): void {
  if (!updateActivationBlocked()) return;
  const record = readUpdateRecovery();
  const decision = record && !linuxUpdateActivationFenced(record) ? recoveryDisposition(record) : undefined;
  if (!decision || decision.action === "active")
    throw new ManagerStartupError("update-pending", "an update is in progress, retry in a minute", "The background service tries again by itself when the update ends.");
  throw new ManagerStartupError("update-pending", `the last Cotal update stopped before it finished. ${decision.instruction}`, decision.instruction);
}

export async function reconcileHostedConnectors(version: string): Promise<void> {
  assertUpdateFinished();
  const installed = installedGenerationVersion();
  if (installed !== version) throw new ReplacedDaemonGeneration(version, installed);
  if (!connectorSetCurrent(version)) await reconcileInstalledGeneration();
}

/** Whether the connectors on this computer are set up for this version, with no setup of them left unfinished. */
function connectorSetCurrent(version: string): boolean {
  try {
    const seed = join(connectorConfigDir(), "seed");
    const stamp = JSON.parse(readFileSync(join(seed, "stamp.json"), "utf8"));
    const skewed = loadExtensionsManifest().extensions.some((entry) => entry.pkg.startsWith("@cotal-ai/") && entry.version !== version);
    // The app checks and repairs its selection separately before the Manager launches.
    return stamp?.generation === version && !skewed && !existsSync(join(seed, "reconcile.cursor.json")) &&
      (process.platform === "win32" || hostedDesktopRuntime() || hasCurrentConnectorSelection({ allowUnretained: true }));
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

/** Bring the copies of Cotal inside the agent apps to this version where their own check says that they are behind. Undefined while an update is
 *  unfinished or this version's connectors are not set up: nothing was asked then. Otherwise one line for each app that was refreshed or left. */
export async function refreshOwedConnectors(version: string, signal: AbortSignal): Promise<string[] | undefined> {
  try { if (updateActivationBlocked() || installedGenerationVersion() !== version || !connectorSetCurrent(version)) return undefined; }
  catch { return undefined; }
  // The service's own PATH can lack the folder of an agent app. Its Managers find the app through the account's shell, and so does this.
  const first = await accountApplicationPath(), read = "rest" in first && first.rest ? await first.rest : first;
  const said = await runInstalledCli(["ext", "__refresh-owed"], "an agent app's copy of Cotal could not be brought to this version", { signal, ...("path" in read ? { path: read.path } : {}) });
  return said.split(/\r?\n/).map(line => stripVTControlCharacters(line).trim()).filter(Boolean);
}

function hostedDesktopRuntime(): boolean {
  const identity = executionIdentity();
  return identity !== undefined && existsSync(join(dirname(dirname(identity.loadedEntry)), "desktop-runtime.json"));
}

/** An app's hosted Manager must use its current connector set before launch or replacement. */
export function hostedAppConnectorMismatch(version: string): string | undefined {
  if (!hostedDesktopRuntime()) return;
  if (process.platform !== "win32" && !hasCurrentConnectorSelection())
    return `This Cotal app has no selected connector set for ${version}.`;
  for (const entry of loadExtensionsManifest().extensions) {
    if (!isReleaseExtension(entry) || !extensionProvides(entry).some(provider => provider.kind === "connector" || provider.kind === "connector-setup")) continue;
    const installed = entry.version === version ? installedExtensionVersion(entry.pkg) : entry.version;
    if (installed !== version)
      return installed
        ? `Connector ${entry.pkg}@${installed} does not match this Cotal app's version ${version}.`
        : `Connector ${entry.pkg} is missing from this Cotal app's ${version} connector set.`;
  }
}

function packageFile(): string {
  const logical = logicalExecutionEntry();
  if (logical) return join(dirname(dirname(logical)), "package.json");
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++, dir = dirname(dir)) {
    const path = join(dir, "package.json");
    try { if (JSON.parse(readFileSync(path, "utf8")).name === "cotal-ai") return path; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  throw new Error("the daemon's CLI package is not identifiable");
}

async function reconcileInstalledGeneration(): Promise<void> {
  await runInstalledSeed([], "replacement connector reconciliation failed");
}

/** Repair this home's connector setup with the daemon's own installed CLI: the same repair
 *  `cotal ext seed --repair` runs, with no terminal. Any failure names the CLI's own refusal and its next step. */
export async function repairInstalledConnectors(version: string): Promise<void> {
  assertUpdateFinished();
  const installed = installedGenerationVersion();
  if (installed !== version) throw new ReplacedDaemonGeneration(version, installed);
  await runInstalledSeed(["--repair"], "connector repair failed");
}

/** The CLI's refusal as one line: its last message and, when it printed one, the next step below it. A
 *  service without a UTF-8 locale gets the step's arrow in ASCII, and one with FORCE_COLOR gets colors. */
export function refusalLine(stderr: string): string | undefined {
  const lines = stripVTControlCharacters(stderr).trim().split(/\r?\n/).map((line) => line.trim());
  const step = /^(?:↳|->) (.*)$/.exec(lines.at(-1) ?? "")?.[1];
  if (step !== undefined) lines.pop();
  return [lines.at(-1), step && `Next: ${step}`].filter(Boolean).join(". ") || undefined;
}

/** The end of the CLI's output to keep: room for a refusal and a next step that both name a long path. */
const MAX_SEED_OUTPUT = 16_384;

async function runInstalledSeed(flags: readonly string[], failure: string): Promise<void> {
  await runInstalledCli(["ext", "seed", ...flags], failure);
}

/** Run the service's own installed CLI without a terminal, and return what it printed. */
async function runInstalledCli(args: readonly string[], failure: string, more: { readonly path?: string; readonly signal?: AbortSignal } = {}): Promise<string> {
  const file = packageFile();
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [join(dirname(file), "dist", "cotal.js"), ...args], { env: { ...process.env, ...(more.path ? { PATH: more.path } : {}), COTAL_SKIP_CONNECTOR_SEED: "1" }, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true, ...(more.signal ? { signal: more.signal } : {}) });
    let error = "", output = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { output = (output + chunk).slice(-MAX_SEED_OUTPUT); });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { error = (error + chunk).slice(-MAX_SEED_OUTPUT); });
    // A cold home reconciles every built-in before Manager readiness is bounded.
    const timeoutMs = 10 * 60_000;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.once("error", (cause) => { clearTimeout(timer); reject(cause); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else {
        const cause = timedOut ? `timed out after ${timeoutMs}ms, signal ${signal ?? "unknown"}` : signal ? `signal ${signal}` : `exit ${code}`;
        const detail = refusalLine(error);
        reject(new Error(`${failure} (${cause})${detail ? `: ${detail}` : ""}`));
      }
    });
  });
}

/** Poll cheap package metadata. Expensive validation and activation attempts back off on failure.
 *  `activate` may be a function, read at each poll, so ownership verified after the watch began counts. */
export function watchDaemonGeneration(version: string, changed: (version: string) => Promise<void>, report: (line: string) => void, pending: (version: string | undefined, reason?: string, meta?: DaemonGenerationMeta) => void = () => {}, activate: boolean | (() => boolean) = true, workflowWait?: () => Promise<string | undefined>, paused = () => false): () => void {
  const mayActivate = typeof activate === "function" ? activate : () => activate;
  const file = packageFile();
  const entry = join(dirname(file), "dist", "cotal.js");
  const initialProbeMs = 5000, maxProbeMs = 60_000;
  let busy = false, closed = false, candidate: string | undefined, candidateActivates = false;
  let retryAt = 0, delay = 5000, lastReport = "";
  let probeMs = initialProbeMs;
  let nextWorkflowRead = 0;
  const announce = (line: string) => { if (line !== lastReport) { lastReport = line; report(line); } };
  const failed = (next: string, reason: string) => {
    const workflow = isWorkflowUpdateWait(reason);
    const agentsWaiting = AGENTS_WAIT_PREFIX.test(reason);
    if (!closed && mayActivate()) {
      retryAt = Date.now() + (workflow ? 5_000 : delay);
      if (!workflow) delay = Math.min(300_000, delay * 2);
    }
    const armed = !closed && mayActivate() && candidate === next && retryAt > Date.now();
    const meta: DaemonGenerationMeta = {
      ...(agentsWaiting ? { agentsWaiting: true as const } : {}),
      ...(workflow || agentsWaiting ? {} : { state: armed ? "retry-pending" : "attempt-failed" }),
    };
    pending(next, reason, meta);
    announce(workflow ? reason : `daemon: installed CLI ${next} activation pending: ${reason}; current generation remains loaded and will retry automatically`);
    busy = false;
  };
  const deferral = (next: string) => (process.platform === "win32" ? windowsActivationDeferral(next) : undefined) ?? deferredUpdateActivation(entry, next);
  const timer = setInterval(() => {
    if (busy || closed || paused()) return;
    try { if (updateActivationBlocked()) return; } catch { return; }
    let next: string;
    try {
      next = observeExecutionVersion(dirname(file));
    } catch { return; }
    if (next === version) {
      candidate = undefined; retryAt = 0; delay = 5000; probeMs = initialProbeMs; pending(undefined);
      try {
        if (!installationWriter() && isWorkflowUpdateWait(deferredUpdateActivation(entry, next))) {
          const release = claimUpdateClosureAccess();
          try { if (isWorkflowUpdateWait(deferredUpdateActivation(entry, next))) recordUpdateActivation(entry, next); }
          finally { release(); }
        }
      }
      catch { /* Leave unreadable or inaccessible activation authority untouched. */ }
      return;
    }
    try {
      const deferred = deferral(next);
      if (deferred && (!isWorkflowUpdateWait(deferred) || installationWriter())) {
        announce(`daemon: installed CLI ${next} activation deferred: ${deferred}; current generation remains loaded`);
        if (!workflowWait) { pending(next, deferred); return; }
        if (Date.now() < nextWorkflowRead) return;
        nextWorkflowRead = Date.now() + 5000;
        busy = true;
        void workflowWait().then(reason => { if (!closed) pending(next, reason ?? deferred); }).catch(() => {
          if (!closed) pending(next, deferred);
        }).finally(() => { busy = false; });
        return;
      }
    } catch { pending(next, "activation authority is unreadable; current generation remains loaded"); return; }
    const activates = mayActivate();
    if (candidate !== next || candidateActivates !== activates) {
      candidate = next; candidateActivates = activates; retryAt = 0; delay = 5000; probeMs = initialProbeMs;
      const reason = activates ? "verifying the installed entry" : "no verified native launch marker; automatic activation is unavailable; use the installed CLI to restart this daemon";
      pending(next, reason, activates ? { state: "preparing" } : undefined);
      announce(`daemon: installed CLI generation changed to ${next}; ${reason}`);
      return;
    }
    if (!activates || Date.now() < retryAt) return;
    busy = true;
    // With the Node that its worker will run on.
    const child = spawn(appNode(dirname(file), next)?.path ?? process.execPath, [entry, "--version"], { env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "", settled = false, timedOut = false;
    child.stdout.on("data", (chunk) => { if (output.length < 1024) output += String(chunk); });
    child.stderr.resume();
    const budget = probeMs;
    const timeout = setTimeout(() => { timedOut = child.kill("SIGKILL"); }, budget);
    child.once("error", () => { clearTimeout(timeout); settled = true; if (!closed) failed(next, "the installed entry could not start"); });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (settled || closed) return;
      if (paused()) { busy = false; return; }
      if (timedOut) {
        // A healthy cold launch can outlive the initial probe. Only a measured
        // timeout earns this generation more time, not an invalid version or exit.
        probeMs = Math.min(maxProbeMs, budget * 4);
        failed(next, `entry verification timed out after ${budget / 1000}s`);
        return;
      }
      if (code !== 0 || output.split(/\r?\n/, 1)[0] !== `cotal-ai ${next}`) { failed(next, `entry verification did not confirm its version (exit ${code})`); return; }
      try {
        const deferred = deferral(next);
        if (updateActivationBlocked() || deferred && (!isWorkflowUpdateWait(deferred) || installationWriter())) { busy = false; return; }
      } catch { busy = false; return; }
      retryAt = 0;
      pending(next, "preparing activation", { state: "preparing" });
      void changed(next).catch((error: unknown) => { if (!closed) failed(next, error instanceof Error ? error.message : "the replacement could not be activated"); });
    });
  }, 1000);
  timer.unref();
  return () => { closed = true; retryAt = 0; clearInterval(timer); };
}
