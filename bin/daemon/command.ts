/**
 * `cotal daemon`: the local machine daemon's control surface, composed in this binary rather than
 * in an `implementations/*` package so it can later wire `@cotal-ai/auth` and `@cotal-ai/manager`
 * without one implementation importing another (AGENTS.md, repository map).
 *
 * This serves a local authenticated endpoint for status, sign-in, connection checks and registration.
 * The daemon hosts a stock Manager per requested space in a separate child process, and
 * serves its registered machine-status command. Sign-in runs inside the
 * daemon through stock `establishIdpSession`, so the session lands in the machine-home Cotal
 * directory where `cotal login` keeps it, and no token ever crosses the local endpoint. The
 * connection check (`connect.ts`) reads the space's public account identity and keeps the daemon's
 * own per-space identity, never a Manager's. The registration request (`register.ts`) sends one stock
 * `register` for that identity and reports the space's answer; approval stays with the space owner. The
 * service connection (`service.ts`) connects that approved identity as a stock service through the stock
 * renewal source and reports it connected only once the broker and the space's ready both accept it. A
 * connection it reached records that intent, so a restarted daemon connects those spaces again.
 * `install` (`install.ts`) runs it as a systemd user service that starts at login, restarts on its
 * own and survives logout through linger. `setup` (`setup.ts`) is that plus sign-in and the agent host
 * in one command, for a machine with no browser on it. A killed daemon comes back by itself: its lifetime lock
 * is kernel-held, so the restart knows its predecessor is gone and removes the exact socket that
 * predecessor published (`lifetime.ts`). `state: "ready"` means the local control listener is bound
 * and verified; it says nothing about any mesh or Cloud connection.
 */
import { readFileSync, realpathSync } from "node:fs";
import { notifySystemd, notifySystemdStartup } from "./systemd-notify.js";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registry, type Command, type FlagSpec, type ParsedArgs } from "@cotal-ai/core";
import { systemdUserUnitDirectory } from "@cotal-ai/cli/service-systemd";
import { CommandFailure, logicalExecutionEntry, codeSpan, homeCotalDir, inputDisabledByFlag, keptCatalogCredentials, jsonFlag, oneLine, plainFlag, presentationOf, recordOperationContext, renderReport, untilInputEnds, writeResult, type Report } from "@cotal-ai/workspace";
import { cloudAuthUrl, FROM_CLOUD_NOTICE, isCotalCloudIdp, openLoginBrowser, isDiscoveryName, resolveDiscoveryLogin } from "@cotal-ai/workspace";
import { automaticUpdateNoticeLine, readAutomaticUpdateNotice, type AutomaticUpdateNotice } from "@cotal-ai/workspace";
import { chooseAccountChoice, IdpConfigurationError, normalizeIdpUrl } from "@cotal-ai/auth";
import { EndpointRefusal, defaultPeerUid, defaultPeerPid, checkDir, daemonPaths, daemonPathsFor, daemonUserServiceEnv, ensureStateDir, linuxDaemonRuntimeChoice, type DaemonPaths } from "./endpoint.js";
import { serveDaemon } from "./server.js";
import { waitForLockHolder } from "./lock-wait.js";
import { CHOOSE_ACCOUNT, loginFailure, loginFromCli } from "./cli-login.js";
import { connectCheckViaDaemon, daemonConnectionLost, isDaemonConnectBusy, queryDaemon, registerViaDaemon, serviceViaDaemon } from "./client.js";
import { confirmStart, watchStartExit } from "./start-confirmation.js";
import { holdStopRequests } from "./stop-requests.js";
import { holdUpdateForRetainStop } from "./retain-admission.js";
import { heldAgentsForDisplay, heldNeedsConfirmation, runningHeldSentence } from "./held-display.js";
import type { HeldAgents } from "./held-agents.js";
import { admitWindowsNativeDaemon, applyInstall, applyUninstall, daemonServeArgv, linuxAutostartUnverified, linuxAutostartWarning, observeDaemonOwnedService, personStopped, type DaemonOwnershipObservation, planInstallFrom, planUninstall, planUninstallCommand, recordedUnit, repairMissingInstalledProgram, resumeInterruptedServiceChange, serviceToStop, startInstalled, stopInstalled } from "./install.js";
import { brokenServiceNode, recordedServiceNode, recoveryHomeAbsent, refuseHome, snapshotHome, verifyStartingLinuxServiceNode } from "./install-service-node.js";
import { isDarwinNativeDaemon } from "./install-darwin.js";
import { uninstallLeftover } from "./install-leftover.js";
import { exchangeDesktopRequest, runDesktopBridge } from "./desktop.js";
import { installedUnitForSetup, listSavedSetupAccounts, runAccountSetup, runSetup, setupTitle } from "./setup.js";
import { applyRepair, planRepair, REPAIR_CONSENTS, waitsOnManagers } from "./repair.js";
import { daemonCommandCopy, daemonEndpointFailure, daemonServiceRequirement, missingSpaceRemedy, otherRuntimeRefusal, serviceHomeMismatch, unhostedManagerStatusRefusal, windowsDaemonFirstStart, windowsDaemonHomeAccess, windowsDaemonRemedy } from "./guidance.js";
import { forgetHostedManagerIntents } from "./manager.js";
import { installableApplications, withoutAgentApp } from "./manager-status.js";
import { agentAppFailure } from "./account-state.js";
import { automaticUpdates } from "./auto-update.js";
import { watchDaemonGeneration } from "./generation.js";
import { keepProgramCache } from "./program-cache.js";
import { DISCONNECT_REVIEW_OLD_SERVICE, isDaemonSpaceName, SPACE_PATTERN, type ServiceDisconnectReview } from "./protocol.js";
import { nativeDaemonLog } from "./native-log.js";
import { stoppedMacDaemonFailure } from "./stopped-mac-daemon.js";
import { readReceipt, unitReceiptFile } from "./install-receipt.js";
import { readWorkerStartup, recordServiceStartFailure, recordWorkerStartup, reportedStartFailure, WorkerLaunchFailure } from "./worker-startup-report.js";
import type { DaemonPeerLifetime } from "./lifetime.js";
import { isDamagedUpdateRecord, isWaitingRestore, isWorkflowUpdateWait, linuxUpdateActivationFenced, liveUpdateClosureOwner, readUpdateRecovery, readUpdateRecoveryState, unverifiedUpdateRecord } from "@cotal-ai/workspace";
import type { ConnectCheckResult, DaemonStatus, RegisterResult, ServiceConnectionResult } from "./protocol.js";
import { HostedWorkflowsActive } from "./manager-children.js";
import { fileAccessChangeCopy } from "./logout-entry-permissions.js";

const daemonFlags = [
  jsonFlag,
  plainFlag,
  { name: "cloud", type: "boolean", description: "sign in to Cotal Cloud" },
  { name: "no-browser", type: "boolean", description: "print approval instructions without opening a browser" },
  { name: "idp", type: "string", value: "<auth URL or name>", description: "the provider's auth base URL or issuer-authorized discovery hostname" },
  { name: "client-id", type: "string", value: "<id>", description: "the OAuth device-flow client id" },
  { name: "daemon-home", type: "string", value: "<abs dir>", completion: "files", description: "run or reach the daemon whose state lives in this separate absolute directory, not the Cotal home. Use mode 0700 and your own account as owner on POSIX. On Windows, use an ACL that grants access only to you, SYSTEM or Administrators, with one of those as owner. Without this flag, use the default daemon in the Cotal home." },
  { name: "refresh", type: "boolean", description: "spaces: refresh catalogs through the daemon-held sign-in" },
  { name: "dry-run", type: "boolean", description: "install, uninstall, stop: report the service it would write, remove or stop, and change nothing" },
  { name: "stop-agents", type: "boolean", description: "service-disconnect: show the agents that will stop and remove the space without prompting" },
  { name: "yes", type: "boolean", short: "y", description: "uninstall: confirm in a script. stop: confirm stopping whatever is running, including agents and a Manager that is still starting. repair --apply: approve every step that asks: moving the service from another Cotal installation, starting a stopped service, removing an old registration, replacing this computer's registration, and giving your account access again to one of Cotal's files" },
  { name: "apply", type: "string", value: "<digest>", description: "repair: run the plan with this digest, as `cotal daemon repair` printed it" },
  { name: "wait", type: "string", value: "<seconds>", description: "setup --no-manager only: how long to wait for machine approval (default 900, 0 reports what it reached)" },
  { name: "no-manager", type: "boolean", description: "setup: connect only the machine service without hosting a Manager" },
  { name: "space", short: "s", type: "string", value: "<s>", description: "target space (required except for status, where it selects one hosted Manager)" },
] as const satisfies readonly FlagSpec[];

const loadedBinVersion = (() => {
  const root = dirname(dirname(fileURLToPath(import.meta.resolve("@cotal-ai/cli"))));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  if (pkg.name !== "@cotal-ai/cli" || typeof pkg.version !== "string" || !pkg.version) throw new Error("cannot determine the loaded daemon version");
  return pkg.version;
})();

/** The daemon's captured loaded release, independent of canonical metadata publication. */
export function binVersion(): string { return loadedBinVersion; }

const peerUid = defaultPeerUid;
const peerPid = defaultPeerPid;

interface Target { readonly paths: DaemonPaths; readonly home?: string }

/** Resolve the daemon without following a symbolic link at the default state directory on Linux.
 *  An explicit `--daemon-home` must be a real private directory owned by this user, separate from the Cotal home.
 *  Linux install and uninstall can resolve a missing explicit leaf if the surviving service verifies ownership.
 *  Mesh lookup stays in the shared Cotal home's registry. */
