import { ensureHostedManager, hostingPrerequisite } from "./hosting.js";
/**
 * `cotal daemon setup`: connect a headless machine to a space with one command.
 *
 * It installs the daemon as a user service, discovers the space using the daemon-held sign-in,
 * signs in by device code when needed, and waits for the stock Manager to answer status. It asks for
 * no service registration of this computer. The service-only opt-out does, and waits for its approval.
 * Sign-in prints an approval link and code for the operator to open elsewhere.
 *
 * Every step is a no-op when it is already done, so running this again after an interruption
 * continues rather than starting over or refusing. That matters because the approval in the middle
 * belongs to a person who may take a while.
 *
 * It composes the existing commands and adds no new authority. Pausing, renaming and disconnecting
 * stay separate commands; this one does not absorb them.
 */
import { lstatSync } from "node:fs";
import { codeSpan, CommandFailure, findMesh, findPreparedSpace, FROM_CLOUD_NOTICE, hasUserAuthState, homeCotalDir, isWorkflowUpdateWait, keptCatalogCredentials, resolveOnPath } from "@cotal-ai/workspace";
import { listIdpAccounts, normalizeIdpUrl } from "@cotal-ai/auth";
import type { DaemonPaths } from "./endpoint.js";
import { EndpointRefusal } from "./endpoint.js";
import { CHOOSE_ACCOUNT, loginBeforeInstall, loginFailure, loginFromCli, refuseSignInWithoutInput } from "./cli-login.js";
import { connectCheckViaDaemon, hostingCheckViaDaemon, managerViaDaemon, queryDaemon, registerViaDaemon, serviceViaDaemon, type CheckReply, type SpaceQuery } from "./client.js";
import { exchangeDesktopRequest, requestId } from "./desktop.js";
import { askUntilAnswered, reportWhileWaiting } from "./setup-wait.js";
import { installableApplications, noAgentAppYet } from "./manager-status.js";
import { agentAppFailure } from "./account-state.js";
import type { PeerPid, PeerUid } from "./endpoint.js";
import type { ConnectCheckResult, HostedManager, HostingCheckResult, LoginPrompt, LoginResult, RegisterResult, ServiceConnectionState } from "./protocol.js";
import { applyInstall, installationOwner, installedDaemonIdentity, planInstall, planUninstall, planInstalledPathRefresh, resumeInterruptedServiceChange, startInstalled, restartInstalled, unitReceiptFile } from "./install.js";
import { answersAsLeftover } from "./install-leftover.js";
import { withServiceChange } from "./agent-app-admission.js";
import { cancelled, isCancelled, pause, stopIfCancelled, unlessStopped } from "./cancelled.js";
import { claimSuspendableDaemonClosure } from "./startup-recovery.js";
import { DAEMON_PROTOCOL_VERSION } from "./endpoint.js";
import { daemonCommandCopy, missingSpaceRemedy, NON_USER_AUTH_MESSAGE, NON_USER_AUTH_REMEDY } from "./guidance.js";

/** How each step ended, in the order they ran. A reader sees what this did and what it skipped. */
export interface SetupStep {
  readonly step: "install" | "discover" | "sign-in" | "manager" | "applications" | "register" | "connect";
  readonly outcome: string;
  readonly detail: string;
  readonly applications?: readonly string[];
}

/** What setup ended with, in a few words. A space can be connected before any agent app is here to start agents. */
export const setupTitle = ({ launchReady, manager }: Pick<SetupResult, "launchReady" | "manager">): string =>
  manager?.connection ? "Set up, not connected now" : launchReady ? "Ready to launch" : "Connected";

export interface SetupResult {
  readonly launchReady?: boolean;
  readonly space: string;
  /** How the agent host stands with the space, or with `noManager` this computer's own service. */
  readonly state: ServiceConnectionState;
  readonly steps: readonly SetupStep[];
  /** This computer's own service in the space. Only setup without an agent host makes one. */
  readonly instanceId?: string;
  readonly unit?: string;
  readonly manager?: HostedManager;
}

interface AccountSetupResult {
  account: string;
  label?: string;
  computer: string;
  machineId: string;
  spaces: string[];
  spacesPending: boolean;
  steps: SetupStep[];
  unit?: string;
}

export interface InstallOptions {
  readonly resumeAccountInstall?: boolean;
  readonly noManager?: boolean;
  readonly space?: string;
  readonly version?: string;
  readonly omittedRelativePathEntries?: readonly string[];
  readonly paths: DaemonPaths;
  readonly daemonHome: string | undefined;
  readonly peerUid?: PeerUid;
  readonly peerPid?: PeerPid;
  readonly report: (line: string, progress?: SetupStep) => void;
  /** Stops at the next step or wait. What is already done stays, and running this again continues from there. */
  readonly signal?: AbortSignal;
}

interface SetupOptions extends InstallOptions {
  readonly space: string;
  readonly idp?: string;
  readonly clientId?: string;
  readonly discoveryPins?: { url: string; issuer: string; audience: string };
  /** Seconds to wait for the space owner's approval. 0 reports what it reached and stops. */
  readonly waitSeconds: number;
  /** A person at a terminal waits: a space or sign-in provider that doesn't answer is asked again until it does or they stop it. */
  readonly keepAsking?: boolean;
  /** Progress for a terminal, one line per step. */
  readonly report: (line: string, progress?: SetupStep) => void;
  /** The device-code prompt, shown the way `cotal daemon login` shows it. */
  readonly onPrompt: (prompt: LoginPrompt) => void;
}

