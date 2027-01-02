import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, existsSync, closeSync, ftruncateSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openPrivateAppend, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { homeCotalDir, isDiskFull, readUpdateFallback, type UpdateFallback, type UpdateRecovery, isWaitingRestore, isWorkflowUpdateWait, loadExtensionsManifest, logicalExecutionEntry, newerUpdate, readUpdateCheck, readUpdateRecoveryState, isDamagedUpdateRecord, unverifiedUpdateRecord, readUpdateSettings, recoveryDisposition, UPDATE_DAY_MS, UPDATE_HOUR_MS, waitingRestore } from "@cotal-ai/workspace";
import type { DaemonUpdateStatus } from "./protocol.js";
import { checkInstalledRegistry } from "../update-registry.js";
import { cleanWindowsUpdate, startWindowsUpdate } from "./update-windows.js";
import { readWindowsActivation, windowsActivationDeferred } from "./update-windows-result.js";
import { CorruptExtensionsManifestError, UPDATE_HANDOFF_INTERRUPTED, WINDOWS_INTERRUPTED_UPDATE, readWindowsUpdatePause } from "@cotal-ai/workspace";
import { cleanLaunchUpdate, startLaunchUpdate } from "./update-launchd.js";
import { observeAsyncWrite, observeWrite, type ObserveWrite } from "./write-observation.js";
import { cleanLinuxUpdate, linuxUpdateReceipt, linuxUpdateTimeout, linuxUpdateUnresolved, startLinuxUpdate } from "./update-linux.js";
import { UPDATE_RETRY_SUFFIX } from "./update-handoff-limit.js";
import { daemonServiceRequirement } from "./guidance.js";
import { automaticUpdateRetainHold } from "./retain-admission.js";
import { owedRefresh } from "./owed-refresh.js";

const unreadableInventory = "Cotal couldn't read its extensions list, so it can't tell whether its connectors are up to date. Run `cotal ext list` to see why.";
const windowsInterruptionCleared = "Windows automatic update interruption cleared";

/** Whether a built-in connector still needs this version, or the list that says so cannot be read. A damaged list is pending: the update repairs it. */
function reconciliationPending(version: string): boolean | "unreadable" {
  try {
    return loadExtensionsManifest().extensions.some((entry) => entry.pkg.startsWith("@cotal-ai/") && entry.version !== version);
  } catch (error) {
    return error instanceof CorruptExtensionsManifestError || "unreadable";
  }
}

interface Attempt { version?: string; failures: number; result: string; next: number; deferred?: string; checkRefusal?: string; linuxInterrupted?: boolean; fallback?: UpdateFallback; lastAttemptTiming?: unknown; }
function idleAttempt(state: Attempt, error: unknown): Attempt {
  const reason = error instanceof Error ? error.message : String(error);
  return { ...state, checkRefusal: undefined, result: isWorkflowUpdateWait(reason) ? reason : `waiting for idle Managers: ${reason}`, next: Date.now() + 60_000 };
}
async function refreshWorkflowAttempt(state: Attempt, file: string, read?: () => Promise<string | undefined>): Promise<Attempt> {
  if (!read || !isWorkflowUpdateWait(state.result)) return state;
  const reason = await read();
  if (reason === state.result) return state;
  try {
    const recorded = JSON.parse(readFileSync(file, "utf8"));
    if (recorded.version === state.version && recorded.result === state.result && recorded.next === state.next) return { ...state, checkRefusal: undefined, result: reason ?? "Hosted workflow finished. Waiting for the next update attempt." };
  } catch { /* Leave an unreadable or removed attempt untouched. */ }
  return state;
}
/** The fallback fact applies while the release that did not start is still the newest one seen. */
function fallbackFor(state: Attempt, latest: string | undefined): UpdateFallback | undefined {
  const fallback = readUpdateFallback(state.fallback);
  return fallback && latest !== undefined && fallback.version === latest ? fallback : undefined;
}
/** The attempt for the newest release. An update that a person ran sets the failure count back. A release that did not start here stays
 *  at the limit all the same, until a newer one comes. */