function target(args: ParsedArgs, recoverMissingHome?: "install" | "uninstall"): Target {
  const raw = (args.values as { "daemon-home"?: string })["daemon-home"];
  if (raw === undefined) {
    const paths = daemonPaths();
    if (process.platform === "linux") recoveryHomeAbsent(paths.state);
    return { paths };
  }
  if (!raw || !isAbsolute(raw)) throw new CommandFailure("refused", "USAGE_INVALID", "--daemon-home needs an absolute directory path");
  let home: string;
  let missing = false;
  try { checkDir(raw); home = realpathSync(raw); }
  catch (error) {
    if (!recoverMissingHome || process.platform !== "linux" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    home = join(realpathSync(dirname(raw)), basename(raw));
    missing = true;
  }
  let cotalHome: string | undefined;
  try { cotalHome = realpathSync(homeCotalDir()); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (home === cotalHome) throw new CommandFailure("refused", "USAGE_INVALID", "--daemon-home cannot be the Cotal home", {
    remedy: "omit --daemon-home and its value to use the default daemon, or pass the absolute path of a separate private directory for another daemon",
  });
  const paths = daemonPathsFor(home);
  if (missing) planUninstall(paths, home, recoverMissingHome === "install" ? missingDaemonHome : undefined);
  return { paths, home };
}
function missingDaemonHome(): CommandFailure {
  return process.platform === "win32"
    ? new CommandFailure("refused", "TARGET_NOT_FOUND", "the --daemon-home directory does not exist", {
      remedy: `create the directory, then in File Explorer open Properties > Security > Advanced. Give your account an explicit Full control grant, choose Disable inheritance and remove inherited permissions. Remove any remaining grants except those for your account, SYSTEM and Administrators. Verify the owner as well: ${windowsDaemonHomeAccess}`,
    })
    : new CommandFailure("refused", "TARGET_NOT_FOUND", "the --daemon-home directory does not exist; create it with mode 0700 first");
}
function resolveTarget(args: ParsedArgs, recoverMissingHome?: "install" | "uninstall"): Target {
  try {
    const resolved = target(args, recoverMissingHome);
    // Native user-service tools need the same validated runtime as the socket client.
    if (process.platform === "linux" && !process.env.XDG_RUNTIME_DIR) process.env.XDG_RUNTIME_DIR = `/run/user/${process.geteuid!()}`;
    return resolved;
  }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw missingDaemonHome();
    throw asFailure(e);
  }
}

function asFailure(e: unknown, home?: string): unknown {
  if (e instanceof IdpConfigurationError) return new CommandFailure("refused", "USAGE_INVALID", e.message, { remedy: "correct COTAL_IDP_TIMEOUT_MS in the daemon environment before starting it again" });
  return e instanceof EndpointRefusal ? daemonEndpointFailure(e, home) : e;
}

function capacityText(total: number, free: number): string {
  const gib = (value: number) => (value / 1024 ** 3).toFixed(1);
  const used = total === 0 ? 0 : 100 * (total - free) / total;
  return `${gib(free)} GiB free / ${gib(total)} GiB total (${used.toFixed(1)}% used)`;
}
function uptimeText(seconds: number): string {
  return `${Math.floor(seconds / 86400)} days ${Math.floor(seconds % 86400 / 3600)} hours`;
}
function generationSummary(generation: NonNullable<DaemonStatus["generation"]>): string {
  return isWorkflowUpdateWait(generation.waiting) ? generation.waiting : `Installed ${generation.installed}, running ${generation.running}, ${generation.waiting}`;
}
function managerStartupRows(startup: NonNullable<DaemonStatus["managers"]>[number]["startup"]): [string, string][] {
  return startup ? [["Startup elapsed", `${startup.elapsedSeconds}s`], ["Last startup line", startup.lastLine ?? "none received"]] : [];
}
/** What puts right that a space can run no agent here: the apps it can run and the setup that looks for them again, or what is wrong
 *  with the ones it has. Setup for the space itself works whichever account lists it. */
export function agentAppRows(manager: NonNullable<DaemonStatus["managers"]>[number], home: string | undefined): [string, string][] {
  if (withoutAgentApp(manager)) {
    const apps = new Intl.ListFormat("en", { type: "disjunction" }).format(installableApplications(manager));
    return [["Next", `Install an agent application${apps ? ` (${apps})` : ""}, then run ${codeSpan(daemonCommandCopy("setup", home, [["--space", manager.space]]))} in a terminal that finds it.`]];
  }
  // While the space can't be reached, that is what is wrong, and the list of apps may be older.
  const failure = manager.state === "answering" && manager.connection === undefined ? agentAppFailure(manager.connectors) : undefined;
  return failure ? [["Agent applications", failure]] : [];
}
function statusView(s: DaemonStatus & { heldAgents: HeldAgents; automaticUpdate?: AutomaticUpdateNotice; serviceNode?: ReturnType<typeof recordedServiceNode> }, home: string | undefined): Report {
  const held = runningHeldSentence(s.heldAgents);
  // These rows repeat the updater's own record, so they stay out when that record is not to be trusted.
  const legacyOutcome = !s.automaticUpdate || s.automaticUpdate.state === "unknown"
    || s.automaticUpdate.state === "check" && s.update?.lastResult.includes(": ");
  return { sections: [{ title: "Daemon", blocks: [{ kind: "fields", rows: [["State", s.state], ["Version", s.version], ["Protocol", String(s.protocol)], ["PID", String(s.pid)], ["Started", s.startedAt], ["Uptime", `${Math.round(s.uptimeMs / 1000)}s`], ...(s.serviceNode ? [["Starts with", s.serviceNode.own ? `${s.serviceNode.path} (Cotal's own copy of Node.js)` : s.serviceNode.path]] as [string, string][] : []), ...(s.serviceNodeNotice ? [["Node.js", s.serviceNodeNotice]] as [string, string][] : []), ...(s.diskFull ? [["Disk", "full. Free up space on this computer. Cotal continues by itself once there is room."]] as [string, string][] : [])] }, ...(s.computerNameWarning ? [{ kind: "lines" as const, lines: [s.computerNameWarning] }] : []), ...(s.generation ? [{ kind: "lines" as const, lines: [generationSummary(s.generation)] }] : [])] },
    ...(s.runtimeNotice ? [{ title: "Service runtime", blocks: [{ kind: "lines" as const, lines: [s.runtimeNotice] }] }] : []),
    ...(s.vitals ? [{ title: "Computer vitals", blocks: [{ kind: "fields" as const, rows: [["Sampled", s.vitals.sampledAt], ["CPU", `${s.vitals.cpu.logicalCount} logical, ${s.vitals.cpu.utilisationPercent.toFixed(1)}% over ${s.vitals.cpu.intervalMs}ms`], ...(s.vitals.cpu.load1 !== undefined ? [["Load (1/5/15m)", `${s.vitals.cpu.load1} / ${s.vitals.cpu.load5} / ${s.vitals.cpu.load15}`]] : []), ["Memory", capacityText(s.vitals.memory.totalBytes, s.vitals.memory.availableBytes)], ["System uptime", uptimeText(s.vitals.uptimeSeconds)], ...s.vitals.filesystems.map(fs => [fs.mount, capacityText(fs.totalBytes, fs.freeBytes)])] as [string, string][] }] }] : []),
    ...(s.vitalsError ? [{ title: "Computer vitals error", blocks: [{ kind: "lines" as const, lines: [s.vitalsError] }] }] : []),
    ...(s.update ? [{ title: "Updates", blocks: [{ kind: "fields" as const, rows: [["Current", s.update.current], ["Latest seen", s.update.latest ?? "unknown"], ["Last check", s.update.lastCheck ?? "not checked"], ["Automatic updates", s.update.automatic ? "on" : s.update.channel === "desktop" ? "set in Cotal Desktop" : "off"], ...(legacyOutcome ? [["Last result", s.update.lastResult], ["Failures", String(s.update.failures)], ["Next attempt", s.update.nextAttempt ?? "none"]] : []), ...(s.update.fallback ? [["Release that did not start", `${s.update.fallback.version}: ${s.update.fallback.reason}. Its error text is in the service log (journalctl --user -u cotal-daemon on Linux, daemon.log in the daemon folder on macOS)`]] as [string, string][] : [])] as [string, string][] }] }] : []),
    ...(s.automaticUpdate ? [{ title: "Automatic update", blocks: [{ kind: "lines" as const, lines: [automaticUpdateNoticeLine(s.automaticUpdate, true)] }] }] : []),
    ...(s.account?.unread && s.account.unread !== s.account.message ? [{ title: "Saved accounts", blocks: [{ kind: "lines" as const, lines: [s.account.unread] }] }] : []),
    ...(s.account ? (s.account.accounts?.length ? s.account.accounts : [s.account]).map(account => ({ title: `Account computer${account.machineId ? `: ${account.machineId}` : ""}`, blocks: [{ kind: "fields" as const, rows: [["Computer", account.machineId ?? "not registered"], ["Mode", account.mode], ["Host support", account.hostSupport], ["Last registration", account.lastRegistration ?? "none"], ["Desired revision", String(account.desiredRevision ?? "unknown")], ...(account.message ? [["Next", account.message]] : []), ...account.spaces.map((space) => [space.space, `${space.desired ? "desired" : "connected here, not in the account's list"}: ${space.observed}${space.lastRefusal ? ` (${space.lastRefusal})` : ""}${space.custodyRecovery ? "; open the app and choose Move to this account to confirm moving this connection" : ""}${space.machineService === "approval-pending" ? "; machine status service waits for the space owner's approval" : space.machineService ? `; machine status service ${space.machineService}` : ""}`])] as [string, string][] }] })) : []),
    ...(held ? [{ title: "Agents without a Manager (all spaces on this computer)", blocks: [{ kind: "lines" as const, lines: [held] }] }] : []),
    ...(s.agents ?? []).map(inventory => ({ title: `Agents: ${inventory.space}`, blocks: inventory.state === "unreadable"
      ? [{ kind: "lines" as const, lines: [inventory.message] }]
      : inventory.agents.length ? inventory.agents.map(agent => ({ kind: "fields" as const, rows: [["Name", agent.name], ["Application", agent.application], ["Model", agent.model ?? "not pinned"], ["Space", inventory.space], ["Folder", agent.cwd], ["Started", agent.startedAt], ["State", agent.state]] as [string, string][] }))
        : [{ kind: "lines" as const, lines: [heldNeedsConfirmation(s.heldAgents) ? "No agents listed." : "No agents running. Start agents from the dashboard."] }] })),
    ...(s.managers ?? []).map((manager) => ({ title: `Manager: ${manager.space}`, blocks: [{ kind: "fields" as const, rows: [["Last observed state", manager.state], ...managerStartupRows(manager.startup), ...(manager.connection ? [["Connection", `${manager.connection.state}: ${manager.connection.reason}`]] : []), ["Observed at", manager.observedAt ?? "not yet probed"], ["Instance", manager.instanceId ?? "not registered"], ["PID", String(manager.pid ?? "none")], ["Restarts", String(manager.restarts)], ...(manager.managerVersion ? [["Version", manager.retained ? `${manager.managerVersion} (retained)` : manager.managerVersion]] : []), ...(manager.registrationCleanup ? [["Registration cleanup", manager.registrationCleanup]] : []), ...(manager.lastStop ? [["Last stop", manager.lastStop]] : []), ...(manager.lastExit ? [["Last exit", manager.lastExit]] : []), ...(manager.logError ? [["Log error", manager.logError]] : []), ...(manager.lastRefusal || manager.reason ? [["Last refusal", manager.lastRefusal ?? manager.reason!]] : []), ...(manager.next ? [["Next", manager.next]] : agentAppRows(manager, home))] as [string, string][] }] })),
  ] };
}

function workerStartupFailure(paths: DaemonPaths, receipt: NonNullable<ReturnType<typeof readReceipt>>): CommandFailure | undefined {
  const told = reportedStartFailure(paths, receipt);
  if (told) return new CommandFailure("refused", "TARGET_UNAVAILABLE", told.message, { remedy: told.remedy, native: { code: "WORKER_LAUNCH_FAILED" } });
}

function stoppedLinuxDaemonFailure(error: EndpointRefusal, paths: DaemonPaths, home?: string): CommandFailure {
  const failure = (remedy: string, message = error.message) => new CommandFailure("refused", "TARGET_UNAVAILABLE", message, { remedy, native: { code: error.code } });
  if (daemonServiceRequirement(home)) {
    return failure(`The background service requires a running systemd and systemctl on PATH. To run the daemon in the foreground, use ${codeSpan(daemonCommandCopy("serve", home))}.`);
  }
  const receipt = readReceipt(paths);
  if (receipt && (receipt.daemonHome !== home || (receipt.mechanism ?? "systemd-user") !== "systemd-user" || !/^cotal-daemon(?:-[a-f0-9]{16})?\.service$/.test(receipt.unit))) {
    return failure(`The service receipt does not match this daemon home or a Linux systemd user service. Check ${codeSpan(unitReceiptFile(paths))} and use the home or platform where the service was installed.`);
  }
  const stoppedMessage = receipt && personStopped(paths) ? "You stopped the background service. It stays installed." : undefined;
  try {
    systemdUserUnitDirectory(daemonUserServiceEnv());
  } catch (cause) {
    if (!(cause instanceof CommandFailure)) throw cause;
    return failure(cause.remedy ? `The systemd user manager is not reachable: ${cause.remedy}` : cause.message, stoppedMessage);
  }
  if (stoppedMessage) return failure(`start it again with ${codeSpan(daemonCommandCopy("start", home))}`, stoppedMessage);
  const broken = brokenServiceNode(paths.state, receipt, home);
  if (broken) return failure(broken.remedy, broken.message);
  const workerFailure = receipt && workerStartupFailure(paths, receipt);
  if (workerFailure) return workerFailure;
  return failure(receipt
    ? linuxAutostartWarning(paths, home) ?? `Start the recorded service with ${codeSpan(daemonCommandCopy("start", home))}. If it does not start, inspect it with ${codeSpan(`systemctl --user status ${receipt.unit}`)}.`
    : `Set up the background service with ${codeSpan(daemonCommandCopy("setup", home))}.`);
}

async function runningAgentNames(paths: DaemonPaths, home: string | undefined): Promise<string[] | undefined> {
  let reply;
  try { reply = await queryDaemon({ paths, peerUid, peerPid }); }
  catch (error) {
    if (error instanceof EndpointRefusal && ["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code)) {
      try {
        const { offlineHostedAgents } = await import("./manager-unit-offline.js");
        const rows = await offlineHostedAgents(paths, home);
        if (rows.some(row => row.state !== "read")) return undefined;
        const names = rows.flatMap(row => row.state === "read" ? row.agents.filter(agent => agent.state === "running").map(agent => agent.name) : []);
        // That this home has no agent says nothing about a service that it doesn't know, or that runs and doesn't answer here.
        if (names.length) return names;
        const { recordedServiceEnded } = await import("./service-stop.js");
        return error.code === "NOT_RUNNING" && await recordedServiceEnded(paths, home) ? names : undefined;
      } catch { return undefined; }
    }
    return undefined;
  }
  if (!reply.ok) return undefined;
  const names: string[] = [];
  for (const manager of reply.result.managers ?? []) if (manager.state === "starting") names.push(`Manager for ${manager.space}`);
  for (const inventory of reply.result.agents ?? []) {
    if (inventory.state !== "read") return undefined;
    for (const agent of inventory.agents) if (agent.state === "running") names.push(agent.name);
  }
  return names;
}

/** Turn off automatic start and stop the recorded service. Files, sign-in and spaces stay. */
async function stop(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values);
  const values = args.values as { "dry-run"?: boolean; yes?: boolean };
  const { paths, home } = resolveTarget(args);
  const { plan } = serviceToStop(paths, home, true);
  if (values["dry-run"] === true) {
    writeResult(presentation, { command: "daemon stop", target: { unit: plan.unit }, result: { ...plan, state: "would-stop" } }, () => ({ sections: [
      { title: "Would stop", blocks: [
        { kind: "fields", rows: [["Service", plan.unit], ["Path", plan.unitPath]] },
        { kind: "lines", lines: [{ text: "Nothing was stopped. The service, its sign-in and its spaces would stay in place.", tone: "hint" }] },
      ] },
    ] }));
    return;
  }
  // What will stop is shown when it can be read. A list that cannot be read never keeps the service running.
  const shown = await runningAgentNames(paths, home);
  const agents = shown === undefined ? "Cotal could not read which agents are running; any that are stop with the background service."
    : shown.length ? `Stopping the background service also stops these: ${shown.join(", ")}.` : undefined;
  if (values.yes !== true && (!process.stdout.isTTY || !process.stdin.isTTY))
    throw new CommandFailure("refused", "USAGE_INVALID", `There is no terminal to ask.${agents ? ` ${agents}` : ""} Confirm with --yes; nothing was stopped`);
  if (agents && values.yes !== true) {
    const { createInterface } = await import("node:readline/promises");
    const io = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await io.question(`${agents} Stop it? [y/N] `)).trim().toLowerCase();
    io.close();
    if (answer !== "y" && answer !== "yes") {
      writeResult(presentation, { command: "daemon stop", target: { unit: plan.unit }, result: { state: "not-stopped", agents: shown ?? null } }, () => ({ sections: [
        { title: "Not stopped", blocks: [{ kind: "lines", lines: [{ text: "Nothing was stopped.", tone: "hint" }] }] },
      ] }));
      return;
    }
  }
  if (values.yes === true && agents) process.stderr.write(shown ? `Stopping these: ${shown.join(", ")}.\n` : `${agents}\n`);
  const { autostart, unconfirmed, ...stopped } = await stopInstalled(paths, home);
  const left = [
    ...(autostart === "off" ? [] : [{ text: `${autostart === "on" ? "Automatic start could not be turned off" : "Cotal could not confirm that automatic start is off"}, so the service may start again by itself.`, tone: "waiting" as const }]),
    ...(unconfirmed.length ? [{ text: `Cotal could not confirm that the agents in these spaces stopped, so they may still be running: ${unconfirmed.join(", ")}.`, tone: "waiting" as const }] : []),
  ];
  writeResult(presentation, { command: "daemon stop", target: { unit: stopped.unit }, result: { ...stopped, state: "stopped", agents: shown ?? null, autostart, unconfirmed } }, () => ({ sections: [
    { title: "Stopped", blocks: [
      { kind: "fields", rows: [["Service", stopped.unit]] },
      { kind: "lines", lines: [...left, { text: `The background service is stopped. Start it again with ${codeSpan(daemonCommandCopy("start", home))}. Nothing was removed.`, tone: "hint" }] },
    ] },
  ] }));
}