/** Wait for the daemon to answer its endpoint after a start, so the steps below reach a live one. */
async function waitForDaemon(opts: InstallOptions, seconds: number): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  let notAnswering = false;
  for (;;) {
    try {
      const reply = await queryDaemon({ paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid });
      if (reply.ok && (!opts.version || reply.result.version === opts.version) && reply.result.protocol === DAEMON_PROTOCOL_VERSION) return;
      notAnswering = false;
    } catch (e) {
      // NOT_RUNNING and PEER_NOT_LOCK_OWNER are both "not up yet" while a unit is starting.
      if (!(e instanceof EndpointRefusal) || (e.code !== "NOT_RUNNING" && e.code !== "PEER_NOT_LOCK_OWNER")) throw e;
      notAnswering = true;
    }
    if (Date.now() >= deadline) {
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the daemon did not answer ${opts.paths.socket} within ${seconds}s of being started; nothing was registered`, {
        remedy: "read its unit with systemctl --user status, then run this again",
        ...(notAnswering ? { native: { code: "NOT_ANSWERING", detail: { waitSeconds: seconds } } } : {}),
      });
    }
    await pause(250, opts.signal);
  }
}

/** Whether a daemon answers this endpoint right now. Any refusal means no. */
async function daemonAnswers(opts: InstallOptions): Promise<boolean> {
  try {
    const reply = await queryDaemon({ paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid });
    return reply.ok;
  } catch { return false; }
}

function restartProgress(opts: InstallOptions): (detail: string) => void {
  return detail => opts.report(`service: ${detail}`, { step: "install", outcome: "running", detail });
}

/** Install the user service unless it is already installed, then wait for the daemon to answer. */
async function ensureInstalled(opts: InstallOptions, steps: SetupStep[]) {
  const closure = claimSuspendableDaemonClosure();
  try { return await withServiceChange(opts.paths, () => ensureInstalledUnderClosure(opts, steps), { signal: opts.signal }); }
  finally { closure.release(); }
}

/** What `install` learned when it looked at a running service. `pending` names the one closed reason it did not restart. */
export type ServicePickup =
  | { readonly state: "refreshed" }
  | { readonly state: "pending"; readonly reason: "agents-running" | "generation-pending" | "unconfirmed" | "another-installation"; readonly owner?: { readonly kind: "app" | "cli" } };

/** Bring a running service this installation owns onto this app's version, with no space named and none touched.
 *  The restart fence is the setup path's own: a Manager that is not stopped is asked first, and a refusal restarts nothing.
 *  A restart that was requested counts as done only when the daemon is seen answering this version.
 *  The caller has already read a daemon at another version than `opts.version`; a service at this version is answered before this. */
export async function pickUpOlderService(opts: InstallOptions): Promise<ServicePickup> {
  const closure = claimSuspendableDaemonClosure();
  try { return await pickUpUnderClosure(opts); }
  finally { closure.release(); }
}

async function pickUpUnderClosure(opts: InstallOptions): Promise<ServicePickup> {
  const reply = await queryDaemon(opts);
  if (!reply.ok) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the daemon did not answer its status; no service was started");
  const installation = installedDaemonIdentity(opts.paths, opts.daemonHome);
  if (!installation.same) {
    if (reply.result.protocol !== DAEMON_PROTOCOL_VERSION) throw new CommandFailure("refused", "CONFLICT", `the daemon at ${installation.installed} runs Cotal ${reply.result.version}, while this CLI is ${installation.current}; its protocol is incompatible and it was not restarted`, { native: { code: "ANOTHER_INSTALLATION", detail: { owner: installationOwner(installation.installedEntry) } } });
    return { state: "pending", reason: "another-installation", owner: installationOwner(installation.installedEntry) };
  }
  if (reply.result.managers === undefined) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "This service did not report its running agents. Nothing was restarted.");
  const hosted = reply.result.managers.some((manager) => manager.state !== "stopped");
  if (hosted) {
    try { await managerViaDaemon(opts, { op: "managers-prepare-restart" }); }
    catch (error) {
      if (!(error instanceof CommandFailure)) throw error;
      if (error.native?.code === "GENERATION_PENDING") return { state: "pending", reason: "generation-pending" };
      if (error.native?.code === "SEATS_ACTIVE") return { state: "pending", reason: "agents-running" };
      throw error;
    }
  }
  let restarted;
  try { restarted = await restartInstalled(opts.paths, opts.daemonHome, false, opts.version, restartProgress(opts)); }
  catch (error) {
    if (hosted && process.platform !== "win32") {
      try { await managerViaDaemon(opts, { op: "managers-abort-restart" }); }
      catch { /* The native restart failure remains the primary outcome. */ }
    }
    throw error;
  }
  if (restarted.recoveredVersion && restarted.recoveredVersion !== opts.version) return { state: "pending", reason: "unconfirmed" };
  try { await waitForDaemon(opts, 60); }
  catch (error) {
    if (error instanceof CommandFailure && error.code === "DEPENDENCY_UNAVAILABLE") return { state: "pending", reason: "unconfirmed" };
    throw error;
  }
  return { state: "refreshed" };
}

/** A verified unit, including a recovered one. A failed inspection of a recorded unit still refuses setup. */
export function installedUnitForSetup(paths: DaemonPaths, home?: string): string | undefined {
  try { return planUninstall(paths, home).unit; }
  catch (error) {
    if (lstatSync(unitReceiptFile(paths), { throwIfNoEntry: false })) throw error;
    return undefined;
  }
}

async function refuseUnsupervisedDaemon(opts: InstallOptions): Promise<void> {
  const answer = await queryDaemon({ paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid }).catch(() => undefined);
  // A service that lost its record answers here too. The install takes it over.
  if (!answer?.ok || answersAsLeftover(opts.paths, opts.daemonHome, answer.result.pid)) return;
  throw new CommandFailure("refused", "CONFLICT", `a daemon already answers ${opts.paths.socket} and no installed unit is recorded for it, so this would install a second one that its lifetime lock refuses; nothing was installed`, {
    remedy: opts.space ? `stop that daemon and run this again, or keep it and run ${codeSpan(daemonCommandCopy("register", opts.daemonHome, [["--space", opts.space]]))} and ${codeSpan(daemonCommandCopy("service-connect", opts.daemonHome, [["--space", opts.space]]))} by hand` : "stop that daemon and run this again to install its persistent service",
    native: { code: "RUNNING_WITHOUT_UNIT" },
  });
}

async function ensureInstalledUnderClosure(opts: InstallOptions, steps: SetupStep[]) {
  await resumeInterruptedServiceChange(opts.paths, opts.daemonHome);
  let unit = installedUnitForSetup(opts.paths, opts.daemonHome);
  let restartedForVersion = false;
  let outcome: string, detail: string;
  if (unit !== undefined) {
    outcome = "already-installed";
    detail = `${unit} is already installed`;
  } else {
    // Nothing is recorded, so this would install. A daemon that is already answering was started
    // some other way, by hand or by a container entrypoint, and installing now would start a
    // second one that the lifetime lock refuses. Say so instead of leaving a unit that cannot run,
    // and do not quietly use the running daemon either, because it is not a persistent service.
    await refuseUnsupervisedDaemon(opts);
    stopIfCancelled(opts.signal);
    const installed = await applyInstall(opts.paths, opts.daemonHome, opts.omittedRelativePathEntries);
    unit = installed.unit;
    outcome = "installed";
    detail = `${installed.unit} installed${installed.mechanism === "systemd-user" ? `, ${installed.lingerAlready ? "linger was already enabled" : "linger enabled"}` : ""}, restart ${installed.restart}, started by ${installed.wantedBy}`;
  }
  let waitVersion = opts.version;
  if (outcome === "already-installed" && !(await daemonAnswers(opts))) {
    stopIfCancelled(opts.signal);
    // A start failure is not evidence that no installation was recorded.
    const started = await startInstalled(opts.paths, opts.daemonHome, opts.version, restartProgress(opts), true, undefined, opts.resumeAccountInstall);
    if (started.recoveredVersion) waitVersion = started.recoveredVersion;
    detail = `${unit} is already installed; its owned service received a start request`;
  } else if (outcome === "already-installed" && opts.version) {
    const reply = await queryDaemon(opts);
    if (reply.ok) {
      const installation = installedDaemonIdentity(opts.paths, opts.daemonHome);
      if (!installation.same) {
        const remedy = `run setup from ${installation.installed}, or move the service to this installation with ${codeSpan(daemonCommandCopy("repair", opts.daemonHome))}`;
        const native = { code: "ANOTHER_INSTALLATION", detail: { owner: installationOwner(installation.installedEntry) } };
        if (reply.result.protocol !== DAEMON_PROTOCOL_VERSION) throw new CommandFailure("refused", "CONFLICT", `the daemon at ${installation.installed} runs Cotal ${reply.result.version}, while this CLI is ${installation.current}; its protocol is incompatible and it was not restarted`, { remedy, native });
        if (!opts.noManager && opts.space) {
          try { await managerViaDaemon(opts, { op: "manager-status", space: opts.space }); }
          catch { throw new CommandFailure("refused", "CONFLICT", `the daemon at ${installation.installed} runs Cotal ${reply.result.version}, while this CLI is ${installation.current}; it does not answer the hosting operations and was not restarted`, { remedy, native }); }
        }
        detail = `${unit} at ${installation.installed} runs compatible Cotal ${reply.result.version}; it was left running`;
        steps.push({ step: "install", outcome, detail });
        opts.report(`service: ${detail}`, steps.at(-1));
        return { unit, activeVersion: reply.result.version, restartedForVersion };
      }
      if (reply.result.version !== opts.version || reply.result.protocol !== DAEMON_PROTOCOL_VERSION) {
        stopIfCancelled(opts.signal);
        const hosted = (reply.result.managers ?? []).some((manager) => manager.state !== "stopped");
        if (hosted) {
          try { await managerViaDaemon(opts, { op: "managers-prepare-restart" }); }
          catch (error) {
            if (!(error instanceof CommandFailure) || error.native?.code !== "GENERATION_PENDING") throw error;
            detail = error.remedy ?? error.message;
            steps.push({ step: "install", outcome: "pending", detail });
            opts.report(detail, steps.at(-1));
            return { unit, activeVersion: reply.result.version, restartedForVersion };
          }
        }
        let restarted;
        try { restarted = await restartInstalled(opts.paths, opts.daemonHome, false, opts.version, restartProgress(opts)); }
        catch (error) {
          if (hosted && process.platform !== "win32") {
            try { await managerViaDaemon(opts, { op: "managers-abort-restart" }); }
            catch { /* The native restart failure remains the primary outcome. */ }
          }
          throw error;
        }
        if (restarted.recoveredVersion) waitVersion = restarted.recoveredVersion;
        detail = `${unit} restarted through its recorded service to load Cotal ${waitVersion}`;
        restartedForVersion = true;
      }
    }
  }
  steps.push({ step: "install", outcome, detail });
  opts.report(`service: ${detail}`, steps.at(-1));
  await waitForDaemon(waitVersion === opts.version ? opts : { ...opts, version: waitVersion }, 60);
  opts.report(`service: the daemon answers at ${opts.paths.socket}`, { step: "install", outcome: "ready", detail: `the daemon answers at ${opts.paths.socket}` });
  return { unit, activeVersion: waitVersion, restartedForVersion };
}

function hasNewApplications(manager: HostedManager): boolean {
  return manager.connectors?.some(connector => connector.state !== "available"
    && (/ harness needs (.+) on PATH/.exec(connector.reason ?? "")?.[1]?.split(", ") ?? [])
      .some(binary => resolveOnPath(binary) !== undefined)) ?? false;
}

interface ApplicationRefresh {
  readonly path: string;
  assertOwner(): void;
}

async function refreshApplications(opts: InstallOptions, steps: SetupStep[], application?: ApplicationRefresh): Promise<boolean> {
  // Hosted Managers claim the same closure when they load connectors. Only native service
  // mutations run under the CLI's claim, not the later wait for a Manager to answer.
  const closure = claimSuspendableDaemonClosure();
  try { return await refreshApplicationsUnderClosure(opts, steps, application); }
  finally { closure.release(); }
}

/** The owned daemon reported an executable present on the account PATH that its process cannot find. */
export async function refreshServiceForApplication(opts: InstallOptions, dirs: readonly string[], application: ApplicationRefresh): Promise<boolean> {
  // Windows compares folders without regard to case; macOS and Linux paths keep theirs.
  const key = (dir: string) => { const trimmed = dir.replace(/[\\/]+$/, ""); return process.platform === "win32" ? trimmed.toLowerCase() : trimmed; };
  const entries = new Set(application.path.split(process.platform === "win32" ? ";" : ":").map(key));
  if (!dirs.length || !dirs.every(dir => entries.has(key(dir)))) return false;
  return refreshApplications(opts, [], application);
}

async function refreshApplicationsUnderClosure(opts: InstallOptions, steps: SetupStep[], application?: ApplicationRefresh): Promise<boolean> {
  application?.assertOwner();
  const installation = installedDaemonIdentity(opts.paths, opts.daemonHome);
  // A Windows task pins no PATH: restarted unchanged, its daemon reads the current user PATH, whichever
  // installation registered it, and keeps the version it runs. A unit or LaunchAgent is rewritten, which
  // only its own installation does. Neither the message nor its remedy names a command line.
  if (!installation.same && (application || process.platform !== "win32")) throw new CommandFailure("refused", "CONFLICT", "the background service was set up by another Cotal installation, so this one cannot refresh it", {
    remedy: "use the Cotal installation that set up the background service",
    native: { code: "ANOTHER_INSTALLATION", detail: { owner: installationOwner(installation.installedEntry) } },
  });
  const { version: _version, ...unversioned } = opts;
  const expected: InstallOptions = installation.same ? opts : unversioned;
  const unit = process.platform === "win32" ? "" : planUninstall(opts.paths, opts.daemonHome).unit;
  const refresh = planInstalledPathRefresh(opts.paths, opts.daemonHome, application?.path);
  if (!refresh && process.platform !== "win32") return false;
  opts.report("service: waiting for hosted Managers to confirm readiness and an idle restart fence; readiness observation waits up to 15s", { step: "manager", outcome: "running", detail: "waiting for hosted Managers to confirm readiness and an idle restart fence" });
  try { await managerViaDaemon(opts, { op: "managers-prepare-restart" }); }
  catch (error) {
    if (error instanceof CommandFailure && error.native?.code === "GENERATION_PENDING") {
      const step: SetupStep = { step: "manager", outcome: "pending", detail: error.remedy ?? error.message };
      steps.push(step);
      opts.report(step.detail, step);
      return false;
    }
    if (!application && error instanceof CommandFailure && error.native?.code === "SEATS_ACTIVE") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${error.message}. The new application will become available after the seats stop and setup runs again. No service was changed or restarted`, { native: error.native, remedy: error.remedy });
    throw error;
  }
  let restarted;
  try {
    application?.assertOwner();
    if (refresh) {
      const updating = `updating ${unit} pinned PATH`;
      opts.report(`service: ${updating}`, { step: "install", outcome: "running", detail: updating });
      refresh(application?.assertOwner);
    }
    restarted = await restartInstalled(opts.paths, opts.daemonHome, true, expected.version, restartProgress(opts));
  } catch (error) {
    try { if (process.platform !== "win32") await managerViaDaemon(opts, { op: "managers-abort-restart" }); }
    catch { /* Preserve the installation or native service failure. */ }
    throw error;
  }
  const detail = process.platform === "win32" ? "restarted the service to read the current user PATH" : `restarted ${unit} with the updated PATH`;
  steps.push({ step: "install", outcome: "path-refreshed", detail });
  opts.report(`service: ${detail}`, steps.at(-1));
  const waitExpected: InstallOptions = restarted.recoveredVersion && expected.version
    ? { ...expected, version: restarted.recoveredVersion }
    : expected;
  await waitForDaemon(waitExpected, 60);
  return true;
}