function attemptFor(state: Attempt, latest: string, current: string): Attempt {
  const attempt = state.version === latest ? state : { version: latest, failures: 0, result: "new release observed", next: 0, ...(state.fallback ? { fallback: state.fallback } : {}), lastAttemptTiming: state.lastAttemptTiming };
  const failed = newerUpdate(latest, current) ? fallbackFor(attempt, latest) : undefined;
  if (!failed || attempt.failures >= 2) return attempt;
  const back = failed.to === undefined ? "" : `, so Cotal went back to ${failed.to}`;
  return { ...attempt, failures: 2, deferred: undefined, checkRefusal: undefined, result: `Cotal ${latest} did not start${back}. It will not install ${latest} again by itself; a newer version will be taken when there is one.` };
}
const failureLimit = (version: string) => `version ${version} failed twice; waiting for a newer version or manual update`;
/** A timeout result kept once the attempts are capped: one that promises a retry is not, since none follows. */
const keptWhenCapped = (result: string) => result.startsWith(linuxUpdateTimeout) && !result.endsWith(UPDATE_RETRY_SUFFIX);

/** An updater ended by a signal that wrote nothing: the record is still the one the scheduler persisted. */
const endedBySignalUntouched = (before: Attempt, recorded: Attempt, signal: NodeJS.Signals | null): boolean =>
  signal !== null && recorded.version === before.version && recorded.failures === before.failures && recorded.result === before.result && recorded.next === before.next;

function settledAttempt(before: Attempt, recorded: Attempt, ended: { code: number | null; signal: NodeJS.Signals | null; output: string }, target: string): Attempt {
  if (ended.code === 0 || recorded.deferred || recorded.result === waitingRestore || endedBySignalUntouched(before, recorded, ended.signal)) return recorded;
  const failures = Math.max(recorded.failures, (before.version === recorded.version ? before.failures : 0) + 1);
  const result = failures >= 2 ? failureLimit(recorded.version ?? target) : recorded.result === before.result
    ? `updater ended with ${ended.code ?? "a signal"}: ${ended.output.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 400)}`
    : recorded.result;
  return { ...recorded, failures, result, next: Math.max(recorded.next, Date.now() + (failures >= 2 ? UPDATE_DAY_MS : UPDATE_HOUR_MS)) };
}
interface UpdateHost {
  version: string;
  /** Keeps the child-process fixtures independent of the host's user manager. */
  testDetachedUpdater?: boolean;
  rollingWorker?: boolean;
  eligible(): boolean | "pending";
  prepare(): Promise<void>;
  workflowWait?(): Promise<string | undefined>;
  abort(): Promise<void>;
  report(line: string): void;
}

/** An automatic update runs without a person to act on a native filesystem error. */
export function updateHandoffRefusal(platform: "Windows" | "launchd", error: unknown): string {
  if (isDiskFull(error)) return "The automatic update could not start because the disk is full. Free up space on this computer.";
  return `${platform} automatic update handoff refused: ${error instanceof Error ? error.message : String(error)}`;
}