async function status(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values);
  const space = (args.values as { space?: string }).space;
  if (space !== undefined && !isDaemonSpaceName(space)) throw new CommandFailure("refused", "USAGE_INVALID", "space must be 1-64 characters of [A-Za-z0-9_-]", { native: { code: "BAD_FIELD" } });
  const { paths, home } = resolveTarget(args);
  let reply;
  try {
    await repairMissingInstalledProgram(paths, home);
    reply = await queryDaemon({ paths, peerUid, peerPid });
  } catch (e) {
    const refusal = otherRuntimeRefusal(e, paths, home);
    if (refusal !== e) throw asFailure(refusal, home);
    if (process.platform === "linux" && e instanceof EndpointRefusal && e.code === "NOT_RUNNING") {
      throw stoppedLinuxDaemonFailure(e, paths, home);
    }
    if (process.platform === "linux" && daemonConnectionLost(e)) {
      const failure = stoppedLinuxDaemonFailure(new EndpointRefusal("NOT_RUNNING", "the daemon stopped answering"), paths, home);
      if (failure.native?.code === "WORKER_LAUNCH_FAILED") throw failure;
    }
    if (process.platform === "win32" && e instanceof EndpointRefusal && e.code === "NOT_RUNNING") {
      const receipt = readReceipt(paths);
      const recorded = receipt?.mechanism === "scheduled-task" && receipt.daemonHome === home;
      if (recorded && personStopped(paths)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "You stopped the background service. It stays installed.", {
        remedy: `start it again with ${codeSpan(daemonCommandCopy("start", home))}`,
        native: { code: e.code },
      });
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", e.message, {
        remedy: recorded
          ? `start the recorded service with ${windowsDaemonRemedy("start", home)}. Read ${nativeDaemonLog(paths.state)} for its last launch output. If no log was created, inspect the task's state and last result in Task Scheduler`
          : `no scheduled task installation is recorded for this daemon. To start it, ${windowsDaemonFirstStart(home)}`,
        native: { code: e.code },
      });
    }
    if (process.platform === "darwin" && e instanceof EndpointRefusal && e.code === "NOT_RUNNING") throw stoppedMacDaemonFailure(e, paths, home);
    throw asFailure(e, home);
  }
  if (!reply.ok) {
    recordOperationContext({ target: null });
    const { code, file, message, remedy } = reply.error;
    if (process.platform === "linux" && code === "DEPENDENCY_UNAVAILABLE" && message === "the daemon worker is changing or unavailable; the request was not started") {
      const failure = stoppedLinuxDaemonFailure(new EndpointRefusal("NOT_RUNNING", message), paths, home);
      if (failure.native?.code === "WORKER_LAUNCH_FAILED") throw failure;
    }
    if (code === "DEPENDENCY_UNAVAILABLE" && typeof file === "string" && file.length > 0) {
      throw new CommandFailure("refused", code, message, { target: { file }, remedy, native: { code: "UNAVAILABLE" } });
    }
    throw new CommandFailure("failed", "OPERATION_FAILED", typeof message === "string" && message.trim()
      ? `The background service could not complete the status request: ${message}`
      : "The background service did not answer the status request.");
  }
  let result = reply.result;
  if (space !== undefined) {
    const managers = result.managers ?? [];
    const manager = managers.find(row => row.space === space);
    if (!manager) throw unhostedManagerStatusRefusal(space, managers.map(row => row.space), home, result.account);
    result = { ...result, agents: result.agents?.filter(row => row.space === space), managers: [manager] };
  }
  const warning = linuxAutostartWarning(paths, home);
  const receipt = process.platform === "linux" && result.hostedHandoff ? readReceipt(paths) : undefined;
  const recovery = receipt && readWorkerStartup(paths, receipt);
  const recovered = recovery?.state === "recovered" ? `The background service started its worker after an earlier launch failure: ${recovery.reason}.` : undefined;
  const heldAgents = await heldAgentsForDisplay(home);
  const serviceNode = recordedServiceNode(paths);
  const automaticUpdate = result.update && result.update.channel !== "desktop" && readAutomaticUpdateNotice(result.update.current, result.update.latest, result.update.automatic, home, result.update.nextAttempt !== undefined);
  writeResult(presentation, { command: "daemon status", target: space ? { space } : null, result: { ...result, heldAgents, ...(serviceNode ? { serviceNode } : {}), ...(automaticUpdate ? { automaticUpdate } : {}) }, ...(warning ? { warnings: [{ code: "TARGET_UNAVAILABLE", target: null, message: warning }] } : {}) }, s => {
    const view = statusView(s, home);
    return recovered ? { ...view, sections: [...view.sections, { title: "Service recovery", blocks: [{ kind: "lines", lines: [recovered] }] }] } : view;
  });
}

/** Select the provider before approval or native setup effects. */
async function daemonAccountChoice(args: ParsedArgs) {
  if (args.values.cloud && args.values.idp !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "--cloud and --idp cannot be combined");
  const idp = args.values.idp;
  if (typeof idp === "string" && isDiscoveryName(idp)) {
    const discoveryPins = await resolveDiscoveryLogin(idp);
    return { url: discoveryPins.url, discoveryPins };
  }
  if (typeof idp === "string") {
    try { return { url: normalizeIdpUrl(cloudAuthUrl(idp)) }; }
    catch { throw new CommandFailure("refused", "USAGE_INVALID", "use an HTTPS provider auth URL, or an HTTP loopback IP URL, without embedded credentials, a query or a fragment"); }
  }
  return chooseAccountChoice({ ...args, positionals: [] }, "login");
}

/** Sign in through the daemon, which retains the session. Cancellation waits for its answer. */
async function login(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values);
  const values = args.values as { idp?: string; "client-id"?: string };
  const chosen = await daemonAccountChoice(args);
  if (chosen === undefined) return;
  const idp = normalizeIdpUrl(chosen.url);
  recordOperationContext({ target: { idp } });
  if (values["client-id"] !== undefined && !values["client-id"].trim()) throw new CommandFailure("refused", "USAGE_INVALID", "--client-id cannot be empty");
  const { paths } = resolveTarget(args);
  let reply;
  try {
    reply = await loginFromCli({
      paths, peerUid, peerPid, idp, discoveryPins: chosen.discoveryPins,
      ...(values["client-id"] !== undefined ? { clientId: values["client-id"] } : {}),
      onPrompt: (p) => {
        process.stderr.write(`${renderReport({ sections: [{ title: "Approve sign-in", blocks: [
          { kind: "fields", rows: [["Provider", idp], ["Open", p.verificationUriComplete], ["Or open", p.verificationUri], ["Approval code", p.userCode], ["Expires", p.expiresAt]] },
          { kind: "lines", lines: [{ text: "Waiting for the provider's approval. The daemon keeps the session. Ctrl-C cancels this sign-in on this machine. Do not share the approval link or code.", tone: "hint" }] },
        ] }] }, presentation === "plain" ? "plain" : "rich", process.stderr)}\n`);
        openLoginBrowser(p.verificationUriComplete, args.values);
      },
    });
  } catch (e) {
    throw asFailure(e);
  }
  if (!reply.ok) {
    if (reply.code === "LOGIN_IN_PROGRESS") throw new CommandFailure("refused", "CONFLICT", reply.message, { native: { code: reply.code } });
    throw new CommandFailure("failed", "OPERATION_FAILED", `the daemon refused the sign-in: ${reply.code} ${reply.message}`, { native: { code: reply.code } });
  }
  const r = reply.result;
  if (r.outcome === "failed") throw loginFailure(r);
  // The switch is done; a credential file it could not delete leaves the run partial.
  const partial = r.credentialsKept?.length ? keptCatalogCredentials(r.credentialsKept) : undefined;
  writeResult(presentation, { command: "daemon login", target: { idp }, result: { attempt: reply.attempt, ...r }, ...(partial ? { partial } : {}) }, () => ({ sections: [
    { title: "Signed in", blocks: [{ kind: "fields", rows: [["Account", r.label || r.sub], ["Subject", r.sub], ["Provider", r.idp]] }, { kind: "lines", lines: [...(r.previousSub ? [`Replaced account: ${r.previousSub}`] : []), { text: "The daemon holds this session in the machine's Cotal home. No session token is printed. Each space's grants decide access separately.", tone: "hint" }] }] },
    ...(r.mcpNotice ? [{ title: "MCP servers from Cloud", blocks: [{ kind: "lines" as const, lines: [r.mcpNotice] }] }] : []),
  ] }));
}