/** A sign-in that replaced an account but could not delete some of that account's discovered-space
 *  credential files stops setup as partial. The session is already switched, so a rerun continues. */
function credentialsRemoved(r: LoginResult): void {
  if (r.outcome !== "signed-in" || !r.credentialsKept?.length) return;
  const { message, remedy } = keptCatalogCredentials(r.credentialsKept);
  throw new CommandFailure("partial", "OPERATION_PARTIAL", message, { remedy: `${remedy}, then run this setup again` });
}

export function listSavedSetupAccounts(dir: string) {
  const now = Math.floor(Date.now() / 1000);
  try { return listIdpAccounts(dir).filter(account => account.expiresAt > now); }
  catch {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the local sign-in cache (idp-sessions.json) could not be read; no approval was requested", {
      native: { code: "LOCAL-STATE-ERROR" }, remedy: "inspect and restore the sign-in cache before retrying; its contents were not printed or replaced",
    });
  }
}

/** Connect this computer to an account without changing any space intent. */
export async function runAccountSetup(opts: Omit<SetupOptions, "space" | "waitSeconds"> & { idp: string; existingSignInOnly?: boolean }): Promise<AccountSetupResult> {
  await resumeInterruptedServiceChange(opts.paths, opts.daemonHome);
  const steps: SetupStep[] = [];
  const reportSignIn = (outcome: string, detail: string) => {
    const step: SetupStep = { step: "sign-in", outcome, detail };
    steps.push(step);
    opts.report(`sign-in: ${detail}`, step);
  };
  let signedHere = false;
  if (!opts.existingSignInOnly && installedUnitForSetup(opts.paths, opts.daemonHome) === undefined) {
    await refuseUnsupervisedDaemon(opts);
    planInstall(opts.paths, opts.daemonHome);
    const sessionDir = opts.daemonHome ?? homeCotalDir();
    if (opts.discoveryPins || !listSavedSetupAccounts(sessionDir).some(account => account.idp === opts.idp)) {
      const signed = await loginBeforeInstall(opts, sessionDir);
      if (signed.outcome === "failed") throw loginFailure(signed);
      credentialsRemoved(signed);
      reportSignIn("signed-in", `signed in as ${signed.label || signed.sub}`);
      signedHere = true;
    }
  }
  const { unit, activeVersion, restartedForVersion } = await ensureInstalled(opts, steps);
  const effectiveOpts = activeVersion === opts.version ? opts : { ...opts, version: activeVersion };
  const beforeRefresh = await queryDaemon(effectiveOpts);
  if (!beforeRefresh.ok) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", beforeRefresh.error.message);
  const refreshed = beforeRefresh.result.managers?.some(hasNewApplications) && await refreshApplications(effectiveOpts, steps);
  const restarted = restartedForVersion || refreshed;
  const discovery = await exchangeDesktopRequest(opts, { op: "spaces", refresh: true });
  const signedIn = discovery.ok && !("event" in discovery) && "signedInProviders" in discovery.result
    && discovery.result.signedInProviders?.includes(opts.idp);
  if (!signedHere && (!signedIn || opts.discoveryPins)) {
    if (opts.existingSignInOnly) throw new CommandFailure("refused", "AUTH_REQUIRED", `The daemon is not signed in; ${CHOOSE_ACCOUNT}`);
    const signed = await loginFromCli(opts);
    stopIfCancelled(opts.signal);
    if (!signed.ok) throw new CommandFailure("refused", "AUTH_REQUIRED", signed.message, { native: { code: signed.code } });
    if (signed.result.outcome === "failed") throw loginFailure(signed.result);
    credentialsRemoved(signed.result);
    reportSignIn("signed-in", `signed in as ${signed.result.label || signed.result.sub}`);
  } else if (!signedHere) reportSignIn("already-signed-in", "already signed in; no approval was needed");
  const deadline = Date.now() + 60_000;
  let pending: AccountSetupResult | undefined;
  for (;;) {
    const status = await queryDaemon(pending ? { ...opts, timeoutMs: Math.max(1, Math.min(20_000, deadline - Date.now())) } : opts).catch(error => { if (!pending) throw error; });
    const registration = status?.ok ? (status.result.account?.accounts ?? [status.result.account]).find(item => item?.idpUrl === opts.idp) : undefined;
    if (pending && (!status?.ok || registration?.hostSupport === "unsupported" || registration?.mode === "sign-in-required")) return pending;
    if (registration?.hostSupport === "unsupported") throw new CommandFailure("refused", "UNSUPPORTED", "this provider does not support account computers; use setup --space <s>");
    if (registration?.mode === "sign-in-required") throw new CommandFailure("refused", "AUTH_REQUIRED", "sign in again to register this computer");
    if (registration?.lastRegistration && registration.hostSupport === "supported") {
      if (!registration.machineId || !registration.sub || !registration.computer) {
        if (pending) return pending;
        throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the daemon did not return this computer's account identity");
      }
      const spaces = registration.spaces.filter(space => space.desired).map(space => space.space).sort();
      const spacesPending = restarted === true && spaces.length === 0 && registration.desiredRevision === undefined;
      const result = { account: registration.sub, label: registration.label, computer: registration.computer, machineId: registration.machineId, spaces, spacesPending, steps, ...(unit ? { unit } : {}) };
      if (!pending) {
        steps.push({ step: "register", outcome: "registered", detail: `This computer is registered with the account. ${FROM_CLOUD_NOTICE}` });
        opts.report(FROM_CLOUD_NOTICE);
      }
      if (!spacesPending) return result;
      if (!pending) opts.report("account: waiting for the account to confirm which spaces use this computer");
      pending = result;
    }
    if (Date.now() >= deadline) {
      if (pending) return pending;
      throw registrationUnconfirmed(opts.idp, registration?.cloud?.state === "retrying" ? registration.cloud.reason : undefined, opts.daemonHome);
    }
    await pause(250, opts.signal);
  }
}