function automaticUpdateStatus(host: UpdateHost, state: Attempt, desktop: boolean, linuxUnresolved: string | undefined): DaemonUpdateStatus {
  const cached = readUpdateCheck();
  let automatic = false, notify = false, capped = false, paused = false, reason = state.result;
  let installResult: DaemonUpdateStatus["installResult"];
  try {
    const settings = readUpdateSettings();
    notify = settings.notify;
    const eligibility = host.eligible();
    automatic = ["linux", "darwin", "win32"].includes(process.platform) && !desktop && settings.auto && process.env.COTAL_NO_UPDATE_CHECK !== "1" && eligibility !== false;
    if (process.platform === "linux" && eligibility === false && !desktop && settings.auto && process.env.COTAL_NO_UPDATE_CHECK !== "1") {
      reason = daemonServiceRequirement()
        ? "Automatic updates require a running systemd user manager. Run `cotal update --self` manually."
        : "Automatic updates require the installed background service. Run `cotal daemon install`, or run `cotal update --self` manually.";
    }
    if (automatic && eligibility === "pending") reason = "verifying native service ownership";
    const recoveryState = readUpdateRecoveryState();
    const recovery = recoveryState.kind === "valid" ? recoveryState.record : undefined;
    if (isDamagedUpdateRecord(recoveryState)) { automatic = false; reason = unverifiedUpdateRecord; }
    const decision = recovery && recoveryDisposition(recovery);
    if (recovery && decision && !state.linuxInterrupted) {
      const waiting = decision.action === "restore" && isWaitingRestore(recovery);
      const retiring = decision.action === "retire";
      if (!retiring && !waiting) automatic = false;
      if (!retiring || state.failures === 0) reason = waiting ? decision.instruction : `automatic updates ${retiring ? "can resume" : "paused"}: installed ${recovery.installed}; ${recovery.reason}; ${decision.instruction}`;
    }
    capped = automatic && state.version !== undefined && state.failures >= 2 && (!cached?.latest || cached.latest === state.version) && (!decision || decision.action === "retire");
    if (capped && state.version && !keptWhenCapped(state.result) && fallbackFor(state, state.version) === undefined) reason = failureLimit(state.version);
    if (!desktop && recovery?.phase === "paused" && recovery.target === recovery.installed && recovery.installed === host.version && decision?.action !== "active" && !state.linuxInterrupted) {
      installResult = { kind: "setup-incomplete", version: recovery.installed };
    } else if (!desktop && state.version && newerUpdate(state.version, host.version) && !state.deferred && (!cached?.latest || cached.latest === state.version) && !fallbackFor(state, state.version)) {
      // Older attempts carry the updater's own fixed refusal prefixes and count, not a result category.
      if (capped || state.result === failureLimit(state.version)) installResult = { kind: "stopped", version: state.version };
      else if (/^(?:Windows automatic update refused:|(?:Windows|launchd|systemd) automatic update handoff refused:|updater ended with |global install failed:|update failed; restored and reconciled )/.test(state.result)) {
        installResult = { kind: automatic && state.failures < 2 ? "retry" : "stopped", version: state.version };
      }
    }
    if (linuxUnresolved) { automatic = false; reason = state.result.startsWith(linuxUpdateTimeout) ? `${state.result}. ${linuxUnresolved}` : linuxUnresolved; }
  } catch (error) { automatic = false; reason = `automatic updates paused: ${String(error)}`; }
  if (process.platform === "win32") {
    try {
      paused = readWindowsUpdatePause() !== undefined;
      if (paused) { automatic = false; reason = WINDOWS_INTERRUPTED_UPDATE; }
      else if (reason === WINDOWS_INTERRUPTED_UPDATE || reason === UPDATE_HANDOFF_INTERRUPTED) reason = windowsInterruptionCleared;
      const activation = paused ? undefined : readWindowsActivation();
      if (activation && activation.target === state.version && activation.target !== host.version && !fallbackFor(state, activation.target)) {
        if (activation.activation === "deferred") reason = windowsActivationDeferred;
        if (activation.activation === "failed" || activation.activation === "interrupted") reason = `The automatic update did not finish activating the background service. ${windowsActivationDeferred}`;
      }
    } catch (error) {
      automatic = false; reason = `automatic activation status unreadable: ${String(error)}`;
    }
  }
  if (!["linux", "darwin", "win32"].includes(process.platform)) reason = `${reason}. Automatic installation is unavailable on ${process.platform === "win32" ? "Windows" : process.platform} in this release. Run \`cotal update --self\` here`;
  if (desktop) reason = "Cotal Desktop updates this service";
  return { channel: desktop ? "desktop" : "npm", current: host.version, latest: cached?.latest, lastCheck: cached?.checkedAt ? new Date(cached.checkedAt).toISOString() : undefined, automatic, notify, failures: state.failures, lastResult: reason, ...(!desktop && paused ? { windowsPause: { version: state.version } } : {}), ...(cached?.error ? { checkFailed: true } : {}), ...(installResult ? { installResult } : {}), ...(fallbackFor(state, cached?.latest ?? state.version) ? { fallback: fallbackFor(state, cached?.latest ?? state.version) } : {}), ...(automatic && !capped && state.next < Number.MAX_SAFE_INTEGER ? { nextAttempt: new Date(state.next).toISOString() } : {}) };
}