function requiredSpace(args: ParsedArgs, op: string): string {
  const space = args.values.space;
  if (typeof space !== "string" || !space) throw new CommandFailure("refused", "USAGE_INVALID", `cotal daemon ${op} needs --space <s>`);
  if (!isDaemonSpaceName(space)) throw new CommandFailure("refused", "USAGE_INVALID", "space must be 1-64 characters of [A-Za-z0-9_-]", { native: { code: "BAD_FIELD" } });
  return space;
}

/** Ask the running daemon whether it could register with a space. The daemon reads the space's
 *  public account identity and nothing else; no registration, credential or authority results. */
async function connectCheckCommand(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values);
  const space = requiredSpace(args, "connect-check");
  const { paths, home } = resolveTarget(args);
  let reply;
  try {
    reply = await connectCheckViaDaemon({ paths, peerUid, peerPid, space });
  } catch (e) {
    throw asFailure(otherRuntimeRefusal(e, paths, home), home);
  }
  if (!reply.ok) throw new CommandFailure("refused", "USAGE_INVALID", `the daemon refused the connect check: ${reply.code} ${reply.message}`, { native: { code: reply.code } });
  const r: ConnectCheckResult = reply.result;
  const native = { native: { code: r.outcome.toUpperCase().replaceAll("-", "_") }, ...("remedy" in r ? { remedy: r.remedy } : {}) };
  if (r.outcome === "not-registered") throw new CommandFailure("refused", "TARGET_NOT_FOUND", r.message, native);
  if (r.outcome === "not-user-auth" || r.outcome === "unsupported-by-space") throw new CommandFailure("refused", "UNSUPPORTED", r.message, native);
  if (r.outcome === "not-signed-in") throw new CommandFailure("refused", "AUTH_REQUIRED", r.message, native);
  if (r.outcome === "credential-expired") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", r.message, native);
  if (r.outcome === "unreachable") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", r.message, native);
  if (r.outcome === "account-mismatch" || r.outcome === "local-state-error") throw new CommandFailure("refused", "CONFLICT", r.message, native);
  if (r.outcome !== "ready-to-register") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", r.message, native);
  writeResult(presentation, { command: "daemon connect-check", target: { space }, result: r }, () => ({ sections: [
    { title: "Ready to register", blocks: [
      { kind: "fields", rows: [["Space", r.space], ["Service", r.endpoint], ["Instance", r.instanceId], ["Account", r.accountPublicKey]] },
      { kind: "lines", lines: [{ text: "Nothing was registered. The space owner must approve this daemon before it can connect.", tone: "hint" }] },
    ] },
  ] }));
}

/** Ask the running daemon to submit its own service registration for a space. The space owner's
 *  approval and the operator's name binding happen elsewhere; this never activates or serves. */
async function registerCommand(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values);
  const space = requiredSpace(args, "register");
  const { paths, home } = resolveTarget(args);
  let reply;
  try {
    reply = await registerViaDaemon({ paths, peerUid, peerPid, space });
  } catch (e) {
    throw asFailure(otherRuntimeRefusal(e, paths, home), home);
  }
  if (!reply.ok) throw new CommandFailure("refused", "USAGE_INVALID", `the daemon refused the registration request: ${reply.code} ${reply.message}`, { native: { code: reply.code } });
  const r: RegisterResult = reply.result;
  const native = { native: { code: (r.outcome === "refused" && "reason" in r ? r.reason : r.outcome).toUpperCase().replaceAll("-", "_") }, ...("remedy" in r ? { remedy: r.remedy } : {}) };
  if (r.outcome === "not-registered") throw new CommandFailure("refused", "TARGET_NOT_FOUND", r.message, native);
  if (r.outcome === "not-user-auth" || r.outcome === "unsupported-by-space") throw new CommandFailure("refused", "UNSUPPORTED", r.message, native);
  if (r.outcome === "not-signed-in") throw new CommandFailure("refused", "AUTH_REQUIRED", r.message, native);
  if (r.outcome === "credential-expired") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", r.message, native);
  if (r.outcome === "unreachable") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", r.message, native);
  if (r.outcome === "account-mismatch" || r.outcome === "conflict" || r.outcome === "local-state-error") throw new CommandFailure("refused", "CONFLICT", r.message, native);
  // Only a refusal carrying the space's stock reason is a denial; one without is the daemon's own failure.
  if (r.outcome === "refused") throw new CommandFailure("refused", "reason" in r ? "PERMISSION_DENIED" : "DEPENDENCY_UNAVAILABLE", r.message, native);
  if (r.outcome !== "approval-required" && r.outcome !== "pending" && r.outcome !== "registered") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", r.message, native);
  const title = r.outcome === "approval-required" ? "Waiting for the space owner" : r.outcome === "pending" ? "Registration in progress" : "Registered, not connected";
  writeResult(presentation, { command: "daemon register", target: { space }, result: r }, () => ({ sections: [
    { title, blocks: [
      { kind: "fields", rows: [["Space", r.space], ["Service", r.endpoint], ["Instance", r.instanceId], ["Request", r.requestId]] },
      { kind: "lines", lines: [{ text: r.message, tone: "hint" }] },
    ] },
  ] }));
}

function disconnectAgentList(review: ServiceDisconnectReview): string {
  const space = oneLine(review.space);
  if (review.agents === null) return `Cotal couldn't list the running agents in ${space}. Removing this space may stop agents there.`;
  if (!review.agents.length) return `No running agents in ${space} will stop.`;
  return `Removing ${space} will stop these agents:\n${review.agents.map(agent => `  ${oneLine(agent.name)} (${oneLine(agent.application)})`).join("\n")}`;
}