/** The background service registers the computer, so setup says what the service met. */
function registrationUnconfirmed(idp: string, reason: string | undefined, daemonHome: string | undefined): CommandFailure {
  const status = `${codeSpan(daemonCommandCopy("status", daemonHome))} shows when the account answers`;
  if (reason === "unreachable") return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE",
    `this computer is signed in, but its background service could not reach ${idp} within 60 seconds, so the computer is not in the account yet`,
    { native: { code: "ACCOUNT_UNREACHABLE" }, remedy: `check the connection. The service does not see variables set only in this shell, such as NODE_EXTRA_CA_CERTS for a private certificate. It asks again by itself, and ${status}` });
  if (reason === "refused" || reason === "rate-limited") return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE",
    `this computer is signed in, but ${idp} ${reason === "rate-limited" ? "asked it to wait" : "did not accept its registration"} for 60 seconds, so the computer is not in the account yet`,
    { native: { code: reason === "rate-limited" ? "ACCOUNT_RATE_LIMITED" : "ACCOUNT_REFUSED" }, remedy: `the background service asks again by itself, and ${status}` });
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the account did not confirm this computer's registration within 60 seconds; run setup again");
}

/** Announce the approval. A person who stops there keeps the service this setup installed, so the line says it first. */
function reportApproval(opts: SetupOptions, steps: readonly SetupStep[]): void {
  const detail = "approve this machine on another device";
  const installed = steps.some(({ step, outcome }) => step === "install" && outcome === "installed");
  opts.report(`sign-in: ${detail}${installed ? ". The background service is installed and stays if you stop here" : ""}`, { step: "sign-in", outcome: "running", detail });
}