function linuxHandoff(host: UpdateHost, state: Attempt, latest: string, restore: boolean, observe?: ObserveWrite) {
  const entry = logicalExecutionEntry() ?? fileURLToPath(new URL("../cotal.js", import.meta.url));
  try {
    observeWrite(observe, homeCotalDir(), () => startLinuxUpdate(process.execPath, entry, latest, state.failures, restore));
    return { pending: true };
  } catch (error) {
    const pending = existsSync(linuxUpdateReceipt());
    const detail = (error as { stderr?: string }).stderr?.trim().split("\n").at(-1) ?? (error instanceof Error ? error.message : "unknown native error");
    const result = `systemd automatic update handoff refused: ${detail}`;
    host.report(result);
    return { pending, unresolved: pending ? linuxUpdateUnresolved : undefined, state: pending ? undefined : { ...state, checkRefusal: undefined, result, next: Date.now() + UPDATE_HOUR_MS } };
  }
}

function spawnDetachedFixtureUpdater(observe: ObserveWrite | undefined, home: string, onSpawn: (child: ChildProcess) => void) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>(resolve => {
    const logPath = join(home, "update-attempt.log");
    const outputFd = observeWrite(observe, home, () => openPrivateAppend(logPath));
    let child: ChildProcess;
    try {
      observeWrite(observe, home, () => ftruncateSync(outputFd, 0));
      const entry = logicalExecutionEntry() ?? fileURLToPath(new URL("../cotal.js", import.meta.url));
      child = spawn(process.execPath, [entry, "update", "--self"], { env: { ...process.env, COTAL_NO_UPDATE_CHECK: "1", COTAL_AUTO_UPDATE: "1" }, stdio: ["ignore", outputFd, outputFd], detached: true, windowsHide: true });
    } finally { closeSync(outputFd); }
    onSpawn(child);
    const readOutput = () => { try { return readFileSync(logPath, "utf8").slice(-4000); } catch { return "update log unavailable"; } };
    child.once("error", error => resolve({ code: null, signal: null, output: error.message }));
    child.once("close", (code, signal) => resolve({ code, signal, output: readOutput() }));
  });
}

function readAttempt(file: string): Attempt {
  const value = JSON.parse(readFileSync(file, "utf8"));
  if (!value || !Number.isInteger(value.failures) || value.failures < 0 || typeof value.result !== "string" || !Number.isFinite(value.next)) throw new Error("invalid automatic update attempt record");
  return value;
}

