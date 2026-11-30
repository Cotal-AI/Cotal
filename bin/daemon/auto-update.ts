import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, existsSync, closeSync, ftruncateSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { openPrivateAppend, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir, isDiskFull, isWaitingRestore, isWorkflowUpdateWait, loadExtensionsManifest, logicalExecutionEntry, newerUpdate, readUpdateCheck, readUpdateRecovery, readUpdateSettings, recoveryDisposition, UPDATE_DAY_MS, UPDATE_HOUR_MS } from "@cotal-ai/workspace";
import type { DaemonUpdateStatus } from "./protocol.js";
import { checkInstalledRegistry } from "../update-registry.js";
import { cleanWindowsUpdate, startWindowsUpdate } from "./update-windows.js";
import { WINDOWS_INTERRUPTED_UPDATE, readWindowsUpdatePause } from "@cotal-ai/workspace";
import { cleanLaunchUpdate, startLaunchUpdate } from "./update-launchd.js";
import { observeAsyncWrite, observeWrite, type ObserveWrite } from "./write-observation.js";

function reconciliationPending(version: string): boolean {
  try {
    return loadExtensionsManifest().extensions.some((entry) => entry.pkg.startsWith("@cotal-ai/") && entry.version !== version);
  } catch {
    return false;
  }
}

interface Attempt { version?: string; failures: number; result: string; next: number; }
function idleAttempt(state: Attempt, error: unknown): Attempt {
  const reason = error instanceof Error ? error.message : String(error);
  return { ...state, result: isWorkflowUpdateWait(reason) ? reason : `waiting for idle Managers: ${reason}`, next: Date.now() + 60_000 };
}
async function refreshWorkflowAttempt(state: Attempt, file: string, read?: () => Promise<string | undefined>): Promise<Attempt> {
  if (!read || !isWorkflowUpdateWait(state.result)) return state;
  const reason = await read();
  if (reason === state.result) return state;
  try {
    const recorded = JSON.parse(readFileSync(file, "utf8"));
    if (recorded.version === state.version && recorded.result === state.result && recorded.next === state.next) return { ...state, result: reason ?? "Hosted workflow finished. Waiting for the next update attempt." };
  } catch { /* Leave an unreadable or removed attempt untouched. */ }
  return state;
}
interface UpdateHost {
  version: string;
  eligible(): boolean | "pending";
  prepare(): Promise<void>;
  workflowWait?(): Promise<string | undefined>;
  abort(): Promise<void>;
  report(line: string): void;
}

/** An automatic update runs without a person to act on a native filesystem error. */
export function updateHandoffRefusal(platform: "Windows" | "launchd", error: unknown): string {
  if (isDiskFull(error)) return "The automatic update could not start because the disk is full. Free up space on this computer.";
  const message = `${platform} automatic update handoff refused: ${error instanceof Error ? error.message : String(error)}`;
  return platform === "launchd" ? `${message}. Run \`cotal update --self\`` : message;
}