/** The question whether this computer may connect, for its own service or for an agent host. */
type SpaceAnswer = ConnectCheckResult | HostingCheckResult;
type SpaceCheck = (query: SpaceQuery) => Promise<CheckReply<SpaceAnswer>>;

/** Which space the name stands for on this computer now. */
async function namedSpace(opts: SetupOptions): Promise<string> {
  const listed = await exchangeDesktopRequest(opts, { op: "spaces" });
  const row = listed.ok && !("event" in listed) && "spaces" in listed.result ? listed.result.spaces.find(entry => entry.space === opts.space) : undefined;
  return JSON.stringify([row?.idp, row?.catalogId]);
}

/** How the space answers this computer. What a sign-in here can't settle is refused. */
async function askSpace(opts: SetupOptions, ask: SpaceCheck): Promise<SpaceAnswer> {
  const named = opts.keepAsking ? await namedSpace(opts) : undefined;
  const { answer: check, waited } = await askUntilAnswered(opts, "sign-in", () => reportWhileWaiting(opts.report, "sign-in", "still waiting for the sign-in provider",
    () => unlessStopped(ask({ paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid, space: opts.space }), opts.signal)),
  answer => answer.ok && answer.result.outcome === "unreachable" ? answer.result.message : undefined);
  // While setup waited, the list may have given this name to another space. Nobody asked for that one.
  if (waited && await namedSpace(opts) !== named) throw new CommandFailure("refused", "CONFLICT", "Your spaces changed while Cotal waited for an answer, so nothing was turned on.", {
    remedy: `look at ${codeSpan(daemonCommandCopy("spaces", opts.daemonHome))}, then run setup again` });
  if (!check.ok) throw new CommandFailure("refused", "USAGE_INVALID", `the daemon refused the connection check: ${check.code} ${check.message}`, { native: { code: check.code } });
  if (check.result.outcome === "not-user-auth") {
    throw new CommandFailure("refused", "UNSUPPORTED", NON_USER_AUTH_MESSAGE, { remedy: NON_USER_AUTH_REMEDY, native: { code: "NOT_USER_AUTH" } });
  }
  if (check.result.outcome === "credential-expired") {
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", check.result.message, { native: { code: "CREDENTIAL_EXPIRED" } });
  }
  if (check.result.outcome === "unreachable" || check.result.outcome === "refused") {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", check.result.message, { native: { code: check.result.outcome.toUpperCase() } });
  }
  return check.result;
}

/** Setup turns on no space that isn't the one this computer knew, and none where Cotal can't tell. */
function refuseOtherSpace(opts: SetupOptions, answer: SpaceAnswer): void {
  if (answer.outcome === "account-mismatch") {
    throw new CommandFailure("refused", "CONFLICT", "This space isn't the one that this computer knew before, so Cotal didn't turn it on. If its owner set it up again, turn it off on this computer, then on again.", {
      native: { code: "ACCOUNT_MISMATCH" }, remedy: `if its owner set it up again, run ${codeSpan(daemonCommandCopy("service-disconnect", opts.daemonHome, [["--space", opts.space]]))}, then run setup again` });
  }
  if (answer.outcome === "local-state-error" && answer.reason === "saved-service-request") {
    throw new CommandFailure("refused", "CONFLICT", answer.message, { native: { code: "SAVED_SERVICE_REQUEST" }, ...(answer.remedy === undefined ? {} : { remedy: answer.remedy }) });
  }
}

/** Why a sign-in failed, as a native code. One that got no answer has its own, because `UNREACHABLE` says that of the space. */
const signInFailure = (reason: string): string => reason === "unreachable" ? "SIGN_IN_UNREACHABLE" : reason.toUpperCase().replaceAll("-", "_");