function recoverAttempt(file: string, state: Attempt, report: (line: string) => void): Attempt {
  let recorded: Attempt | undefined;
  try { recorded = readAttempt(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return state; }
  if (recorded) {
    if (recorded.next !== Number.MAX_SAFE_INTEGER) return recorded;
    if (recorded.result !== "automatic updates paused: unreadable attempt record") {
      // An earlier release recorded this refusal as never to be tried again. It is due now, once, in the shape a refusal is recorded in today.
      const due = { ...recorded, deferred: recorded.deferred ?? recorded.result, next: Date.now() };
      writeSecretFileAtomic(file, `${JSON.stringify(due)}\n`);
      return due;
    }
  }
  const backup = `${file}.corrupt.${randomBytes(8).toString("hex")}`;
  writeSecretFileCreateOnly(backup, readFileSync(file));
  const recovered = { failures: 0, result: `Damaged update attempt saved to ${backup}; automatic updates will retry.`, next: Date.now() + UPDATE_HOUR_MS };
  writeSecretFileAtomic(file, `${JSON.stringify(recovered)}\n`);
  report(recovered.result);
  return recovered;
}

/** The attempt to keep when a macOS or Windows hand-off's cleanup fails: the record on disk, which may
 *  hold a count cleanup, the runner or the helper wrote, with the result, refusal and next check updated. The
 *  in-memory attempt may be a restarted daemon's initial one, so it is never what is written.
 *  Undefined when the record cannot be read: it is then left as it is, never overwritten. */
function unresolvedAttempt(file: string, result: string): Attempt | undefined {
  let recorded: Attempt;
  try { recorded = readAttempt(file); } catch { return undefined; }
  return { ...recorded, checkRefusal: undefined, result, next: Date.now() + UPDATE_HOUR_MS };
}

/** Whether the update recovery record cannot be verified. The automatic updater waits while it cannot: it settles nothing, repairs no attempt record
 *  and starts nothing, because a record it cannot read may belong to an update that is still running. */
function recordDamaged(): boolean {
  return isDamagedUpdateRecord(readUpdateRecoveryState());
}

/** The record the updater decides from, read once: the valid record or none, and whether the record is damaged, which makes the updater wait. */
function updaterRecovery(): { readonly damaged: boolean; readonly record: UpdateRecovery | undefined } {
  const state = readUpdateRecoveryState();
  return { damaged: isDamagedUpdateRecord(state), record: state.kind === "valid" ? state.record : undefined };
}

function scheduleUpdateTick(tick: () => void): NodeJS.Timeout {
  const timer = setInterval(tick, 30_000);
  timer.unref();
  return timer;
}

/** Schedule only the existing updater. Manager preparation holds its native empty-seat admission fence. */
export function automaticUpdates(host: UpdateHost, observe?: ObserveWrite): { status(): DaemonUpdateStatus; check(): Promise<DaemonUpdateStatus>; updating(): boolean; holdRetainStop(): () => void; close(): Promise<void> } {
  const desktop = existsSync(fileURLToPath(new URL("../../desktop-runtime.json", import.meta.url)));
  const home = homeCotalDir(), asking = new AbortController();
  const file = join(home, "update-attempt.json");
  const check = () => observeAsyncWrite(observe, home, () => checkInstalledRegistry(error => observe?.(error, home), asking.signal));
  let state: Attempt = { failures: 0, result: "not checked", next: Date.now() + Math.random() * UPDATE_HOUR_MS };
  let windowsPending = process.platform === "win32" && existsSync(join(homeCotalDir(), "update-windows.json"));
  let linuxPending = process.platform === "linux" && existsSync(linuxUpdateReceipt());
  let linuxUnresolved: string | undefined;
  let child: ChildProcess | undefined, busy: Promise<void> | undefined, closed = false, launchdPending = process.platform === "darwin" && (existsSync(join(homeCotalDir(), "update-launchd.json")) || existsSync(join(homeCotalDir(), "update-launchd-result.json")));
  const updating = () => child !== undefined || linuxPending || launchdPending || windowsPending;
  const retainStop = automaticUpdateRetainHold(() => !!busy || updating() || closed || readUpdateRecoveryState().kind !== "none");
  const persist = () => observeWrite(observe, home, () => writeSecretFileAtomic(file, `${JSON.stringify(state)}\n`));
  try { if (!linuxPending && !windowsPending && !launchdPending && !recordDamaged()) { state = observeWrite(observe, home, () => recoverAttempt(file, state, host.report)); persist(); } } catch (error) { host.report(`automatic update record repair will retry: ${String(error)}`); }
  const unresolvedCustody = (result: string): void => { const recorded = unresolvedAttempt(file, result); if (recorded) { state = recorded; persist(); } host.report(result); };
  const status = (): DaemonUpdateStatus => {
    if (!busy || linuxUnresolved) try { state = readAttempt(file); } catch { /* Keep the last validated state. */ }
    return automaticUpdateStatus(host, state, desktop, linuxUnresolved);
  };
  const settleHandoffs = (): boolean => {
    if (process.platform === "linux") {
      try {
        const custody = observeWrite(observe, home, cleanLinuxUpdate);
        linuxPending = custody === "pending";
        linuxUnresolved = undefined;
        if (linuxPending) return false;
        if (custody === "settled") { state = readAttempt(file); host.report(state.result); }
      } catch (error) {
        const reason = error instanceof Error ? error.message : linuxUpdateUnresolved;
        if (linuxUnresolved !== reason) host.report(reason);
        linuxUnresolved = reason;
        linuxPending = true;
        return false;
      }
    }
    if (process.platform === "darwin") {
      try {
        launchdPending = true;
        const custody = observeWrite(observe, home, cleanLaunchUpdate);
        if (custody === "pending") return false;
        launchdPending = false;
        if (custody !== "absent") state = readAttempt(file);
      } catch (error) {
        launchdPending = true;
        unresolvedCustody(`launchd automatic update custody unresolved: ${error instanceof Error ? error.message : String(error)}; retrying observation automatically`);
        return false;
      }
    }
    if (process.platform === "win32") {
      try {
        windowsPending = true;
        const custody = observeWrite(observe, home, cleanWindowsUpdate);
        if (custody === "pending") return false;
        windowsPending = false;
        // A paused hand-off keeps the attempt cleanup wrote under its gate, read back rather than this
        // possibly older in-memory copy; the interruption replaces any prior refusal and preserves its count and next check.
        if (custody === "paused") {
          state = readAttempt(file);
          if (state.result !== UPDATE_HANDOFF_INTERRUPTED) { state = { ...state, checkRefusal: undefined, result: UPDATE_HANDOFF_INTERRUPTED }; persist(); }
          return false;
        }
        const recorded = custody === "absent" ? observeWrite(observe, home, () => recoverAttempt(file, state, host.report)) : readAttempt(file);
        // A pause written by an earlier release records the shared sentence; a counted interruption records its own.
        const cleared = recorded.result === UPDATE_HANDOFF_INTERRUPTED || recorded.result === WINDOWS_INTERRUPTED_UPDATE;
        state = cleared ? { ...recorded, checkRefusal: undefined, next: 0, result: windowsInterruptionCleared } : recorded;
        if (cleared || custody !== "absent") persist();
      } catch (error) {
        unresolvedCustody(`Windows automatic update custody unresolved: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }
    return true;
  };
  const tick = async (): Promise<void> => {
    if (closed || recordDamaged() || !settleHandoffs()) return;
    const settings = readUpdateSettings();
    state = observeWrite(observe, home, () => recoverAttempt(file, state, host.report));
    const refreshed = await refreshWorkflowAttempt(state, file, host.workflowWait);
    if (refreshed !== state) { state = refreshed; persist(); }
    const { damaged, record: recovery } = updaterRecovery();
    if (damaged) return;
    const decision = recovery && recoveryDisposition(recovery);
    const restoring = decision?.action === "restore" && (isWaitingRestore(recovery) || state.linuxInterrupted === true);
    const cached = !restoring && process.env.COTAL_NO_UPDATE_CHECK !== "1" && (settings.auto || settings.notify) ? await check() : readUpdateCheck();
    const retiring = decision?.action === "retire";
    const newTarget = state.failures >= 2 && cached?.latest && state.version !== cached.latest && !cached.error;
    if (closed || (!newTarget && Date.now() < state.next && !(retiring && state.failures === 0 && !state.deferred))) return;
    if (desktop) {
      state = { ...state, next: Date.now() + UPDATE_DAY_MS + Math.random() * UPDATE_HOUR_MS };
      persist();
      return;
    }
    if (host.eligible() !== true || !status().automatic) return;
    if (closed) return;
    const latest = restoring ? recovery!.target : cached?.latest;
    if (!latest || !restoring && cached?.error) { state = { ...state, checkRefusal: undefined, result: cached?.error ?? "registry check unavailable", next: Date.now() + UPDATE_HOUR_MS }; persist(); return; }
    if (!restoring) {
      const inventory = !retiring && !newerUpdate(latest, host.version) && reconciliationPending(host.version), reconciling = inventory === true;
      state = attemptFor(state, latest, host.version);
      if (state.failures >= 2) { state = { ...state, result: keptWhenCapped(state.result) || fallbackFor(state, latest) ? state.result : failureLimit(latest), next: Date.now() + UPDATE_DAY_MS }; persist(); return; }
      if (!retiring && !reconciling && !newerUpdate(latest, host.version)) { state = { ...state, checkRefusal: undefined, result: inventory === "unreadable" ? unreadableInventory : "up to date", next: Date.now() + (inventory === "unreadable" ? UPDATE_HOUR_MS : UPDATE_DAY_MS + Math.random() * UPDATE_HOUR_MS) }; persist(); return; }
      if (!retiring && !reconciling && Date.now() - (cached?.firstSeenAt ?? Date.now()) < UPDATE_HOUR_MS) { state = { ...state, checkRefusal: undefined, result: "waiting for release hold", next: (cached?.firstSeenAt ?? Date.now()) + UPDATE_HOUR_MS }; persist(); return; }
    }
    try { await host.prepare(); }
    catch (error) { state = idleAttempt(state, error); persist(); return; }
    try {
      if (closed || host.eligible() !== true || !status().automatic) return;
      const linuxRestore = process.platform === "linux" && restoring && state.linuxInterrupted === true;
      if (!linuxRestore) state = { ...state, deferred: undefined, checkRefusal: undefined, result: restoring ? "finishing pending update restore" : `updating to ${latest}`, next: Date.now() + UPDATE_HOUR_MS };
      persist();
      if (process.platform === "win32") {
        try { windowsPending = true; observeWrite(observe, home, () => startWindowsUpdate(state.failures)); }
        catch (error) { state = { ...state, checkRefusal: undefined, result: updateHandoffRefusal("Windows", error), next: Date.now() + UPDATE_HOUR_MS }; persist(); host.report(state.result); }
        return;
      }
      if (process.platform === "darwin") {
        try { launchdPending = true; observeWrite(observe, home, () => startLaunchUpdate(state.failures)); }
        catch (error) {
          state = { ...state, checkRefusal: undefined, result: updateHandoffRefusal("launchd", error), next: Date.now() + UPDATE_HOUR_MS };
          persist(); host.report(state.result);
        }
        return;
      }
      if (process.platform === "linux" && !host.testDetachedUpdater) {
        const handoff = linuxHandoff(host, state, latest, linuxRestore, observe);
        linuxPending = handoff.pending;
        linuxUnresolved = handoff.unresolved;
        if (handoff.state) { state = handoff.state; persist(); }
        return;
      }
      if (!host.testDetachedUpdater) return;
      const ended = await spawnDetachedFixtureUpdater(observe, home, started => { child = started; });
      child = undefined;
      if (closed && host.rollingWorker) return;
      const recorded = JSON.parse(readFileSync(join(homeCotalDir(), "update-attempt.json"), "utf8")) as Attempt;
      state = settledAttempt(state, recorded, ended, latest);
      persist(); host.report(state.result);
    } finally { if (!closed) await host.abort(); }
  };
  const owed = owedRefresh(host), timer = scheduleUpdateTick(() => {
    if (busy || closed || retainStop.held()) return;
    owed.look(); busy = tick().catch(error => { host.report(`automatic update: ${String(error)}`); }).finally(() => { busy = undefined; });
  });
  return { status, async check() { await check(); return status(); }, updating, holdRetainStop: retainStop.hold, async close() {
    closed = true; asking.abort(); clearInterval(timer); owed.close();
    if (child) {
      child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
    } else await busy;
  } };
}