async function disconnectCommandRequest(args: ParsedArgs, space: string, paths: DaemonPaths, home: string | undefined) {
  const target = { paths, peerUid, peerPid, space };
  const unavailable = (code: string, message: string): never => {
    const older = code === "UNKNOWN_OP" || code === "UNKNOWN_FIELD";
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", older ? DISCONNECT_REVIEW_OLD_SERVICE : message, {
      target: { space }, native: { code }, ...(older ? { remedy: `run ${codeSpan(daemonCommandCopy("stop", home))}, then ${codeSpan(daemonCommandCopy("start", home))}, then remove this space again` } : {}),
    });
  };
  const review = await serviceViaDaemon({ ...target, op: "service-disconnect-review" });
  if (!review.ok) return unavailable(review.code, review.message);
  const { agents } = review.result;
  const presentation = presentationOf(args.values);
  const flagged = args.values["stop-agents"] === true;
  if (flagged || agents?.length !== 0) {
    const list = disconnectAgentList(review.result);
    if (flagged) (presentation === "json" ? console.error : console.log)(list);
    else {
      const again = daemonCommandCopy("service-disconnect", home, [["--space", space], "--stop-agents"]);
      if (!process.stdin.isTTY || !process.stdout.isTTY || inputDisabledByFlag() || process.env.COTAL_NO_PROMPT === "1") {
        throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${list}\nNothing was stopped or removed.`, {
          target: { space }, native: { code: "REVIEW_REQUIRED" }, remedy: `run ${codeSpan(again)} to show the list and remove the space`,
        });
      }
      console.log(list);
      const { createInterface } = await import("node:readline/promises");
      const io = createInterface({ input: process.stdin, output: process.stdout });
      let answer: string | symbol;
      try { answer = await untilInputEnds(signal => io.question("Remove this space? [y/N] ", { signal }).catch(error => { if (!signal.aborted) throw error; return ""; })); }
      finally { io.close(); }
      if (typeof answer !== "string" || !["y", "yes"].includes(answer.trim().toLowerCase())) {
        writeResult(presentation, { command: "daemon service-disconnect", target: { space }, result: { state: "not-disconnected" }, noOp: true }, () => ({ sections: [{ title: "Nothing was stopped or removed", blocks: [] }] }));
        return;
      }
    }
  }
  const reply = await serviceViaDaemon({ ...target, op: "service-disconnect", reviewed: { agents: agents?.map(agent => agent.id) ?? null } });
  if (!reply.ok) {
    if (reply.code !== "REVIEW_REQUIRED") return unavailable(reply.code, reply.message);
    const fresh = reply.review;
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", [reply.message, ...(fresh ? [disconnectAgentList(fresh)] : []), "Run it again to review the current list."].join("\n"), {
      target: { space }, native: { code: reply.code, ...(fresh ? { detail: { review: fresh } } : {}) },
    });
  }
  return reply;
}

/** Connect, disconnect or read the daemon's own service connection to a space. Only `connected` (and
 *  `disconnected` for a disconnect) exits 0; every other state is a refusal naming why. */
async function serviceCommand(args: ParsedArgs, op: "service-connect" | "service-disconnect" | "service-status"): Promise<void> {
  const presentation = presentationOf(args.values);
  const space = requiredSpace(args, op);
  const { paths, home } = resolveTarget(args);
  let reply;
  try {
    reply = op === "service-disconnect" ? await disconnectCommandRequest(args, space, paths, home) : await serviceViaDaemon({ paths, peerUid, peerPid, space, op });
  } catch (e) {
    throw asFailure(otherRuntimeRefusal(e, paths, home), home);
  }
  if (!reply) return;
  if (!reply.ok) throw new CommandFailure("refused", "USAGE_INVALID", `the daemon refused the service request: ${reply.code} ${reply.message}`, { native: { code: reply.code } });
  const r: ServiceConnectionResult = reply.result;
  // service-status judges a hosted Manager by the Manager; its refusal names what the Manager lacks.
  const manager = op === "service-status" && r.manager && r.manager.state !== "stopped" ? r.manager : undefined;
  const nativeCode = manager?.connection ? (manager.connection.state === "offline" ? "OFFLINE" : "SPACE_UNREACHABLE")
    : manager ? `MANAGER_${manager.state}` : r.state === "ended" && r.reason ? r.reason : r.state;
  const native = { native: { code: nativeCode.toUpperCase().replaceAll("-", "_") } };
  const ok = manager
    ? manager.state === "answering" && !manager.connection
    : r.state === "connected" || (op === "service-disconnect" && r.state === "disconnected");
  if (!ok) {
    const code = r.state === "not-requested" || r.state === "not-registered" ? "TARGET_NOT_FOUND"
      : r.state === "unsupported" ? "UNSUPPORTED"
      : r.state === "not-signed-in" ? "AUTH_REQUIRED"
      : r.state === "refused" || r.state === "ended" || r.state === "credential-not-yet-valid" ? "PERMISSION_DENIED"
      : r.state === "account-mismatch" || r.state === "conflict" || r.state === "local-state-error" ? "CONFLICT"
      : r.state === "approval-pending" || r.state === "registering" || r.state === "connecting" || r.state === "credential-expired" ? "LIFECYCLE_BLOCKED"
      : r.state === "disconnected" ? "TARGET_UNAVAILABLE"
      : "DEPENDENCY_UNAVAILABLE";
    const remedy = r.state === "not-registered" && !r.manager ? missingSpaceRemedy(home, presentation) : r.remedy ?? r.manager?.next;
    const managerDetail = r.manager
      ? `; Manager ${r.manager.state}${r.manager.reason && r.manager.reason !== r.message ? `: ${r.manager.reason}` : ""}${r.manager.connection ? `; connection ${r.manager.connection.state}: ${r.manager.connection.reason}` : ""}`
      : "";
    throw new CommandFailure("refused", code, `${r.message}${managerDetail}`, { ...native, ...(remedy ? { remedy } : {}) });
  }
  writeResult(presentation, { command: `daemon ${op}`, target: { space }, result: r }, () => ({ sections: [
    { title: "Machine service and Manager", blocks: [
      { kind: "fields", rows: [["Space", r.space], ["Machine service", r.state], ...(r.instanceId ? [["Instance", r.instanceId] as [string, string]] : []), ...(r.manager ? [["Manager", r.manager.state], ...(r.manager.connection ? [["Connection", `${r.manager.connection.state}: ${r.manager.connection.reason}`]] : []), ["Manager instance", r.manager.instanceId ?? "none"], ...(r.manager.reason ? [["Refusal", r.manager.reason]] : []), ...(r.manager.next ? [["Next", r.manager.next]] : [])] as [string, string][] : [])] },
      { kind: "lines", lines: [{ text: r.message, tone: "hint" }] },
    ] },
  ] }));
}

/** Install or remove the daemon's platform user service. Both forms report the exact unit. */
async function unitCommand(args: ParsedArgs, op: "install" | "uninstall"): Promise<void> {
  const presentation = presentationOf(args.values);
  const values = args.values as { "dry-run"?: boolean; yes?: boolean; "daemon-home"?: string };
  if (op === "install" && (values["daemon-home"] === undefined || isAbsolute(values["daemon-home"]))) {
    const requirement = daemonServiceRequirement(values["daemon-home"]);
    if (requirement) throw requirement;
    if (values["daemon-home"] === undefined) {
      const mismatch = serviceHomeMismatch(process.env);
      if (mismatch) throw mismatch;
    }
  }
  const { paths, home } = resolveTarget(args, op);
  if (op === "install") {
    // Both paths snapshot the home before reading its contents. A real install compares it again after resuming any prior change.
    const early = process.platform === "linux" ? refuseHome(paths.state, snapshotHome(paths.state)) : undefined;
    const dry = values["dry-run"] === true;
    if (!dry && await repairMissingInstalledProgram(paths, home)) {
      const result = { ...planUninstall(paths, home), state: "repaired" };
      writeResult(presentation, { command: "daemon install", target: { unit: result.unit }, result }, () => ({ sections: [
        { title: "Repaired", blocks: [{ kind: "lines", lines: ["The recorded service's missing program was replaced with this Cotal installation. An operator-disabled service remains stopped."] }] },
      ] }));
      return;
    }
    const r = dry ? { ...planInstallFrom(paths, home, early), state: "would-install" as const } : await applyInstall(paths, home, undefined, early);
    const warning = dry ? undefined : linuxAutostartWarning(paths, home);
    const autostart = warning === null ? linuxAutostartUnverified(r.unit, r.user) : warning;
    const linger = warning === null ? "could not be verified" : r.lingerAlready ? "already enabled" : dry ? "would be enabled" : ("lingerEnabled" in r && r.lingerEnabled) ? "enabled by this install" : "not enabled";
    const target = { unit: r.unit };
    writeResult(presentation, { command: "daemon install", target, result: r, ...(autostart && presentation === "json" ? { warnings: [{ code: "TARGET_UNAVAILABLE", target, message: autostart }] } : {}) }, () => ({ sections: [
      { title: !dry && r.recovered ? "Service record restored" : autostart ? "Service recorded" : r.alreadyInstalled ? "Already installed" : dry ? "Would install" : "Installed", blocks: [
        { kind: "fields", rows: [["Unit", r.unit], ["Path", r.unitPath], ["Digest", r.sha256], ["User", r.user], ...(r.mechanism === "systemd-user" ? [["Linger", linger] as [string, string]] : []), ["Restart", r.restart], [autostart ? "Configured target" : "Started by", r.wantedBy], ...(r.daemonHome ? [["Daemon home", r.daemonHome] as [string, string]] : [])] },
        { kind: "lines", lines: [{ text: dry
          ? "Nothing was written, enabled or started."
          : r.recovered ? `No service was started or stopped.${autostart ? ` ${autostart}` : ""}`
          : autostart ?? `${r.mechanism === "systemd-user" ? "It starts at login, restarts on its own, and keeps running after you log out." : "It starts at login and recovers after an exit while you are signed in."} Read it with ${codeSpan(daemonCommandCopy("status", home))}, and remove it with ${codeSpan(daemonCommandCopy("uninstall", home))}.`, tone: "hint" }] },
      ] },
    ] }));
    return;
  }
  const dry = values["dry-run"] === true;
  if (!dry && values.yes !== true && !process.stdout.isTTY) throw new CommandFailure("refused", "USAGE_INVALID", "cotal daemon uninstall needs --yes outside a terminal; nothing was removed");
  const leftover = await uninstallLeftover(paths, home, dry);
  const plan = leftover ? undefined : planUninstallCommand(paths, home);
  const r = leftover ?? (dry ? { ...plan!, state: "would-remove" as const } : await applyUninstall(paths, home).catch((error: unknown) => {
    if (!isDaemonConnectBusy(error, paths.socket)) throw error;
    const status = codeSpan(daemonCommandCopy("status", home));
    const retry = codeSpan(daemonCommandCopy("uninstall", home, values.yes ? ["--yes"] : []));
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the local daemon endpoint is busy; uninstall was not confirmed", {
      remedy: `check ${status} and the native service, then retry ${retry} if the service is still installed`,
    });
  }));
  if (!dry) forgetHostedManagerIntents(home ?? homeCotalDir());
  writeResult(presentation, { command: "daemon uninstall", target: { unit: r.unit }, result: r }, () => ({ sections: [
    { title: dry ? "Would remove" : "Removed", blocks: [
      { kind: "fields", rows: [["Unit", r.unit], ["Path", r.unitPath], ["Installed", "installedAt" in r ? r.installedAt : "not recorded"]] },
      { kind: "lines", lines: [{ text: dry
        ? "Nothing was stopped, disabled or removed."
        : r.mechanism === "systemd-user" ? "The daemon is stopped and will not start at login. Linger is left enabled, because other user services may rely on it." : "The owned daemon job is stopped and will not start at login. Other user services were not changed.", tone: "hint" },
        ...("removedServiceRecords" in r && r.removedServiceRecords ? [{ text: `Removed local service credentials and identity records: ${r.removedServiceRecords.length ? r.removedServiceRecords.join(", ") : "none remained"}. Remote records may remain; remove the computer in the dashboard to revoke its authority.`, tone: "hint" as const }] : [])] },
    ] },
  ] }));
}

const waitingNext = (home: string | undefined): string => `Run ${codeSpan(daemonCommandCopy("status", home))}; when every space answers, run ${codeSpan(daemonCommandCopy("repair", home))} again.`;

/** What was found and what to run about it, which stands on lines of its own there. Such a line is a command to copy, so it is never
 *  wrapped or respelled. */
const foundRows = (rows: readonly (readonly [string, string])[]) => {
  const commands = rows.flatMap(([, text]) => text.split("\n").slice(1));
  return [{ kind: "fields" as const, rows: rows.map(([name, text]): [string, string] => [name, text.split("\n")[0]!]) },
    ...(commands.length ? [{ kind: "lines" as const, lines: commands.map(text => ({ text, tone: "command" as const })) }] : [])];
};

/** `cotal daemon repair`: show what Repair would fix, or run that exact plan with --apply. */
async function repairCommand(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values);
  const values = args.values as { apply?: string; yes?: boolean };
  const { paths, home } = resolveTarget(args);
  const opts = { paths, daemonHome: home, version: binVersion(), peerUid, peerPid, report: (line: string) => { if (presentation !== "json") process.stderr.write(`${line}\n`); } };
  if (values.apply === undefined) {
    const plan = await planRepair(opts);
    writeResult(presentation, { command: "daemon repair", target: null, result: plan }, () => ({ sections: [
      { title: "Repair", blocks: foundRows(plan.steps.map(step => [step.step, step.outcome === "fix" ? [step.found, step.change, ...(step.access ? [fileAccessChangeCopy(step.access)] : [])].join(" ") : step.found])) },
      ...(() => {
        const next = [
          ...(plan.steps.some(step => step.outcome === "fix") ? [`Run ${codeSpan(daemonCommandCopy("repair", home, [["--apply", plan.digest], ...(plan.steps.some(step => step.consent) ? ["--yes" as const] : [])]))} to fix this.`] : []),
          ...(waitsOnManagers(plan.steps) ? [waitingNext(home)] : []),
        ];
        return next.length ? [{ title: "Next", blocks: [{ kind: "lines" as const, lines: next }] }] : [];
      })(),
    ] }));
    return;
  }
  if (!/^[0-9a-f]{64}$/.test(values.apply)) throw new CommandFailure("refused", "USAGE_INVALID", "--apply needs the 64-character plan digest that `cotal daemon repair` printed");
  const result = await applyRepair({ ...opts, digest: values.apply, consent: values.yes === true ? [...REPAIR_CONSENTS] : [], throwOnFailure: true });
  writeResult(presentation, { command: "daemon repair", target: null, result }, () => ({ sections: [
    { title: result.repaired ? "Repaired" : "Repaired in part", blocks: foundRows(result.steps.map(step => [step.step, step.changed ?? step.found])) },
    ...(result.waiting ? [{ title: "Next", blocks: [{ kind: "lines" as const, lines: [waitingNext(home)] }] }] : []),
  ] }));
}

function setupAutostartWarnings(paths: DaemonPaths, home: string | undefined, unit: string | undefined, target: unknown) {
  if (!unit) return [];
  const warning = linuxAutostartWarning(paths, home, unit);
  const message = warning === null ? linuxAutostartUnverified(unit) : warning;
  return message ? [{ code: "TARGET_UNAVAILABLE", target, message }] : [];
}

/** Connect a headless machine with one command: install, sign in, register, connect. */
async function setupCommand(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values);
  const values = args.values as { space?: string; idp?: string; "client-id"?: string; wait?: string; "no-manager"?: boolean; "daemon-home"?: string };
  const space = values.space;
  if (!space && (values["no-manager"] || values.wait !== undefined)) throw new CommandFailure("refused", "USAGE_INVALID", "--no-manager and --wait require --space <s>");
  if (space && !SPACE_PATTERN.test(space)) throw new CommandFailure("refused", "USAGE_INVALID", "space must be 1-64 characters of [A-Za-z0-9_-]", { native: { code: "BAD_FIELD" } });
  if (args.values.cloud && values.idp !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "--cloud and --idp cannot be combined");
  if (values["client-id"] !== undefined && !values["client-id"].trim()) throw new CommandFailure("refused", "USAGE_INVALID", "--client-id cannot be empty");
  const waitSeconds = values.wait === undefined ? 900 : Number(values.wait);
  if (values.wait?.trim() === "" || !Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 86400) throw new CommandFailure("refused", "USAGE_INVALID", "--wait takes whole seconds from 0 to 86400", { remedy: "omit --wait to set up a Manager, or use --no-manager with --wait <seconds> to wait for machine approval" });
  if (values.wait !== undefined && values["no-manager"] !== true) throw new CommandFailure("refused", "USAGE_INVALID", "--wait requires --no-manager; Manager setup never waits for machine approval");
  if (values["daemon-home"] === undefined || isAbsolute(values["daemon-home"])) {
    const requirement = daemonServiceRequirement(values["daemon-home"]);
    if (requirement) throw requirement;
    if (values["daemon-home"] === undefined) {
      const mismatch = serviceHomeMismatch(process.env);
      if (mismatch) throw mismatch;
    }
  }
  let choice = values.idp !== undefined || args.values.cloud === true ? await daemonAccountChoice(args) : undefined;
  let idp = choice?.url;
  const { paths, home } = resolveTarget(args);
  await resumeInterruptedServiceChange(paths, home);
  let newSignIn = values.idp !== undefined || args.values.cloud === true;
  let resumeAccountInstall = false;
  if (!space && !idp && installedUnitForSetup(paths, home) === undefined) {
    choice = await daemonAccountChoice(args);
    idp = choice?.url;
    if (idp === undefined) return;
    newSignIn = true;
  }
  const plain = presentation === "plain";
  // Progress goes to stderr so a --json caller still reads one document on stdout.
  const report = (line: string) => { process.stderr.write(`${line}\n`); };
  if (!space) {
    if (!idp) {
      let discovery;
      try { discovery = await exchangeDesktopRequest({ paths, peerUid, peerPid }, { op: "spaces", refresh: true }); }
      catch (error) {
        if (process.platform === "linux" && error instanceof EndpointRefusal && error.code === "NOT_RUNNING" && readReceipt(paths)) {
          const providers = listSavedSetupAccounts(home ?? homeCotalDir());
          if (providers.length === 1) {
            idp = providers[0]!.idp;
            resumeAccountInstall = true;
          }
        }
        if (!idp) {
          const remedy = linuxAutostartWarning(paths, home);
          throw new CommandFailure("refused", "AUTH_REQUIRED", `The daemon cannot report its sign-in; ${CHOOSE_ACCOUNT}`, remedy ? { remedy } : undefined);
        }
      }
      if (discovery) {
        if (!discovery.ok || "event" in discovery || !("signedInProviders" in discovery.result)) throw new CommandFailure("refused", "AUTH_REQUIRED", `The daemon cannot report its sign-in; ${CHOOSE_ACCOUNT}`);
        const providers = discovery.result.signedInProviders ?? [];
        if (!providers.length) throw new CommandFailure("refused", "AUTH_REQUIRED", `The daemon is not signed in; ${CHOOSE_ACCOUNT}`);
        if (providers.length !== 1) throw new CommandFailure("refused", "USAGE_INVALID", `The daemon is signed in to several providers (${providers.join(", ")}); pass --idp <url> to choose one`);
        idp = providers[0]!;
      }
    }
    const r = await runAccountSetup({ paths, daemonHome: home, peerUid, peerPid, report, version: binVersion(), idp: idp!, discoveryPins: choice?.discoveryPins, existingSignInOnly: !newSignIn, resumeAccountInstall,
      ...(values["client-id"] !== undefined ? { clientId: values["client-id"] } : {}),
      onPrompt: p => { process.stderr.write(`Approve this machine\nOpen: ${p.verificationUriComplete}\nApproval code: ${p.userCode}\n`); openLoginBrowser(p.verificationUriComplete, args.values); },
    });
    const { spacesPending, ...result } = r;
    const guidance = result.spaces.length || spacesPending ? undefined : {
      message: "No space uses this computer yet, so no agents can be launched on it until you connect a space.",
      next: { command: daemonCommandCopy("setup", home, [["--space", "<space>"], ["--idp", idp!]]), description: "Replace <space> with your space's name to connect it to this computer." },
      dashboard: isCotalCloudIdp(idp!)
        ? "Or open the Machines page in the Cotal Cloud dashboard, find this computer under Account computers, and turn on a space."
        : "You can also choose spaces for this computer in your provider's dashboard.",
    };
    const message = spacesPending ? "The account has not confirmed which spaces use this computer since the service restarted." : guidance?.message;
    const target = { idp: idp! };
    writeResult(presentation, { command: "daemon setup", target, result: { ...result, ...guidance, ...(message ? { message } : {}) }, warnings: setupAutostartWarnings(paths, home, result.unit, target) }, () => ({ sections: [
      { title: "Connected to your account", blocks: [{ kind: "fields", rows: [["Account", result.label || "Signed in"], ["Computer", result.computer]] },
        { kind: "lines", lines: [message ?? `Spaces using this computer: ${result.spaces.join(", ")}`] }] },
      ...(guidance ? [{ title: "Next", blocks: [{ kind: "commands" as const, items: [guidance.next] }, { kind: "lines" as const, lines: [guidance.dashboard] }] }] : []),
    ] }));
    return;
  }
  let r;
  try {
    r = await runSetup({
      paths, daemonHome: home, space, peerUid, peerPid, waitSeconds, report, version: binVersion(), noManager: values["no-manager"] === true,
      ...(idp !== undefined ? { idp } : {}),
      discoveryPins: choice?.discoveryPins,
      ...(values["client-id"] !== undefined ? { clientId: values["client-id"] } : {}),
      onPrompt: (p) => {
        process.stderr.write(`${renderReport({ sections: [{ title: "Approve this machine", blocks: [
          { kind: "fields", rows: [["Provider", idp!], ["Open", p.verificationUriComplete], ["Or open", p.verificationUri], ["Approval code", p.userCode], ["Expires", p.expiresAt]] },
          { kind: "lines", lines: [{ text: "Open that link on any device with a browser. This machine needs none. Do not share the approval link or code.", tone: "hint" }] },
        ] }] }, plain ? "plain" : "rich", process.stderr)}\n`);
        openLoginBrowser(p.verificationUriComplete, args.values);
      },
    });
  } catch (e) {
    throw asFailure(e);
  }
  const target = { space };
  const warnings = setupAutostartWarnings(paths, home, r.unit, target);
  writeResult(presentation, { command: "daemon setup", target, result: { ...r, notice: FROM_CLOUD_NOTICE }, warnings }, () => ({ sections: [
    { title: setupTitle(r), blocks: [
      { kind: "fields", rows: [["Space", r.space], ...(r.manager?.instanceId ? [["Manager instance", r.manager.instanceId] as [string, string]] : []), ...(r.instanceId ? [["Instance", r.instanceId] as [string, string]] : []), ...(r.unit ? [["Unit", r.unit] as [string, string]] : [])] },
      { kind: "lines", lines: [
        ...r.steps.map((s) => ({ text: `${s.step}: ${s.outcome}`, tone: "hint" as const })),
        FROM_CLOUD_NOTICE,
        ...(r.manager ? [{ text: r.launchReady ? `Agents can now be launched on this computer from space ${r.space} through Manager instance ${r.manager.instanceId}.`
          : `Agents can't be launched on this computer yet: ${r.steps.find(s => s.step === (r.manager!.connection ? "manager" : "applications"))?.detail ?? r.manager.reason ?? "no agent app is available"}.`, tone: "hint" as const }] : []),
        { text: `${warnings.length ? "" : "The daemon runs as a user service, restarts on its own and reconnects after a restart. "}Read it with ${codeSpan(daemonCommandCopy("service-status", home, [["--space", space]]))}, and close the connection with ${codeSpan(daemonCommandCopy("service-disconnect", home, [["--space", space]]))}.`, tone: "hint" as const },
      ] },
    ] },
  ] }));
}