/** Sign in when needed. The answer is what the space said, or undefined where it was asked before the sign-in. */
async function ensureSignedIn(opts: SetupOptions, steps: SetupStep[], ask: SpaceCheck): Promise<SpaceAnswer | undefined> {
  const answer = await askSpace(opts, ask);
  if (answer.outcome !== "not-signed-in") {
    // Service-only setup cannot proceed past a failed check. Use the registration refusal
    // mapping without sending a registration request or claiming a successful sign-in.
    if (opts.noManager && answer.outcome !== "ready-to-register" && answer.outcome !== "ready-to-host") registrationResult(opts, steps, answer);
    // These outcomes occur only after connect-check has validated the daemon's provider session.
    const signedIn = hostingPrerequisite(answer.outcome);
    steps.push({ step: "sign-in", outcome: signedIn ? "already-signed-in" : "not-needed-here", detail: `the connection check answered ${answer.outcome}` });
    opts.report(signedIn
      ? "sign-in: already signed in; no approval was needed"
      : `sign-in: skipped; the connection check answered ${answer.outcome}`, steps.at(-1));
    return answer;
  }
  if (opts.idp === undefined) {
    throw new CommandFailure("refused", "AUTH_REQUIRED", "this machine is not signed in to the space's provider; nothing was registered", {
      remedy: answer.remedy,
      native: { code: "NOT_SIGNED_IN" },
    });
  }
  const listed = await exchangeDesktopRequest(opts, { op: "spaces" });
  const provider = listed.ok && !("event" in listed) && "spaces" in listed.result
    ? listed.result.spaces.find((entry) => entry.space === opts.space)?.idp : undefined;
  if (provider === undefined) {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the daemon did not identify the space's sign-in provider; no sign-in was started and nothing was registered");
  }
  if (normalizeIdpUrl(opts.idp) !== normalizeIdpUrl(provider)) {
    throw new CommandFailure("refused", "USAGE_INVALID", "--idp does not match the space's pinned sign-in provider; no sign-in was started and nothing was registered", {
      remedy: `run ${codeSpan(daemonCommandCopy("setup", opts.daemonHome, [["--space", opts.space], ["--idp", provider], ...(opts.noManager ? ["--no-manager" as const] : [])]))}`,
      native: { code: "IDP_MISMATCH" },
    });
  }
  refuseSignInWithoutInput();
  reportApproval(opts, steps);
  const reply = await loginFromCli({
    paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid, idp: opts.idp,
    discoveryPins: opts.discoveryPins,
    ...(opts.clientId !== undefined ? { clientId: opts.clientId } : {}),
    onPrompt: opts.onPrompt, signal: opts.signal,
  });
  stopIfCancelled(opts.signal);
  if (!reply.ok) throw new CommandFailure("failed", "OPERATION_FAILED", `the daemon refused the sign-in: ${reply.code} ${reply.message}`, { native: { code: reply.code } });
  const r = reply.result;
  if (r.outcome === "failed") {
    if (r.reason === "local-state-error") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", r.message, { native: { code: r.reason.toUpperCase() }, remedy: r.remedy });
    const native = { native: { code: signInFailure(r.reason) } };
    if (r.reason === "unreachable" || r.reason === "authorization-refused") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${r.message}; no session was saved and nothing was registered`, native);
    if (r.reason === "denied" || r.reason === "expired") throw new CommandFailure("refused", "PERMISSION_DENIED", `${r.message}; no session was saved and nothing was registered`, native);
    throw new CommandFailure("failed", "OPERATION_FAILED", `${r.message}; a session may have been saved before the failure, so run this again`, native);
  }
  credentialsRemoved(r);
  steps.push({ step: "sign-in", outcome: "signed-in", detail: `signed in as ${r.label || r.sub}` });
  opts.report(`sign-in: signed in as ${r.label || r.sub}`, steps.at(-1));
}

/** Ask the space to register this daemon. Replaying an existing request is the same call. */
async function requestRegistration(opts: SetupOptions, steps: SetupStep[]): Promise<RegisterResult> {
  const reply = await registerViaDaemon({ paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid, space: opts.space });
  if (!reply.ok) throw new CommandFailure("refused", "USAGE_INVALID", `the daemon refused the registration request: ${reply.code} ${reply.message}`, { native: { code: reply.code } });
  return registrationResult(opts, steps, reply.result);
}

/** Report one registration result, including a prerequisite that prevented any request. */
function registrationResult(opts: SetupOptions, steps: SetupStep[], r: RegisterResult): RegisterResult {
  if (r.outcome === "local-state-error" && r.reason) {
    const step: SetupStep = { step: "register", outcome: "failed", detail: r.message };
    steps.push(step);
    opts.report(`register: ${r.message}`, step);
    throw new CommandFailure("refused", "CONFLICT", r.message, { native: { code: r.reason.toUpperCase().replaceAll("-", "_") } });
  }
  if (!opts.noManager) {
    steps.push({ step: "register", outcome: r.outcome, detail: r.message });
    opts.report(r.outcome === "registered" ? `register: registered, service ${r.endpoint}, instance ${r.instanceId}` : `register: ${r.outcome}; ${r.message}`, steps.at(-1));
    return r;
  }
  const native = { native: { code: (r.outcome === "refused" && "reason" in r ? r.reason : r.outcome).toUpperCase().replaceAll("-", "_") }, ...("remedy" in r ? { remedy: r.remedy } : {}) };
  if (r.outcome === "not-registered") throw new CommandFailure("refused", "TARGET_NOT_FOUND", r.message, native);
  if (r.outcome === "not-user-auth" || r.outcome === "unsupported-by-space") throw new CommandFailure("refused", "UNSUPPORTED", r.message, native);
  if (r.outcome === "not-signed-in") throw new CommandFailure("refused", "AUTH_REQUIRED", r.message, native);
  if (r.outcome === "credential-expired") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", r.message, native);
  if (r.outcome === "unreachable") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", r.message, native);
  if (r.outcome === "account-mismatch" || r.outcome === "conflict" || r.outcome === "local-state-error") throw new CommandFailure("refused", "CONFLICT", r.message, native);
  if (r.outcome === "refused") throw new CommandFailure("refused", "reason" in r ? "PERMISSION_DENIED" : "DEPENDENCY_UNAVAILABLE", r.message, native);
  if (r.outcome !== "approval-required" && r.outcome !== "pending" && r.outcome !== "registered") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", r.message, native);
  steps.push({ step: "register", outcome: r.outcome, detail: `${r.endpoint} instance ${r.instanceId}, request ${r.requestId}` });
  opts.report(`register: ${r.outcome}, service ${r.endpoint}, instance ${r.instanceId}`, steps.at(-1));
  return r;
}

/** States that will not become `connected` however long anyone waits. */
const TERMINAL = new Set<ServiceConnectionState>(["refused", "ended", "account-mismatch", "conflict", "unsupported", "not-registered", "not-requested", "not-signed-in", "local-state-error", "reconnect-not-saved", "credential-expired"]);

/**
 * Connect, retrying while the space is still waiting for its owner. Only an answer that cannot
 * improve stops the wait early; a space that is unreachable is retried, because an operator who
 * walked away to approve this should not come back to a failure caused by a blip.
 */
async function connectWhenApproved(opts: SetupOptions, steps: SetupStep[]): Promise<{ state: ServiceConnectionState; instanceId?: string; message: string }> {
  const deadline = Date.now() + opts.waitSeconds * 1000;
  let announced = false;
  for (;;) {
    const reply = await serviceViaDaemon({ paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid, space: opts.space, op: "service-connect" });
    if (!reply.ok) throw new CommandFailure("refused", "USAGE_INVALID", `the daemon refused the service request: ${reply.code} ${reply.message}`, { native: { code: reply.code } });
    const r = reply.result;
    if (r.state === "connected" || TERMINAL.has(r.state) || Date.now() >= deadline) {
      steps.push({ step: "connect", outcome: r.state, detail: r.message });
      opts.report(`connect: ${r.state}; ${r.message}`, steps.at(-1));
      return { state: r.state, ...(r.instanceId ? { instanceId: r.instanceId } : {}), message: r.message };
    }
    if (!announced) {
      announced = true;
      opts.report(r.state === "approval-pending"
        ? `connect: waiting up to ${opts.waitSeconds}s for the space owner to approve this machine`
        : `connect: ${r.state}; retrying for up to ${opts.waitSeconds}s`, { step: "connect", outcome: "waiting", detail: r.message });
    }
    await pause(Math.min(5000, Math.max(0, deadline - Date.now())), opts.signal);
  }
}

/** Ask the daemon to refresh this account's space catalogs, saying so before and while the provider takes its time. */
function refreshSpaces(opts: SetupOptions) {
  opts.report("discover: asking the sign-in provider for your spaces", { step: "discover", outcome: "running", detail: "Asking the sign-in provider for your spaces." });
  return reportWhileWaiting(opts.report, "discover", "still waiting for the sign-in provider", () => unlessStopped(exchangeDesktopRequest(opts, { op: "spaces", refresh: true }), opts.signal));
}

/** How long Cancel waits for the background service to take the space back. The app gives the whole Cancel ten seconds. */
const TAKE_BACK_MS = 8_000;

/** Turn the space on, start its agent host and wait until it answers. Cancel ends that at once, and has the service take
 *  back what this request turned on. Only where the service says that it did, nothing is on. */
async function turnOn(opts: SetupOptions, refreshed: () => Promise<boolean>): Promise<HostedManager> {
  const { space, signal } = opts, id = requestId(), named = { ...opts, id };
  let sent = false;
  const ended = <T>(run: () => Promise<T>) => { stopIfCancelled(signal); return unlessStopped(run(), signal); };
  try {
    // An agent host that starts here has just looked for its agent apps. One that ran before is asked to do that again.
    const ran = await ended(() => managerViaDaemon(opts, { op: "manager-status", space })) as HostedManager;
    const intent = await ended(() => { sent = true; return exchangeDesktopRequest(named, { op: "space-intent", space, enabled: true }); });
    if (!intent.ok) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", intent.error.message);
    opts.report("connect: starting the agent host", { step: "connect", outcome: "running", detail: "Starting the agent host." });
    const manager = await reportWhileWaiting(opts.report, "connect", "still starting the agent host", () => ended(() => ensureHostedManager(space, {
      refresh: async space => await managerViaDaemon(opts, { op: "manager-status", space }) as HostedManager,
      start: async space => { stopIfCancelled(signal); return await managerViaDaemon(named, { op: "manager-start", space }) as HostedManager; },
    })));
    const inspectedExisting = ran.pid !== undefined && manager.state === "answering" && manager.pid === ran.pid;
    const again = hasNewApplications(manager) && await refreshed();
    return inspectedExisting || again ? await ended(() => managerViaDaemon(named, { op: "manager-start", space })) as HostedManager : manager;
  } catch (error) {
    if (!isCancelled(error)) throw error;
    const off = !sent || await Promise.race([exchangeDesktopRequest(opts, { op: "space-intent", space, enabled: false, undoes: id }).then(reply => reply.ok, () => false), pause(TAKE_BACK_MS).then(() => false)]);
    throw off ? cancelled(undefined, { turnedOn: false }) : error;
  }
}

/** Setup's refusal for a Manager that did not answer. A Manager still starting is not absent, so the
 *  refusal says only what setup could confirm. */
export function managerNotAnswering(manager: HostedManager, unit: string, space: string, daemonHome: string | undefined): CommandFailure {
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${manager.reason ?? "the hosted Manager is not answering yet"}. The background service ${unit} answered. Setup could not confirm an answering Manager for ${space} on this computer.`, {
    remedy: manager.next ?? `read ${codeSpan(daemonCommandCopy("status", daemonHome, [["--space", space]]))}`, native: { code: manager.state.toUpperCase() },
  });
}