/** Schedule only the existing updater. Manager preparation holds its native empty-seat admission fence. */
export function automaticUpdates(host: UpdateHost, observe?: ObserveWrite): { status(): DaemonUpdateStatus; check(): Promise<DaemonUpdateStatus>; updating(): boolean; close(): Promise<void> } {
  const desktop = existsSync(fileURLToPath(new URL("../../desktop-runtime.json", import.meta.url)));
  const home = homeCotalDir();
  const file = join(home, "update-attempt.json");
  const check = () => observeAsyncWrite(observe, home, () => checkInstalledRegistry(error => observe?.(error, home)));
  let state: Attempt = { failures: 0, result: "not checked", next: Date.now() + Math.random() * UPDATE_HOUR_MS };
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (!value || !Number.isInteger(value.failures) || value.failures < 0 || typeof value.result !== "string" || !Number.isFinite(value.next)) throw new Error("invalid automatic update attempt record");
    state = value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") state = { ...state, result: "automatic updates paused: unreadable attempt record", next: Number.MAX_SAFE_INTEGER };
  }
  let windowsPending = process.platform === "win32" && existsSync(join(homeCotalDir(), "update-windows.json"));
  let child: ChildProcess | undefined, busy: Promise<void> | undefined, closed = false, launchdPending = process.platform === "darwin" && (existsSync(join(homeCotalDir(), "update-launchd.json")) || existsSync(join(homeCotalDir(), "update-launchd-result.json")));
  const persist = () => observeWrite(observe, home, () => writeSecretFileAtomic(file, `${JSON.stringify(state)}\n`));
  try { persist(); } catch (error) { host.report(`automatic updates paused: ${String(error)}`); state.next = Number.MAX_SAFE_INTEGER; }
  const status = (): DaemonUpdateStatus => {
    if (!busy) {
      try {
        const recorded = JSON.parse(readFileSync(file, "utf8"));
        if (recorded && Number.isInteger(recorded.failures) && typeof recorded.result === "string" && Number.isFinite(recorded.next)) state = recorded;
      } catch { /* The last validated state remains visible if a read fails. */ }
    }
    const cached = readUpdateCheck();
    let automatic = false, notify = false, reason = state.result;
    try {
      const settings = readUpdateSettings();
      notify = settings.notify;
      const eligibility = host.eligible();
      automatic = ["linux", "darwin", "win32"].includes(process.platform) && !desktop && settings.auto && process.env.COTAL_NO_UPDATE_CHECK !== "1" && eligibility !== false;
      if (automatic && eligibility === "pending") reason = "verifying native service ownership";
      const recovery = readUpdateRecovery();
      if (recovery) {
        const decision = recoveryDisposition(recovery);
        const waiting = decision.action === "restore" && isWaitingRestore(recovery);
        if (decision.action !== "retire" && !waiting) automatic = false;
        reason = waiting ? decision.instruction : `automatic updates ${decision.action === "retire" ? "can resume" : "paused"}: installed ${recovery.installed}; ${recovery.reason}; ${decision.instruction}`;
      }
      if (process.platform === "win32" && readWindowsUpdatePause()) { automatic = false; reason = WINDOWS_INTERRUPTED_UPDATE; }
    } catch (error) { automatic = false; reason = `automatic updates paused: ${String(error)}`; }
    if (process.platform === "win32") {
      try {
        const activation = JSON.parse(readFileSync(join(homeCotalDir(), "update-windows-activation.json"), "utf8"));
        if (activation?.v !== 1 || !["pending", "ready", "failed", "not-needed"].includes(activation.activation) || typeof activation.target !== "string" || !Number.isFinite(activation.deadline)) throw new Error("invalid Windows activation result");
        if (activation.target === state.version && activation.activation === "failed" && !readWindowsUpdatePause()) reason = `release ${activation.target} installed; automatic activation failed; use Start service`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") { automatic = false; reason = `automatic activation status unreadable: ${String(error)}`; }
      }
    }
    if (!["linux", "darwin", "win32"].includes(process.platform)) reason = `${reason}. Automatic installation is unavailable on ${process.platform === "win32" ? "Windows" : process.platform} in this release. Run \`cotal update --self\` here`;
    if (desktop) reason = "update the desktop app with its signed platform installer";
    return { channel: desktop ? "desktop" : "npm", current: host.version, latest: cached?.latest, lastCheck: cached?.checkedAt ? new Date(cached.checkedAt).toISOString() : undefined, automatic, notify, failures: state.failures, lastResult: reason, ...(state.next < Number.MAX_SAFE_INTEGER ? { nextAttempt: new Date(state.next).toISOString() } : {}) };
  };
  const tick = async (): Promise<void> => {
    if (closed) return;
    if (process.platform === "darwin") {
      try {
        launchdPending = true;
        if (observeWrite(observe, home, cleanLaunchUpdate) === "pending") return;
        launchdPending = false;
        state = JSON.parse(readFileSync(file, "utf8")) as Attempt;
      } catch (error) {
        launchdPending = true;
        state = { ...state, result: `launchd automatic update custody unresolved: ${error instanceof Error ? error.message : String(error)}; retrying observation automatically`, next: Date.now() + UPDATE_HOUR_MS };
        persist(); host.report(state.result);
        return;
      }
    }
    if (process.platform === "win32") {
      try {
        windowsPending = true;
        const custody = observeWrite(observe, home, cleanWindowsUpdate);
        if (custody === "pending") return;
        windowsPending = false;
        if (custody === "paused") { state = { ...state, result: WINDOWS_INTERRUPTED_UPDATE, next: Number.MAX_SAFE_INTEGER }; persist(); return; }
        const recorded = JSON.parse(readFileSync(file, "utf8")) as Attempt;
        const cleared = recorded.next === Number.MAX_SAFE_INTEGER && recorded.result === WINDOWS_INTERRUPTED_UPDATE;
        state = cleared ? { ...recorded, next: 0, result: "Windows automatic update interruption cleared" } : recorded;
        if (cleared || custody !== "absent") persist();
      } catch (error) {
        state = { ...state, result: `Windows automatic update custody unresolved: ${error instanceof Error ? error.message : String(error)}`, next: Date.now() + UPDATE_HOUR_MS };
        persist(); host.report(state.result); return;
      }
    }
    const settings = readUpdateSettings();
    try {
      const recorded = JSON.parse(readFileSync(file, "utf8"));
      if (recorded && Number.isInteger(recorded.failures) && recorded.failures >= 0 && typeof recorded.result === "string" && Number.isFinite(recorded.next)) state = recorded;
    } catch { /* Keep the last validated attempt state when unreadable. */ }
    const refreshed = await refreshWorkflowAttempt(state, file, host.workflowWait);
    if (refreshed !== state) { state = refreshed; persist(); }
    const recovery = readUpdateRecovery();
    const decision = recovery && recoveryDisposition(recovery);
    const restoring = decision?.action === "restore" && isWaitingRestore(recovery);
    const cached = !restoring && process.env.COTAL_NO_UPDATE_CHECK !== "1" && (settings.auto || settings.notify) ? await check() : readUpdateCheck();
    const retiring = decision?.action === "retire";
    if (closed || !retiring && Date.now() < state.next) return;
    if (desktop) {
      state = { ...state, next: Date.now() + UPDATE_DAY_MS + Math.random() * UPDATE_HOUR_MS };
      persist();
      return;
    }
    if (host.eligible() !== true || !status().automatic) return;
    if (closed) return;
    const latest = restoring ? recovery!.target : cached?.latest;
    if (!latest || !restoring && cached?.error) { state = { ...state, result: cached?.error ?? "registry check unavailable", next: Date.now() + UPDATE_HOUR_MS }; persist(); return; }
    if (!restoring) {
      const reconciling = !retiring && !newerUpdate(latest, host.version) && reconciliationPending(host.version);
      if (state.version !== latest) state = { version: latest, failures: 0, result: "new release observed", next: 0 };
      if (!retiring && state.failures >= 2) { state = { ...state, result: `version ${latest} failed twice; waiting for a newer version or manual update`, next: Date.now() + UPDATE_DAY_MS }; persist(); return; }
      if (!retiring && !reconciling && !newerUpdate(latest, host.version)) { state = { ...state, result: "up to date", next: Date.now() + UPDATE_DAY_MS + Math.random() * UPDATE_HOUR_MS }; persist(); return; }
      if (!retiring && !reconciling && Date.now() - (cached?.firstSeenAt ?? Date.now()) < UPDATE_HOUR_MS) { state = { ...state, result: "waiting for release hold", next: (cached?.firstSeenAt ?? Date.now()) + UPDATE_HOUR_MS }; persist(); return; }
    }
    try { await host.prepare(); }
    catch (error) { state = idleAttempt(state, error); persist(); return; }
    try {
      if (closed || host.eligible() !== true || !status().automatic) return;
      state = { ...state, failures: state.failures, result: restoring ? "finishing pending update restore" : `updating to ${latest}`, next: Date.now() + UPDATE_HOUR_MS };
      persist();
      if (process.platform === "win32") {
        try { windowsPending = true; observeWrite(observe, home, () => startWindowsUpdate(state.failures)); }
        catch (error) { state = { ...state, result: updateHandoffRefusal("Windows", error), next: Date.now() + UPDATE_HOUR_MS }; persist(); host.report(state.result); }
        return;
      }
      if (process.platform === "darwin") {
        try { launchdPending = true; observeWrite(observe, home, () => startLaunchUpdate(state.failures)); }
        catch (error) {
          state = { ...state, result: updateHandoffRefusal("launchd", error), next: Date.now() + UPDATE_HOUR_MS };
          persist(); host.report(state.result);
        }
        return;
      }
      const updating = state.result;
      const ended = await new Promise<{ code: number | null; output: string }>(resolve => {
        const logPath = join(homeCotalDir(), "update-attempt.log");
        const outputFd = observeWrite(observe, home, () => openPrivateAppend(logPath));
        observeWrite(observe, home, () => ftruncateSync(outputFd, 0));
        // A daemon loaded from a retained generation starts the updater at the installed entry: the
        // generation's own bootstrap is not an installation, and its updater refuses to stage from it.
        child = spawn(process.execPath, [logicalExecutionEntry() ?? fileURLToPath(new URL("../cotal.js", import.meta.url)), "update", "--self"], { env: { ...process.env, COTAL_NO_UPDATE_CHECK: "1", COTAL_AUTO_UPDATE: "1" }, stdio: ["ignore", outputFd, outputFd], detached: true, windowsHide: true });
        closeSync(outputFd);
        const readOutput = () => { try { return readFileSync(logPath, "utf8").slice(-4000); } catch { return "update log unavailable"; } };
        child.once("error", error => resolve({ code: null, output: error.message }));
        child.once("close", code => resolve({ code, output: readOutput() }));
      });
      child = undefined;
      const recorded = JSON.parse(readFileSync(join(homeCotalDir(), "update-attempt.json"), "utf8")) as Attempt;
      // An updater that ended without recording an outcome did not update: say so and count it.
      state = ended.code !== 0 && recorded.result === updating
        ? { ...recorded, failures: recorded.failures + 1, result: `updater ended with ${ended.code ?? "a signal"}: ${ended.output.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 400)}`, next: Date.now() + UPDATE_HOUR_MS }
        : recorded;
      persist(); host.report(state.result);
    } finally { if (!closed) await host.abort(); }
  };
  const timer = setInterval(() => {
    if (busy || closed) return;
    busy = tick().catch(error => { host.report(`automatic update: ${String(error)}`); }).finally(() => { busy = undefined; });
  }, 30_000);
  timer.unref();
  return { status, async check() { await check(); return status(); }, updating: () => child !== undefined || launchdPending || windowsPending, async close() {
    closed = true; clearInterval(timer);
    if (child) {
      child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
    } else await busy;
  } };
}