/** Protect the log launchd writes, or capture a private copy of native service output. */
async function privateServiceLog(args: ParsedArgs): Promise<void> {
  let paths: DaemonPaths;
  // serve resolves the same target again and refuses an unusable one with its full diagnosis.
  try { ({ paths } = resolveTarget(args)); } catch { return; }
  const log = await import("./native-log.js");
  ensureStateDir(paths);
  if (process.platform === "darwin") log.privateLaunchdLog(paths.state);
  else log.captureNativeDaemonOutput(paths.state);
}

async function prepareInstalledActivation(running: Awaited<ReturnType<typeof serveDaemon>>, version: string): Promise<boolean> {
  if (await running.prepareHostedHandoff()) {
    process.stderr.write(`daemon: installed CLI ${version} validated; restarting native service with hosted Managers retained\n`);
    return true;
  }
  const occupied = (await running.generationSeats()).filter(row => row.seats > 0);
  if (occupied.length) throw new Error(`waiting for ${occupied.reduce((sum, row) => sum + row.seats, 0)} seat(s) on ${occupied.map(row => row.space).join(", ")}`);
  await running.prepareGenerationRestart();
  process.stderr.write(`daemon: installed CLI ${version} validated; stopping owned children for native service restart\n`);
  return false;
}

async function prepareDaemonStartup(args: ParsedArgs) {
  watchStartExit();
  const { recoverInterruptedUpdate, updateRuntime } = await import("@cotal-ai/cli/update");
  const { recoverExecutionUpdate, executionInstallRoot } = await import("./execution-update.js");
  const { cleanupExecutionStore } = await import("../execution-store.js");
  // Unusable abandoned records retire under the updater lock. Unknown owners remain paused
  // without blocking startup. A valid snapshot whose restoration failed still waits for repair.
  let automaticCustodyPaused = false;
  if (process.platform === "win32") {
    const { cleanWindowsUpdate } = await import("./update-windows.js");
    const disposition = cleanWindowsUpdate();
    automaticCustodyPaused = disposition === "paused" || disposition === "pending";
  }
  const { finishNativeStartupRollback, recordNativeStartupRollback, withNativeStartupRecoveryReconcile } = await import("./startup-recovery.js");
  const recoveryState = readUpdateRecoveryState();
  const deferredRecovery = recoveryState.kind === "valid" ? recoveryState.record : undefined;
  automaticCustodyPaused ||= isDamagedUpdateRecord(recoveryState) || linuxUpdateActivationFenced(deferredRecovery);
  const observedLiveUpdater = !automaticCustodyPaused && deferredRecovery !== undefined && liveUpdateClosureOwner(deferredRecovery);
  const recoveryRuntime = { ...updateRuntime, recoverExecution: recoverExecutionUpdate };
  const daemonHomeRaw = (args.values as { "daemon-home"?: string })["daemon-home"];
  let rollbackRecorded = false;
  const startupRecoveryRuntime: typeof updateRuntime = {
    ...recoveryRuntime,
    recoverExecution: (journal) => {
      rollbackRecorded = recordNativeStartupRollback(daemonHomeRaw);
      return recoverExecutionUpdate(journal);
    },
    spawnGlobal: (root, operation, file, spawnArgs, env, inherit, windowsVerbatimArguments, staging) => {
      const invoke = () => recoveryRuntime.spawnGlobal(root, operation, file, spawnArgs, env, inherit, windowsVerbatimArguments, staging);
      if (operation === "install") rollbackRecorded = recordNativeStartupRollback(daemonHomeRaw);
      return operation === "reconcile" && rollbackRecorded ? withNativeStartupRecoveryReconcile(invoke) : invoke();
    },
  };
  const restoredAtStartup = !automaticCustodyPaused && await recoverInterruptedUpdate(startupRecoveryRuntime, true);
  if (daemonHomeRaw === undefined) finishNativeStartupRollback();
  if (restoredAtStartup && !(isWaitingRestore(deferredRecovery) && restoredAtStartup.version === binVersion())) throw new Error("interrupted update restored the previous installation; restart the daemon with the restored CLI");
  if (!automaticCustodyPaused && !updateRuntime.checkout() && logicalExecutionEntry()) cleanupExecutionStore(executionInstallRoot());
  return { observedLiveUpdater, recoveryRuntime, recoverInterruptedUpdate };
}

async function nativeRuntimeMode(paths: DaemonPaths, home: string | undefined) {
  const nativeLinux = process.platform === "linux" && process.env.COTAL_DAEMON_NATIVE_SERVICE === "1" && !!process.env.INVOCATION_ID;
  if (!nativeLinux) return { nativeLinux, runtimeNotice: undefined, entry: undefined, workerEligible: false };
  try { return { nativeLinux, ...await linuxRuntimeMode(paths, home) }; }
  catch (error) { recordServiceStartFailure(paths, error, home); throw error; }
}

async function linuxRuntimeMode(paths: DaemonPaths, home: string | undefined) {
  // A repair may already have published the source/receipt pair but still be proving startup.
  verifyStartingLinuxServiceNode(paths.state, () => recordedUnit(paths, home, undefined, false, true).receipt, () => daemonServeArgv(home));
  const { linkedRuntimeNotice, linkedLinuxRuntime, refusedRuntimeCopy } = await import("./runtime-layout.js");
  const entry = logicalExecutionEntry();
  const linked = linkedLinuxRuntime();
  let runtimeNotice = linked ? linkedRuntimeNotice : undefined;
  if (entry && linked !== "unsupported" && readReceipt(paths)) {
    notifySystemdStartup("Preparing the Linux daemon owner runtime");
    const refused = await (await import("./worker-owner.js")).pinDaemonOwner(paths, home ?? homeCotalDir(), process.argv.slice(2), linked === "pnpm");
    runtimeNotice = refused ? refusedRuntimeCopy(refused.message) : undefined;
  } else if (linked === "unsupported") {
    runtimeNotice = refusedRuntimeCopy("unrecognized virtual store layout.");
  }
  return { runtimeNotice, entry, workerEligible: entry !== undefined && runtimeNotice === undefined };
}

async function serveWorkerOwner(running: Awaited<ReturnType<typeof serveDaemon>>, paths: DaemonPaths, observe: () => Promise<DaemonOwnershipObservation>, abort: () => void): Promise<void> {
  try { await running.workerReady; }
  catch (error) {
    if (error instanceof WorkerLaunchFailure) {
      recordWorkerStartup(paths, error);
      notifySystemd(`--status=${error.message}`);
    }
    await running.close(true);
    throw error;
  }
  recordWorkerStartup(paths);
  const stopRequests = holdStopRequests();
  if (!notifySystemd("--ready", "--status=Daemon worker is ready")) { stopRequests.release(); await running.close(true); throw new Error("could not notify systemd that the daemon owner is ready"); }
  process.stdout.write(`daemon ready at ${running.paths.socket}\n`);
  await confirmStart(running.paths, stopRequests);
  void observe();
  stopRequests.take(() => { abort(); void running.close(); });
  try { await running.stopped; }
  finally { stopRequests.release(); }
}