/** Run setup through an answering Manager, or a connected machine service with the opt-out. */
export async function runSetup(opts: SetupOptions): Promise<SetupResult> {
  // As in connect-check, a stopped local stack is recorded as prepared, not registered.
  const entry = findMesh(opts.space);
  const prepared = entry ? undefined : findPreparedSpace(opts.space);
  if ((entry && (entry.mode !== "user" || !entry.userAuth)) || (prepared && !hasUserAuthState(prepared.root, opts.space, { readOnly: true }))) {
    throw new CommandFailure("refused", "UNSUPPORTED", NON_USER_AUTH_MESSAGE, { remedy: NON_USER_AUTH_REMEDY, native: { code: "NOT_USER_AUTH" } });
  }
  const steps: SetupStep[] = [];
  const step = <T>(run: () => Promise<T>) => { stopIfCancelled(opts.signal); return run(); };
  let discoveredSignIn = false;
  const { unit, activeVersion } = await ensureInstalled(opts, steps);
  const effectiveOpts = activeVersion === opts.version ? opts : { ...opts, version: activeVersion };
  // An agent host needs no service registration of this computer.
  const check: SpaceCheck = opts.noManager ? connectCheckViaDaemon : hostingCheckViaDaemon;
  if (opts.discoveryPins) {
    const listed = await exchangeDesktopRequest(opts, { op: "spaces" });
    const provider = listed.ok && !("event" in listed) && "spaces" in listed.result
      ? listed.result.spaces.find(entry => entry.space === opts.space)?.idp : undefined;
    if (provider !== undefined && normalizeIdpUrl(provider) !== normalizeIdpUrl(opts.discoveryPins.url)) {
      throw new CommandFailure("refused", "USAGE_INVALID", "--idp does not match the space's pinned sign-in provider; no sign-in was started and nothing was registered", { native: { code: "IDP_MISMATCH" } });
    }
  }
  if (!opts.noManager) {
    let discovered = await step(() => refreshSpaces(opts));
    const hasSpace = () => discovered.ok && !("event" in discovered) && "spaces" in discovered.result && discovered.result.spaces.some((entry) => entry.space === opts.space);
    const signedInToProvider = () => discovered.ok && !("event" in discovered) && "signedInProviders" in discovered.result && discovered.result.signedInProviders?.includes(opts.idp ?? "");
    if (!hasSpace() && discovered.ok) {
      // Signed-in catalogs do not list a prepared local stack. Rule it out before signing in.
      const local = await check({ paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid, space: opts.space });
      if (local.ok && local.result.outcome === "not-user-auth") {
        throw new CommandFailure("refused", "UNSUPPORTED", NON_USER_AUTH_MESSAGE, { remedy: NON_USER_AUTH_REMEDY, native: { code: "NOT_USER_AUTH" } });
      }
    }
    if (!hasSpace() && opts.idp && !signedInToProvider()) {
      refuseSignInWithoutInput();
      reportApproval(opts, steps);
      const signed = await loginFromCli({ ...opts, idp: opts.idp });
      stopIfCancelled(opts.signal);
      if (!signed.ok) throw new CommandFailure("refused", "AUTH_REQUIRED", `the daemon refused discovery sign-in: ${signed.code} ${signed.message}`, { native: { code: signed.code }, remedy: `run ${codeSpan(daemonCommandCopy("login", opts.daemonHome, [["--idp", opts.idp]]))}` });
      if (signed.result.outcome === "failed") {
        const failed = signed.result;
        if (failed.reason === "local-state-error") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", failed.message, { native: { code: failed.reason.toUpperCase() }, remedy: failed.remedy });
        throw new CommandFailure("refused", failed.reason === "unreachable" || failed.reason === "authorization-refused" ? "DEPENDENCY_UNAVAILABLE" : "PERMISSION_DENIED", failed.message, { native: { code: signInFailure(failed.reason) }, remedy: `run ${codeSpan(daemonCommandCopy("login", opts.daemonHome, [["--idp", opts.idp]]))}` });
      }
      credentialsRemoved(signed.result);
      steps.push({ step: "sign-in", outcome: "signed-in", detail: `signed in as ${signed.result.label || signed.result.sub}` });
      opts.report(`sign-in: signed in as ${signed.result.label || signed.result.sub}`, steps.at(-1));
      discoveredSignIn = true;
      discovered = await exchangeDesktopRequest(opts, { op: "spaces", refresh: true });
    }
    if (!hasSpace()) {
      const refreshFailed = !discovered.ok || ("result" in discovered && "refresh" in discovered.result && ["failed", "partial"].includes(discovered.result.refresh));
      const remedy = refreshFailed
        ? `Run ${codeSpan(daemonCommandCopy("spaces", opts.daemonHome, ["--refresh"]))} to check catalog refresh before retrying setup.`
        : `${missingSpaceRemedy(opts.daemonHome)} If the space is still missing, confirm the signed-in provider and account or ask the space owner for access before retrying setup.`;
      throw new CommandFailure("refused", refreshFailed ? "DEPENDENCY_UNAVAILABLE" : "TARGET_NOT_FOUND",
        refreshFailed ? "the daemon could not refresh its signed-in space catalogs" : "this space was not found in the daemon's signed-in catalogs", { remedy });
    }
    steps.push({ step: "discover", outcome: "registered", detail: "the daemon discovered the requested space" });
    opts.report("discover: the requested space is registered on this machine", steps.at(-1));
  }
  if (opts.noManager) {
    const status = await queryDaemon(opts);
    if (!status.ok) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the daemon could not check whether an account manages this computer");
    const accounts = status.result.account?.accounts ?? (status.result.account ? [status.result.account] : []);
    if (accounts.some(account => account.hostSupport === "unknown")) {
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the account host has not confirmed whether it manages this computer; check daemon status and retry before using --no-manager");
    }
    if (accounts.some(account => account.hostSupport === "supported")) {
      throw new CommandFailure("refused", "UNSUPPORTED", "an account manages this computer's spaces from the dashboard; --no-manager applies only to per-space hosts", {
        remedy: "manage this computer's spaces from the account dashboard, or use --no-manager on a per-space host",
      });
    }
  }
  const answer = discoveredSignIn ? undefined : await step(() => ensureSignedIn(opts, steps, check));
  if (!opts.noManager) {
    // A space that was asked before the sign-in could not say yet which account it answers with.
    refuseOtherSpace(opts, answer ?? await step(() => askSpace(opts, check)));
    opts.report("connect: checking this computer and turning on the space", { step: "connect", outcome: "running", detail: "Checking this computer and turning on the space." });
    const manager = await turnOn(opts, () => refreshApplications(effectiveOpts, steps));
    if (isWorkflowUpdateWait(manager.reason)) opts.report(manager.reason);
    const lost = manager.connection && `the agent host can't reach the space right now (${manager.connection.reason}); it reconnects by itself`;
    steps.push({ step: "manager", outcome: manager.connection?.state ?? manager.state, detail: lost ?? manager.reason ?? manager.instanceId ?? manager.state });
    opts.report(`manager: ${lost ?? manager.state}${manager.instanceId ? `, instance ${manager.instanceId}` : ""}`, steps.at(-1));
    // The service answered every request above, so it stays installed and running; say so rather than leave it unmentioned.
    if (manager.state !== "answering") throw managerNotAnswering(manager, unit, opts.space, opts.daemonHome);
    const available = manager.connectors?.filter(connector => connector.state === "available") ?? [];
    const known = installableApplications(manager);
    // While the space can't be reached, the list of agent apps may be older than the loss.
    const unread = lost !== undefined && !available.length;
    // A computer without an agent app connects all the same. Only its agents wait for the app.
    const missing = available.length || unread || isWorkflowUpdateWait(manager.reason) ? undefined
      : agentAppFailure(manager.connectors)
        ?? noAgentAppYet(known);
    const said = missing ?? (unread ? "not checked while the space can't be reached" : `${available.length} available`);
    const inventory: SetupStep = { step: "applications", outcome: available.length ? "available" : unread ? "unknown" : "unavailable", detail: said, applications: known };
    if (missing) steps.push(inventory);
    opts.report(`connectors: ${said}`, inventory);
    const state = lost ? "connecting" : "connected";
    steps.push({ step: "connect", outcome: state, detail: lost ?? "the agent host is connected to the space" });
    opts.report(`connect: ${state}`, steps.at(-1));
    return { space: opts.space, launchReady: available.length > 0 && !lost, state, manager, steps, ...(unit ? { unit } : {}) };
  }
  await step(() => requestRegistration(opts, steps));
  const end = await connectWhenApproved(opts, steps);
  const result: SetupResult = { space: opts.space, state: end.state, steps, ...(end.instanceId ? { instanceId: end.instanceId } : {}), ...(unit ? { unit } : {}) };
  if (end.state === "connected") return result;
  const native = { code: end.state.toUpperCase().replaceAll("-", "_") };
  const target = { space: opts.space, ...(unit ? { unit } : {}) };
  // A state that is simply not there yet is a partial: the service is installed and the
  // registration is sent, so say what is already done and let a rerun continue from here.
  if (!TERMINAL.has(end.state)) {
    throw new CommandFailure("partial", "OPERATION_PARTIAL", `${end.message}. The daemon is installed and running, and its registration request is sent`, {
      remedy: end.state === "approval-pending"
        ? `ask the space owner to approve this machine, then run ${codeSpan(daemonCommandCopy("setup", opts.daemonHome, [["--space", opts.space], "--no-manager"]))} again`
        : `read ${codeSpan(daemonCommandCopy("service-status", opts.daemonHome, [["--space", opts.space]]))}, then run ${codeSpan(daemonCommandCopy("setup", opts.daemonHome, [["--space", opts.space], "--no-manager"]))} again`,
      native, target,
    });
  }
  // A state that cannot improve is a refusal, carrying the space's own reason.
  const code = end.state === "not-requested" || end.state === "not-registered" ? "TARGET_NOT_FOUND"
    : end.state === "unsupported" ? "UNSUPPORTED"
    : end.state === "not-signed-in" ? "AUTH_REQUIRED"
    : end.state === "credential-expired" ? "LIFECYCLE_BLOCKED"
    : end.state === "account-mismatch" || end.state === "conflict" || end.state === "local-state-error" ? "CONFLICT"
    : "PERMISSION_DENIED";
  throw new CommandFailure("refused", code, `${end.message}. The daemon is installed and running, and nothing is connected`, {
    remedy: `read ${codeSpan(daemonCommandCopy("service-status", opts.daemonHome, [["--space", opts.space]]))}`,
    native, target,
  });
}