/** What a refused serve ends with. A native service also says it in its log. */
async function refusedStart(e: unknown, paths: DaemonPaths, home: string | undefined, nativeLinux: boolean): Promise<unknown> {
  if (process.env.COTAL_DAEMON_NATIVE_SERVICE === "1") {
    process.stderr.write(`daemon startup refused: ${e instanceof Error ? e.message : String(e)}\n`);
    if (e instanceof EndpointRefusal && e.startupReason) process.stderr.write(`daemon startup refusal code: ${e.startupReason}\n`);
    // launchd would restart a refused serve every ten seconds while the holder runs. Linux and Windows are unchanged.
    if (process.platform === "darwin" && e instanceof EndpointRefusal && e.code === "LOCK_HELD") await waitForLockHolder(paths, (line) => process.stderr.write(`${line}\n`));
  }
  const failure = asFailure(otherRuntimeRefusal(e, paths, home), home);
  if (nativeLinux) recordServiceStartFailure(paths, failure, home);
  return failure;
}

async function serve(args: ParsedArgs): Promise<void> {
  if (process.platform === "linux" && process.env.COTAL_DAEMON_WORKER_UNIT) {
    const unit = process.env.COTAL_DAEMON_WORKER_UNIT;
    delete process.env.COTAL_DAEMON_WORKER_UNIT;
    const { paths, home } = resolveTarget(args);
    const { runNativeDaemonWorker } = await import("./worker-lifecycle.js");
    return runNativeDaemonWorker(paths, home, binVersion(), unit);
  }
  const { paths, home } = resolveTarget(args);
  if (process.platform === "linux") {
    const choice = linuxDaemonRuntimeChoice(process.env);
    if (choice.why === "per-user-instead-of-configured") process.stderr.write(`daemon: XDG_RUNTIME_DIR does not name a usable directory, so the socket is under the per-user runtime directory ${choice.dir} instead\n`);
  }
  const { nativeLinux, runtimeNotice, entry, workerEligible } = await nativeRuntimeMode(paths, home);
  // The app's Background service log reads a private daemon.log; set it up before anything below can fail.
  if (process.env.COTAL_DAEMON_NATIVE_SERVICE === "1" && process.platform !== "win32") await privateServiceLog(args);
  const { observedLiveUpdater, recoveryRuntime, recoverInterruptedUpdate } = await prepareDaemonStartup(args);
  if (runtimeNotice) process.stderr.write(`daemon: ${runtimeNotice}\n`);
  let running;
  let updates: ReturnType<typeof automaticUpdates> | undefined;
  const retainUpdate = holdUpdateForRetainStop(() => updates);
  let owned = false;
  let ownershipPending = process.env.COTAL_DAEMON_NATIVE_SERVICE === "1";
  let provenance = new AbortController();
  const loggedReasons = new Set<string>();
  const observe = async (stopPeer?: DaemonPeerLifetime): Promise<DaemonOwnershipObservation> => {
    const signal = provenance.signal;
    const result = await observeDaemonOwnedService(paths, home, signal, stopPeer).catch((): DaemonOwnershipObservation => ({ state: "unknown", reason: "worker-failed" }));
    if (!signal.aborted) ownershipPending = false;
    if (result.state === "owned" && !result.stopPeerOwnsLock) owned = true;
    if (!loggedReasons.has(result.reason)) {
      loggedReasons.add(result.reason);
      process.stderr.write(`daemon: native ownership ${result.state}: ${result.reason}\n`);
    }
    return result;
  };
  let stopObservation: { key: string; result: Promise<DaemonOwnershipObservation> } | undefined;
  const stopAllowed = (peer?: DaemonPeerLifetime): Promise<DaemonOwnershipObservation> => {
    if (owned) return Promise.resolve({ state: "owned", reason: "verified" });
    const key = peer ? `${peer.pid}:${peer.birth}` : "";
    if (stopObservation) return stopObservation.key === key ? stopObservation.result : stopObservation.result.then(() => stopAllowed(peer));
    // Replace any unfinished startup check, rather than stacking two 65-second waits.
    provenance.abort();
    provenance = new AbortController();
    const result = observe(peer).finally(() => { stopObservation = undefined; });
    stopObservation = { key, result };
    return result;
  };
  const nativeLaunchd = isDarwinNativeDaemon(home);
  try {
    const workerReceipt = workerEligible ? readReceipt(paths) : undefined;
    const nativeWorker = workerReceipt ? await import("./worker-owner.js") : undefined;
    const ownerUnit = workerReceipt && (process.env.COTAL_DAEMON_OWNER_UNIT ?? workerReceipt.unit);
    running = await serveDaemon({ paths, updateCheck: async () => { if (!updates) throw new Error("Update controller is starting."); return updates.check(); }, updateStatus: () => updates?.status() ?? { current: binVersion(), automatic: false, failures: 0, lastResult: "starting" }, version: binVersion(), peerUid, stopAllowed,
      ...(nativeWorker && ownerUnit && entry ? { worker: (opts, machineHome, services, notify) => nativeWorker.createWorkerOwner({ opts, machineHome, services, notify, ownerUnit, logicalEntry: entry }) } : {}),
      ...(runtimeNotice ? { runtimeNotice } : {}),
      ...(!(nativeWorker && ownerUnit && entry) ? { holdRetainStopUpdate: retainUpdate.hold } : {}),
      independentManagerUnits: nativeLaunchd || process.platform === "win32" && process.env.COTAL_DAEMON_NATIVE_SERVICE === "1" || nativeLinux,
      ...(process.platform === "win32" && process.env.COTAL_DAEMON_NATIVE_SERVICE === "1" ? { admit: () => admitWindowsNativeDaemon(paths, home) } : {}),
      log: (l) => process.stderr.write(`${l}\n`), ...(home !== undefined ? { sessionDir: home } : {}) });
  } catch (e) {
    throw await refusedStart(e, paths, home, nativeLinux);
  }
  if (running.workerReady) return serveWorkerOwner(running, paths, observe, () => provenance.abort());
  const stopRequests = holdStopRequests();
  const workflowWait = async () => {
    try { await running.generationSeats(); }
    catch (error) { if (error instanceof HostedWorkflowsActive) return error.message; throw error; }
  };
  updates = automaticUpdates({ version: binVersion(), eligible: () => home === undefined && (owned || (ownershipPending ? "pending" : false)), prepare: async () => { if (running.status().hostedHandoff && !isWaitingRestore(readUpdateRecovery())) return; const seats = await running.generationSeats(); if (seats.some(row => row.seats > 0)) throw new Error("running agents remain"); }, workflowWait, abort: async () => {}, report: line => process.stderr.write(`${line}\n`) }, running.observeDiskFull);
  if (!notifySystemd("--ready")) {
    stopRequests.release();
    await updates.close();
    await running.close(true);
    throw new Error("could not notify systemd that the daemon is ready");
  }
  if (nativeLinux) recordWorkerStartup(paths);
  process.stdout.write(`daemon ready at ${running.paths.socket}\n`);
  await confirmStart(running.paths, stopRequests);
  if (home === undefined) void keepProgramCache(line => process.stderr.write(`${line}\n`));
  const ownership = observe();
  await new Promise<void>((resolve, reject) => {
    let closed = false, stopWatching = () => {};
    let recoveryTimer: ReturnType<typeof setInterval> | undefined;
    let recoveryBusy = false;
    if (observedLiveUpdater) {
      recoveryTimer = setInterval(() => {
        if (closed || recoveryBusy || retainUpdate.held()) return;
        const watched = readUpdateRecoveryState();
        if (isDamagedUpdateRecord(watched)) { clearInterval(recoveryTimer); process.stderr.write(`daemon: ${unverifiedUpdateRecord}\n`); return; }
        const record = watched.kind === "valid" ? watched.record : undefined;
        if (!record) { clearInterval(recoveryTimer); return; }
        if (linuxUpdateActivationFenced(record)) { clearInterval(recoveryTimer); return; }
        if (liveUpdateClosureOwner(record)) return;
        if (isWaitingRestore(record)) { clearInterval(recoveryTimer); return; }
        recoveryBusy = true;
        clearInterval(recoveryTimer);
        process.stderr.write("daemon: observed updater ended; checking guarded interrupted-update recovery\n");
        let retainManagers = false;
        void running.prepareHostedHandoff().then(async retain => {
          retainManagers = retain;
          if (!retain) await running.prepareGenerationRestart();
          return recoverInterruptedUpdate(recoveryRuntime, true);
        }).then(async restored => {
          if (restored) {
            process.stderr.write("daemon: interrupted update restored the previous installation; restarting the recorded service\n");
            await updates?.close();
            await running.close(retainManagers);
            resolve();
          } else if (isDamagedUpdateRecord(readUpdateRecoveryState())) {
            process.stderr.write(`daemon: ${unverifiedUpdateRecord}\n`);
          } else if (readUpdateRecovery()) {
            process.stderr.write("daemon: interrupted update remains paused; read daemon status and run `cotal update --self`\n");
          } else process.stderr.write("daemon: updater completed; no interrupted-update recovery remains\n");
        }).catch((error: unknown) => {
          if (isDamagedUpdateRecord(readUpdateRecoveryState())) { process.stderr.write(`daemon: ${unverifiedUpdateRecord}\n`); return; }
          process.stderr.write(`daemon: guarded interrupted-update recovery refused: ${error instanceof Error ? error.message : String(error)}; run \`cotal update --self\`\n`);
        }).finally(() => { if (retainManagers) { running.abortHostedHandoff(); return; } return running.abortGenerationRestart().catch((error: unknown) => {
          process.stderr.write(`daemon: interrupted-update admission release refused: ${error instanceof Error ? error.message : String(error)}\n`);
        }); });
      }, 1000);
      recoveryTimer.unref();
    }
    void ownership.then(() => {
      if (closed) return;
      // A request can replace an unfinished startup check, so the watcher reads the current answer.
      stopWatching = watchDaemonGeneration(binVersion(), async (version) => {
        if (!owned) throw new Error("no verified native launch marker; automatic activation is unavailable; use the installed CLI to restart this daemon");
        // The service restart stops every process of this service, the daemon's own update included.
        if (updates?.updating() && !(await import("./update-scope.js")).automaticUpdateOutsideDaemon()) throw new Error("this daemon's update is still finishing");
        planUninstall(paths, home);
        // The new daemon reconciles before it launches any Manager. The old generation never
        // mutates the shared connector store or reopens admission over a partial replacement.
        const retainManagers = await prepareInstalledActivation(running, version);
        stopWatching();
        await updates?.close();
        await running.close(retainManagers);
        resolve();
      }, (line) => process.stderr.write(`${line}\n`), (version, reason, meta) => running.generationPending(version, reason, meta), () => owned, workflowWait, retainUpdate.held);
    });
    const stop = () => { closed = true; clearInterval(recoveryTimer); provenance.abort(); stopWatching(); void updates!.close().then(() => running.close(nativeLaunchd)).then(resolve, reject); };
    void running.stopped.then(stop, reject);
    stopRequests.take(stop);
  });
}

async function run(args: ParsedArgs): Promise<void> {
  const [mode, ...rest] = args.positionals;
  const subcommand = daemonCommand.subcommands?.find((command) => command.name === mode);
  if (subcommand) recordOperationContext({ command: `${daemonCommand.name} ${subcommand.name}` });
  if (rest.length && (mode !== "name" || rest.length > 1)) throw new CommandFailure("refused", "USAGE_INVALID", `cotal daemon ${mode} takes no positionals`);
  if (subcommand) {
    for (const name of Object.keys(args.values)) {
      if (!subcommand.flagNames?.includes(name)) throw new CommandFailure("refused", "USAGE_INVALID", `--${name} does not belong to \`cotal daemon ${mode}\``, { remedy: `run \`cotal help daemon ${mode}\`` });
    }
    const space = args.values.space;
    if (subcommand.flagNames?.includes("space") && typeof space === "string" && space.trim()) recordOperationContext({ target: { space } });
  }
  if (mode !== "desktop") presentationOf(args.values);
  if (mode === "desktop") {
    const stopped = await runDesktopBridge({ resolveTarget: () => target(args), daemonHome: (args.values as { "daemon-home"?: string })["daemon-home"], version: binVersion(), peerUid, peerPid });
    // The answer to a stopped request is out. A read it gave up may still run, and the app waits for this process to end.
    if (stopped) process.stdout.write("", () => process.exit());
    return;
  }
  if (mode === "name") {
    const { paths, home } = resolveTarget(args);
    let reply;
    try { reply = await exchangeDesktopRequest({ paths, peerUid, peerPid }, { op: "name", ...(rest[0] !== undefined ? { name: rest[0] } : {}) }); }
    catch (error) { throw asFailure(otherRuntimeRefusal(error, paths, home), home); }
    if (!reply.ok) {
      if (reply.error.code === "OPERATION_FAILED") throw new CommandFailure("failed", "OPERATION_FAILED", reply.error.message);
      throw new CommandFailure("refused", "USAGE_INVALID", reply.error.message);
    }
    if ("event" in reply || !("computer" in reply.result) || typeof reply.result.computer !== "string") throw new CommandFailure("failed", "OPERATION_FAILED", "the daemon returned no computer name");
    const result = { computer: reply.result.computer };
    writeResult(presentationOf(args.values), { command: "daemon name", target: null, result }, () => ({ sections: [{ title: "Computer", blocks: [{ kind: "lines", lines: [result.computer] }] }] }));
    return;
  }
  if (mode === "spaces") {
    const { paths, home } = resolveTarget(args);
    let reply;
    try { reply = await exchangeDesktopRequest({ paths, peerUid, peerPid }, { op: "spaces", refresh: args.values.refresh === true }); }
    catch (error) { throw asFailure(otherRuntimeRefusal(error, paths, home), home); }
    if (!reply.ok) {
      if (reply.error.code === "DEPENDENCY_UNAVAILABLE") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", reply.error.message, { remedy: reply.error.remedy, native: { code: reply.error.code } });
      throw new CommandFailure("failed", "OPERATION_FAILED", "the daemon could not read its spaces", { native: { code: reply.error.code } });
    }
    if ("event" in reply || !("kind" in reply.result) || reply.result.kind !== "spaces") throw new CommandFailure("failed", "OPERATION_FAILED", "the daemon returned an unsupported space response");
    const result = reply.result;
    writeResult(presentationOf(args.values), { command: "daemon spaces", target: null, result,
      ...(result.refresh === "not-signed-in"
        ? { failure: new CommandFailure("refused", "AUTH_REQUIRED", "No provider is signed in; no catalog refresh was attempted", { remedy: `run ${codeSpan(daemonCommandCopy("login", home, [["--idp", "<url>"]]))} before refreshing catalogs` }) }
        : result.refresh === "failed" || result.refresh === "partial" || result.unreadable > 0 ? { partial: { message: "Some catalogs or registrations could not be read or applied", remedy: "inspect the recorded conflicts before retrying the refresh" } } : {}),
    }, () => ({ sections: [{ title: "Spaces", blocks: [
      { kind: "fields", rows: result.spaces.map((space): [string, string] => [space.space, `${space.label} (${space.mode})`]) },
      { kind: "fields", rows: [["Catalog refresh", result.refresh], ["Unreadable", String(result.unreadable)], ["Name conflicts", String(result.collisions)]] },
    ] }] }));
    return;
  }
  if (mode === "start") {
    const { paths, home } = resolveTarget(args);
    const result = await startInstalled(paths, home, undefined, undefined, true, undefined, undefined, true);
    writeResult(presentationOf(args.values), { command: "daemon start", target: { unit: result.unit }, result }, () => ({ sections: [
      { title: "Start requested", blocks: [{ kind: "lines", lines: [{ text: `The background service is set to start on its own again, and it received the start request. Check ${codeSpan(daemonCommandCopy("status", home))} for readiness; no connection is assumed.`, tone: "hint" }] }] },
    ] }));
    return;
  }
  if (mode === "stop") return stop(args);
  if (mode === "status") return status(args);
  if (mode === "serve") return serve(args);
  if (mode === "login") return login(args);
  if (mode === "connect-check") return connectCheckCommand(args);
  if (mode === "register") return registerCommand(args);
  if (mode === "service-connect" || mode === "service-disconnect" || mode === "service-status") return serviceCommand(args, mode);
  if (mode === "install" || mode === "uninstall") return unitCommand(args, mode);
  if (mode === "setup") return setupCommand(args);
  if (mode === "repair") return repairCommand(args);
  throw new CommandFailure("refused", "USAGE_INVALID", mode === undefined ? `cotal daemon needs a mode: ${daemonCommand.subcommands!.map((command) => command.name).join(", ")}` : `unknown daemon mode ${JSON.stringify(mode)}`, { remedy: "run `cotal help daemon`" });
}

const daemonCommand: Command = {
  kind: "command",
  name: "daemon",
  group: "Manager",
  summary: "connect this computer to an account, manage its persistent daemon, or host a space's Manager",
  usage: "cotal daemon <name|setup|start|stop|status|serve|install|uninstall|repair|login|spaces|connect-check|register|service-connect|service-disconnect|service-status|desktop> [--daemon-home <dir>] [--json|--plain]",
  positionals: "<name|setup|start|stop|status|serve|install|uninstall|repair|login|spaces|connect-check|register|service-connect|service-disconnect|service-status|desktop>",
  flags: daemonFlags,
  flagNames: ["daemon-home", "json", "plain"],
  outputs: ["json", "plain"],
  subcommands: [
    { name: "name", usage: "cotal daemon name [<name>] [--daemon-home <dir>] [--json|--plain]", summary: "read or change this computer's saved name", examples: [{ command: "cotal daemon name", note: "print the saved computer name" }], flagNames: ["daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "spaces", usage: "cotal daemon spaces [--refresh] [--daemon-home <dir>] [--json|--plain]", examples: [{ command: "cotal daemon spaces", note: "list registered spaces" }, { command: "cotal daemon spaces --refresh", note: "refresh catalogs before listing spaces" }], summary: "list registered spaces; optionally refresh catalogs using the daemon-held sign-in", flagNames: ["refresh", "daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "start", usage: "cotal daemon start [--daemon-home <dir>] [--json|--plain]", examples: [{ command: "cotal daemon start", note: "turn automatic start back on and start the recorded service" }], summary: "turn automatic start back on and start the recorded daemon service without restarting a running instance", flagNames: ["daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "stop", usage: "cotal daemon stop [--daemon-home <dir>] [--yes|--dry-run] [--json|--plain]", examples: [{ command: "cotal daemon stop", note: "turn automatic start off and stop the recorded service" }], summary: "turn automatic start off and stop the recorded daemon service; it stays installed until start", flagNames: ["daemon-home", "yes", "dry-run", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "desktop", usage: "cotal daemon desktop [--daemon-home <dir>]", examples: [{ command: "cotal daemon desktop < request.json", note: "serve one desktop request from a file" }], summary: "serve one bounded JSON request from the desktop app on stdin; credentials remain in the daemon", flagNames: ["daemon-home"], prepareMeshTarget: false },
    { name: "setup", usage: "cotal daemon setup [--cloud | --idp <auth URL or name>] [--no-browser] [--space <s>] [--client-id <id>] [--no-manager [--wait <seconds>]] [--daemon-home <dir>] [--json|--plain]", summary: "connect this computer to an account, or rerun using its sole signed-in provider; with --space, host its Manager (--no-manager and --wait require --space)", examples: [{ command: "cotal daemon setup", note: "refresh apps using the sole signed-in provider" }, { command: "cotal daemon setup --idp <url>", note: "connect your account, then enable spaces in the dashboard" }, { command: "cotal daemon setup --space <space> --no-manager --wait 0", note: "report machine-service approval without hosting a Manager" }], flagNames: ["space", "cloud", "no-browser", "idp", "client-id", "wait", "no-manager", "daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "status", usage: "cotal daemon status [--space <s>] [--daemon-home <dir>] [--json|--plain]", summary: "ask the running daemon for its status and hosted Managers over the local endpoint", examples: [{ command: "cotal daemon status", note: "ask the running daemon for its status" }, { command: "cotal daemon status --json", note: "the same as one JSON document" }], flagNames: ["space", "daemon-home", "json", "plain"], outputs: ["json", "plain"], reads: true, prepareMeshTarget: false },
    { name: "serve", usage: "cotal daemon serve [--daemon-home <dir>] [--json|--plain]", summary: "run the daemon in the foreground and serve its local endpoint (refusals honor --json)", examples: [{ command: "cotal daemon serve", note: "run the machine daemon in this terminal" }], flagNames: ["daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "install", usage: "cotal daemon install [--daemon-home <dir>] [--dry-run] [--json|--plain]", summary: "install the daemon as this platform's user service; Linux also enables linger", examples: [{ command: "cotal daemon install", note: "run it as a persistent user service" }, { command: "cotal daemon install --dry-run", note: "show the unit it would write" }], flagNames: ["daemon-home", "dry-run", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "uninstall", usage: "cotal daemon uninstall [--daemon-home <dir>] [--yes|--dry-run] [--json|--plain]", summary: "stop the daemon's user service, disable autostart and remove its unit", examples: [{ command: "cotal daemon uninstall", note: "remove its login unit" }], flagNames: ["daemon-home", "yes", "dry-run", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "repair", usage: "cotal daemon repair [--apply <digest> [--yes]] [--daemon-home <dir>] [--json|--plain]", summary: "check this computer's background service and say what Repair would fix; --apply runs that exact plan, and --yes approves every step that asks first", examples: [{ command: "cotal daemon repair", note: "show what Repair would fix" }, { command: "cotal daemon repair --apply <digest> --yes", note: "run the plan shown, moving the service if it needs to" }], flagNames: ["apply", "yes", "daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "login", usage: "cotal daemon login [--cloud | --idp <auth URL or name>] [--no-browser] [--client-id <id>] [--daemon-home <dir>] [--json|--plain]", summary: "sign the running daemon in to a provider with device approval; the daemon keeps the session", examples: [{ command: "cotal daemon login --idp <url>", note: "sign the daemon in with device approval" }], flagNames: ["cloud", "no-browser", "idp", "client-id", "daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "connect-check", usage: "cotal daemon connect-check --space <s> [--daemon-home <dir>] [--json|--plain]", summary: "ask the running daemon whether it could register with a space as its own service; registers nothing", examples: [{ command: "cotal daemon connect-check --space <space>", note: "check whether it could register" }], flagNames: ["space", "daemon-home", "json", "plain"], outputs: ["json", "plain"], reads: true, prepareMeshTarget: false },
    { name: "register", usage: "cotal daemon register --space <s> [--daemon-home <dir>] [--json|--plain]", summary: "ask the running daemon to request its own service registration with a space; the space owner must approve it, and it does not connect", examples: [{ command: "cotal daemon register --space <space>", note: "ask a space to approve it as a service" }], flagNames: ["space", "daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "service-connect", usage: "cotal daemon service-connect --space <s> [--daemon-home <dir>] [--json|--plain]", summary: "connect the running daemon to a space as its own approved service; succeeds only when the broker accepts the connection and the space accepts it as ready", examples: [{ command: "cotal daemon service-connect --space <space>", note: "connect it to a space" }], flagNames: ["space", "daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "service-disconnect", usage: "cotal daemon service-disconnect --space <s> [--stop-agents] [--daemon-home <dir>] [--json|--plain]", summary: "close the running daemon's service connection to a space", examples: [{ command: "cotal daemon service-disconnect --space <space>", note: "close its service connection to a space" }], flagNames: ["space", "stop-agents", "daemon-home", "json", "plain"], outputs: ["json", "plain"], prepareMeshTarget: false },
    { name: "service-status", usage: "cotal daemon service-status --space <s> [--daemon-home <dir>] [--json|--plain]", summary: "read the running daemon's service connection to a space, without contacting it", examples: [{ command: "cotal daemon service-status --space <space>", note: "read the state of that connection" }], flagNames: ["space", "daemon-home", "json", "plain"], outputs: ["json", "plain"], reads: true, prepareMeshTarget: false },
  ],
  prepareMeshTarget: false,
  examples: [{ command: "cotal daemon setup --idp <url>", note: "connect this computer to your account" }, { command: "cotal daemon install", note: "run the machine daemon as a persistent user service" }, { command: "cotal daemon status", note: "ask the running daemon for its status" }],
  run,
};

registry.register(daemonCommand);
